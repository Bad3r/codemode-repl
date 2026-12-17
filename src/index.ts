import { createLocalFileAdapter } from "./adapters/local-fs.ts";
import { createLocalShellAdapter } from "./adapters/local-shell.ts";
import { createToolDiscovery } from "./adapters/tool-discovery.ts";
import type {
  EvalOptions,
  EvalResult,
  HostAdapters,
  ReplSessionOptions,
  ToolDefinition,
} from "./adapters/types.ts";
import {
  ReplGlobalOverwriteError,
  ReplParseError,
  VMContextPoisonedError,
  formatThrownWhere,
} from "./compiler/prepare.ts";
import { DECLARATIONS } from "./declarations.ts";
import {
  diagnoseError,
  formatReplOutputText,
  formatReplOutputXml,
  formatStopNote,
  formatUnsetVariablesNote,
  formatValue,
} from "./formatting/output.ts";
import { buildDeclarations, buildReplPrompt, type BuildReplPromptOptions } from "./formatting/prompt.ts";
import { PRELUDES } from "./preludes.ts";
import {
  DEFAULT_SCRIPT_TIMEOUT_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  ScriptThrownError,
} from "./runtime/dispatcher.ts";
import {
  createPauseTracker,
  createScriptDeadline,
  createToolWatchdog,
  createWallClockLimit,
} from "./runtime/deadline.ts";
import { EvalLedger } from "./runtime/eval-ledger.ts";
import { Repl, createRepl } from "./runtime/repl.ts";

export * from "./adapters/types.ts";
export * from "./adapters/local-fs.ts";
export * from "./adapters/local-shell.ts";
export * from "./adapters/tool-discovery.ts";
export * from "./compiler/instrument.ts";
export * from "./compiler/prepare.ts";
export * from "./formatting/output.ts";
export * from "./formatting/prompt.ts";
export * from "./protocol/codec.ts";
export * from "./protocol/ops.ts";
export * from "./runtime/console.ts";
export * from "./runtime/deadline.ts";
export * from "./runtime/dispatcher.ts";
export * from "./runtime/eval-ledger.ts";
export * from "./runtime/repl.ts";
export * from "./runtime/timers.ts";
export * from "./vm/bunlink-engine.ts";
export * from "./vm/engine-check.ts";
export * from "./vm/hardening.ts";
export { DECLARATIONS, PRELUDES };

export interface ReplSession {
  readonly repl: Repl;
  readonly ledger: EvalLedger;
  eval(code: string, options?: EvalOptions): Promise<EvalResult>;
  evalAsync(
    code: string,
    options?: EvalOptions & { detachAfterMs?: number },
  ): Promise<
    | { dispatched: false; result: EvalResult }
    | { dispatched: true; evalId: number; settled: Promise<EvalResult> }
  >;
  registerTool(tool: ToolDefinition): void;
  unregisterTool(name: string): boolean;
  listTools(): ToolDefinition[];
  scriptGlobalNames(): string[];
  buildDeclarations(): string;
  buildPrompt(options?: Omit<BuildReplPromptOptions, "tools">): string;
  reset(): void;
  close(): void;
}

const MAX_WALL_MS = 600_000;

/**
 * High-level reusable Code Mode REPL session. Wires up local shell & fs
 * adapters (unless disabled or overridden), tool discovery, pause-aware
 * execution deadlines, and formatting.
 */
export function createReplSession(options: ReplSessionOptions = {}): ReplSession {
  const ledger = new EvalLedger();
  let currentCwd =
    typeof options.cwd === "function" ? options.cwd() : options.cwd ?? process.cwd();

  const shellAdapter =
    options.shell === false ? false : options.shell ?? createLocalShellAdapter();
  const fsAdapter = options.fs === false ? false : options.fs ?? createLocalFileAdapter();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  const stepTimeoutMs = options.turnTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

  let repl: Repl;

  const makeAdapters = (): HostAdapters => ({
    ...options,
    cwd: typeof options.cwd === "function" ? options.cwd : () => currentCwd,
    setCwd: options.setCwd ?? ((dir: string) => {
      currentCwd = dir;
    }),
    shell: shellAdapter,
    fs: fsAdapter,
    discovery:
      options.discovery ?? createToolDiscovery(() => repl.listTools()),
    evals: {
      list: () => ledger.list(),
      abort: (id) => ledger.abort(id),
    },
  });

  const spawnRepl = () =>
    createRepl({
      adapters: makeAdapters(),
      stepTimeoutMs,
      consoleIsRing: options.consoleIsRing ?? true,
    });

  repl = spawnRepl();

  const runEval = async (
    code: string,
    evalOpts: EvalOptions & { internalController?: AbortController } = {},
  ): Promise<EvalResult> => {
    const startedAt = performance.now();
    const scriptTimeoutMs = Math.min(evalOpts.timeoutMs ?? defaultTimeoutMs, MAX_WALL_MS);
    const controller = evalOpts.internalController ?? new AbortController();

    const onExternalAbort = () => controller.abort(evalOpts.signal?.reason);
    if (evalOpts.signal) {
      if (evalOpts.signal.aborted) onExternalAbort();
      else evalOpts.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let stoppedBy: EvalResult["stoppedBy"];
    let rejectRace!: (err: unknown) => void;
    const racePromise = new Promise<never>((_resolve, reject) => {
      rejectRace = reject;
    });
    racePromise.catch(() => {});

    const abortWith = (by: NonNullable<EvalResult["stoppedBy"]>, err: Error) => {
      stoppedBy ??= by;
      controller.abort(err);
      rejectRace(err);
    };

    const onControllerAbort = () => {
      const reason = controller.signal.reason;
      const err =
        reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "Aborted");
      stoppedBy ??= "abort";
      rejectRace(err);
    };
    if (controller.signal.aborted) onControllerAbort();
    else controller.signal.addEventListener("abort", onControllerAbort, { once: true });

    const deadline = createScriptDeadline(scriptTimeoutMs, () => {
      abortWith(
        "timeout",
        new Error(
          `REPL execution timed out after ${scriptTimeoutMs}ms of script time (inner tool calls excluded).`,
        ),
      );
    });

    const watchdog = createToolWatchdog((info, watchdogMs) => {
      abortWith(
        "timeout",
        new Error(
          `REPL inner tool call ${info.toolName} exceeded ${watchdogMs}ms watchdog (native timeout ${info.nativeTimeoutMs ?? "unset"}).`,
        ),
      );
    });

    const wallLimit = createWallClockLimit(MAX_WALL_MS, () => {
      abortWith(
        "clock",
        new Error(`REPL execution exceeded its wall-clock limit of ${MAX_WALL_MS}ms.`),
      );
    });

    let run: ReturnType<Repl["enter"]>;
    try {
      run = repl.enter({
        evalId: evalOpts.evalId,
        stopSignal: controller.signal,
        onHostWait: (phase) => (phase === "start" ? deadline.onToolStart() : deadline.onToolEnd()),
        onProgress: (ev) => {
          if (ev.phase === "start") {
            deadline.onToolStart();
          } else if (ev.phase === "executing") {
            watchdog.arm({
              toolUseId: ev.toolUseId,
              toolName: ev.toolName,
              nativeTimeoutMs: ev.nativeTimeoutMs,
              isShell: ev.toolName === "Bash" || ev.toolName === "PowerShell",
            });
          } else if (ev.phase === "complete" || ev.phase === "error") {
            deadline.onToolEnd();
            watchdog.clear(ev.toolUseId);
          }
          evalOpts.onProgress?.(ev);
        },
      });
    } catch (err) {
      evalOpts.signal?.removeEventListener("abort", onExternalAbort);
      controller.signal.removeEventListener("abort", onControllerAbort);
      deadline.cancel();
      watchdog.cancel();
      wallLimit.clear();
      if (err instanceof VMContextPoisonedError) {
        repl.close();
        repl = spawnRepl();
      }
      return {
        evalId: evalOpts.evalId,
        code,
        result: null,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - startedAt),
      };
    }

    const { binding } = run;
    binding.onToolCallCap = (err) => abortWith("call_cap", err);
    const pauseTracker = createPauseTracker({
      deadline,
      ...run.pauseSource,
    });

    let prepared = false;
    let returned = false;
    try {
      run.prepare(code, evalOpts.mode ?? "model");
      prepared = true;
      run.compile();

      const { spentMs } = run.start();
      deadline.start(spentMs);
      pauseTracker.turnStarted();

      const { v } = await Promise.race([run.settled(), racePromise]);
      returned = true;

      const stdout = buildStdout(binding, run.stops(), stepTimeoutMs);
      const pendingTimers = run.pauseSource.ownTimers() + binding.timersCleared;
      const stderrParts = [binding.console.getStderr()];
      if (pendingTimers > 0) {
        stderrParts.push(
          `⚠ ${pendingTimers} sleep() or timer(s) were still waiting at script end and were cancelled.`,
        );
      }
      const toolsUsed = repl.takeUsedTools();
      return {
        evalId: evalOpts.evalId,
        code,
        result: v,
        stdout,
        stderr: stderrParts.filter(Boolean).join("\n"),
        ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      if (controller.signal.aborted && !stoppedBy) {
        stoppedBy = "abort";
      }
      const baseMsg =
        err instanceof Error
          ? err instanceof ReplParseError || err instanceof ReplGlobalOverwriteError
            ? err.message
            : err.stack && err.stack.indexOf("\n    at ") !== -1
              ? err.stack.slice(0, err.stack.indexOf("\n    at "))
              : err.message
          : repl.thrownText(err);

      const where = err instanceof ScriptThrownError ? run.thrownWhere(err) : "";
      const diag = diagnoseError(baseMsg, code);
      const isUnset = run.isUnsetRead(err);
      const unsetNote =
        prepared && !isUnset ? formatUnsetVariablesNote(run.namesNotSet()) : "";
      const fullError = [baseMsg, where, diag, unsetNote].filter(Boolean).join("\n");

      const stops = run.stops();
      if (!stoppedBy) {
        if (stops.clock > 0) stoppedBy = "clock";
        else if (stops.budget > 0) stoppedBy = "budget";
        else if (stops.memory > 0) stoppedBy = "memory";
      }

      const toolsUsed = repl.takeUsedTools();
      return {
        evalId: evalOpts.evalId,
        code,
        result: null,
        stdout: buildStdout(binding, stops, stepTimeoutMs),
        stderr: binding.console.getStderr(),
        error: fullError,
        ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
        ...(stoppedBy ? { stoppedBy } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      };
    } finally {
      evalOpts.signal?.removeEventListener("abort", onExternalAbort);
      controller.signal.removeEventListener("abort", onControllerAbort);
      run.end(returned ? "returned" : "cancelled");
      binding.ranOut = returned && !controller.signal.aborted;
      controller.abort();
      pauseTracker.stop();
      deadline.cancel();
      watchdog.cancel();
      wallLimit.clear();
    }
  };

  return {
    get repl() {
      return repl;
    },
    ledger,

    eval(code: string, evalOpts?: EvalOptions): Promise<EvalResult> {
      const { evalId, promise } = ledger.dispatch(
        code,
        (id, ac) => runEval(code, { ...evalOpts, evalId: evalOpts?.evalId ?? id, internalController: ac }),
      );
      return promise.then((res) => res.value as EvalResult);
    },

    async evalAsync(code, evalOpts = {}) {
      const detachMs = evalOpts.detachAfterMs ?? options.detachAfterMs ?? stepTimeoutMs;
      let resolveSettled!: (r: EvalResult) => void;
      const settledPromise = new Promise<EvalResult>((r) => {
        resolveSettled = r;
      });

      const { evalId, promise } = ledger.dispatch(
        code,
        async (id, ac) => {
          const out = await runEval(code, {
            ...evalOpts,
            evalId: id,
            internalController: ac,
          });
          resolveSettled(out);
          options.onAsyncSettle?.(out);
          return out;
        },
        { detachAfterMs: detachMs },
      );

      const race = await promise;
      if (race.settled) {
        return { dispatched: false, result: race.value as EvalResult };
      }
      return { dispatched: true, evalId, settled: settledPromise };
    },

    registerTool(tool: ToolDefinition): void {
      repl.registerTool(tool);
    },

    unregisterTool(name: string): boolean {
      return repl.unregisterTool(name);
    },

    listTools(): ToolDefinition[] {
      return repl.listTools();
    },

    scriptGlobalNames(): string[] {
      return repl.scriptGlobalNames();
    },

    buildDeclarations(): string {
      return buildDeclarations({
        shellKind:
          shellAdapter && typeof shellAdapter === "object" ? shellAdapter.kind : "bash",
        asyncLane: options.asyncLane ?? false,
        hasShell: shellAdapter !== false,
        hasFs: fsAdapter !== false,
        mcpThrows: options.mcpErrorsThrow !== false,
        tools: repl.listTools(),
      });
    },

    buildPrompt(promptOpts = {}): string {
      return buildReplPrompt({
        shellKind:
          shellAdapter && typeof shellAdapter === "object" ? shellAdapter.kind : "bash",
        asyncLane: options.asyncLane ?? false,
        hasShell: shellAdapter !== false,
        hasFs: fsAdapter !== false,
        mcpThrows: options.mcpErrorsThrow !== false,
        maxOutputChars: options.maxOutputChars,
        tools: repl.listTools(),
        ...promptOpts,
      });
    },

    reset(): void {
      repl.close();
      repl = spawnRepl();
    },

    close(): void {
      repl.close();
    },
  };
}

function buildStdout(
  binding: { console: { getStdout(): string }; ringLines: number; stepBudget: number },
  stops: { clock: number; budget: number; memory: number },
  stepTimeoutMs: number,
): string {
  const rawStdout = binding.console.getStdout();
  const parts: string[] = [];
  if (rawStdout === "" && binding.ringLines > 0) {
    parts.push(
      `[console.log wrote ${binding.ringLines} ${binding.ringLines === 1 ? "line" : "lines"} to the console ring, not to this output — use self.log(...) for output you want to see, or read the ring with console.tail()]`,
    );
  } else if (rawStdout !== "") {
    parts.push(rawStdout);
  }
  if (stops.clock > 0) {
    parts.push(formatStopNote("wall clock", stops.clock, `${stepTimeoutMs} ms`));
  }
  if (stops.budget > 0) {
    parts.push(
      formatStopNote(
        "step budget",
        stops.budget,
        `${binding.stepBudget} steps (a step is one pass through a loop or one call of a function)`,
      ),
    );
  }
  if (stops.memory > 0) {
    parts.push(formatStopNote("memory limit", stops.memory, "memory cap"));
  }
  return parts.join("\n");
}

export { formatReplOutputXml, formatReplOutputText, formatValue };
