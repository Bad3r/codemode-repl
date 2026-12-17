import * as path from "node:path";
import type {
  FileAdapter,
  HostAdapters,
  ShellAdapter,
  ToolCallEvent,
  ToolDefinition,
  ToolDiscoveryProvider,
} from "../adapters/types.ts";
import {
  HomePathTracker,
  McpToolError,
  ReplOpError,
  ScriptOverError,
  UnsetTracker,
  VMContextPoisonedError,
  isPlainObject,
  isTildePath,
} from "../compiler/prepare.ts";
import { stripInstrumentation } from "../compiler/instrument.ts";
import {
  decodeStringArray,
  isSanitizedToolInput,
  markGuardedLists,
  markJsonPassthrough,
  parseSanitizedToolInput,
} from "../protocol/codec.ts";
import { opDescriptorList } from "../protocol/ops.ts";
import {
  SYSTEM_TAG,
  bunLinkEngine,
  type EngineRunResult,
  type EngineSession,
  type ReplEngine,
} from "../vm/bunlink-engine.ts";
import { checkEngine } from "../vm/engine-check.ts";
import { installUnhandledRejectionFilter, primitivizeDeep } from "../vm/hardening.ts";
import { RingConsole, ScriptConsole } from "./console.ts";
import { SignalEmitter } from "./deadline.ts";
import {
  DEFAULT_CALL_CAP,
  DEFAULT_STEP_TIMEOUT_MS,
  KERNEL_ENTER_CALL,
  OpDispatcher,
  ScriptRun,
  ScriptThrownError,
  TurnQueue,
  buildKernelBootstrap,
  engineEndedError,
  type DispatcherScriptContext,
  type OpHandler,
  type ScriptBindingHandle,
  type ScriptRunHost,
} from "./dispatcher.ts";
import { TimerRegistry, type TimerOwner } from "./timers.ts";

const MAX_RETIRED_SCRIPTS = 256;
const PARTIAL_OUTPUT_RING = 4096;
const MEMORY_READ_MS = 100;
const OVER_CALLS_LIMIT = 20;
const OVER_REFUSE_LIMIT = 20;
const OVER_TIMERS_QUEUE_LIMIT = 1000;
const BUILTIN_CONSOLE_ONLY = new Set(["log", "preview", "sleep"]);

export function createMemoryChecker(limitBytes?: number): (isFirstRead: boolean) => boolean {
  const defaultLimit = () => {
    if (limitBytes !== undefined) return limitBytes;
    const total =
      typeof (process as any).constrainedMemory === "function"
        ? Math.min(Number((process as any).constrainedMemory()) || Infinity, 4_294_967_296)
        : 2_147_483_648;
    return Math.min(4_294_967_296, Math.max(1_073_741_824, total / 4));
  };
  let baseline = { rss: 0, heapUsed: 0 };
  let cooldownUntil = 0;

  return (isFirstRead: boolean) => {
    const limit = defaultLimit();
    if (isFirstRead) {
      baseline = process.memoryUsage();
      cooldownUntil = 0;
      return false;
    }
    const rssDelta = process.memoryUsage.rss() - baseline.rss;
    const now = performance.now();
    if (rssDelta <= limit * 1.125 || (now < cooldownUntil && rssDelta <= limit * 1.5)) {
      return false;
    }
    const bunGlobal = (globalThis as Record<string, any>).Bun;
    if (typeof bunGlobal?.gc === "function") bunGlobal.gc(true);
    cooldownUntil = now + (performance.now() - now) * 5;
    const { rss, heapUsed } = process.memoryUsage();
    const netRss = rss - baseline.rss;
    return (netRss > limit && heapUsed - baseline.heapUsed > limit / 2) || netRss > limit * 1.5;
  };
}

class TurnTracker {
  count = 0;
  readonly started = new SignalEmitter();
  onStart?: (owner: ScriptExecution, kind: "start" | "resume") => void;

  start(owner: ScriptExecution): void {
    this.count++;
    this.started.emit();
    this.onStart?.(owner, "start");
  }

  resume(owner: ScriptExecution): void {
    this.started.emit();
    this.onStart?.(owner, "resume");
  }
}

export interface ScriptExecutionOptions {
  tools: Map<string, ToolDefinition>;
  adapters: HostAdapters;
  evalId?: number;
  stopSignal?: AbortSignal;
  onProgress?: (event: ToolCallEvent) => void;
  onHostWait?: (phase: "start" | "end") => void;
  outside: boolean;
}

let nextToolCallSeq = 0;

export class ScriptExecution implements TimerOwner, ScriptBindingHandle {
  readonly shared: Repl;
  readonly console = new ScriptConsole();
  readonly homePaths: HomePathTracker;
  readonly timers = new Set<number>();
  readonly notedPartialOutputs = new Set<string>();
  readonly notedRefusedValues: { kind: string; place: string }[] = [];
  readonly outside: boolean;
  readonly stopSignal?: AbortSignal;
  readonly stepBudget: number;
  readonly evalId?: number;
  cwd: string;
  timersCleared = 0;
  timersRefused = 0;
  ranOut = false;
  clockStops = 0;
  budgetStops = 0;
  memoryStops = 0;
  ended = false;
  cancelled = false;
  pendingCalls = 0;
  onIdle?: () => void;
  onCallSettled?: () => void;
  onToolCallCap?: (err: Error) => void;
  onCodeRanWhenOver?: () => void;
  firstCallAt?: number;
  ringLines = 0;
  callsWhenOver = 0;
  run?: ScriptRun;

  #tools: Map<string, ToolDefinition>;
  #adapters: HostAdapters;
  #onProgress?: (event: ToolCallEvent) => void;
  #onHostWait?: (phase: "start" | "end") => void;
  #endCallbacks: (() => void)[] = [];
  #sleepRejectors: (() => void)[] = [];
  #rejectingSleeps = false;
  #refusedTimersWhenOver = 0;
  #callCount = 0;
  #hitCallCap = false;

  constructor(shared: Repl, opts: ScriptExecutionOptions) {
    this.shared = shared;
    this.outside = opts.outside;
    this.stopSignal = opts.stopSignal;
    this.evalId = opts.evalId;
    this.cwd = shared.getCwd();
    this.stepBudget = shared.stepBudget;
    this.#tools = opts.tools;
    this.#adapters = opts.adapters;
    this.#onProgress = opts.onProgress;
    this.#onHostWait = opts.onHostWait;
    this.homePaths = new HomePathTracker(shared.homeSpellings, (line) =>
      this.console.warn(line),
    );
  }

  get isOver(): boolean {
    return this.ended && this.stopSignal?.aborted === true;
  }

  get rejectingSleeps(): boolean {
    return this.#rejectingSleeps;
  }

  get toolNamesList(): string[] {
    return [...this.#tools.keys()];
  }

  hasTool(name: string): boolean {
    return this.#tools.has(name);
  }

  begin(): void {
    this.cwd = this.shared.getCwd();
    this.shared.turns.start(this);
  }

  end(reason: "returned" | "cancelled"): void {
    if (this.ended) return;
    this.ended = true;
    this.cancelled = reason === "cancelled";
    this.timersCleared = this.shared.timers.clearOf(this);
    this.#endCallbacks.splice(0).forEach((fn) => fn());
  }

  whenEnded(fn: () => void): void {
    this.#endCallbacks.push(fn);
  }

  noteStop(by: "clock" | "budget" | "memory"): void {
    if (by === "clock") this.clockStops++;
    else if (by === "memory") this.memoryStops++;
    else this.budgetStops++;
  }

  endOnAbort(signal?: AbortSignal): void {
    if (!signal) return;
    if (signal.aborted) {
      this.end("cancelled");
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        this.end("cancelled");
        this.#rejectQueuedSleeps();
      },
      { once: true },
    );
  }

  holdPending(): () => void {
    this.pendingCalls++;
    return () => {
      this.pendingCalls--;
      if (this.ended && this.pendingCalls === 0) this.onIdle?.();
    };
  }

  callToolAsSent(name: string, rawInput: unknown): Promise<unknown> {
    if (
      this.cancelled ||
      (this.isOver && this.callsWhenOver >= OVER_CALLS_LIMIT) ||
      this.#callCount >= this.shared.maxToolCallsPerScript
    ) {
      return this.call(name, neverResolves);
    }
    let parsed: unknown;
    try {
      parsed = parseSanitizedToolInput(name, rawInput);
    } catch (err) {
      return this.call(name, () => {
        this.console.warn(err instanceof Error ? err.message : String(err));
        throw err;
      });
    }
    return this.call(name, () => this.#invokeTool(name, parsed));
  }

  call(label: string, fn: () => unknown): Promise<unknown> {
    if (this.cancelled) return neverResolves();
    return this.#guardedCall(label, fn).then(
      (res) => (this.cancelled ? neverResolves() : res),
      (err) => {
        if (this.cancelled) return neverResolves();
        throw err;
      },
    );
  }

  async hostWait<T>(fn: () => Promise<T> | T, resumeAfter = false): Promise<T> {
    if (this.outside) return await fn();
    const { turns } = this.shared;
    this.#onHostWait?.("start");
    const before = turns.count;
    try {
      return await this.#trackOutstanding(fn);
    } finally {
      this.#onHostWait?.("end");
      if (resumeAfter && turns.count > before) turns.resume(this);
      else await this.resumed();
    }
  }

  async resumed(): Promise<void> {
    if (this.outside) return;
    await Promise.resolve();
    this.shared.turns.resume(this);
  }

  refuseTimer(onRefused?: () => void): void {
    this.timersRefused++;
    if (!this.isOver) {
      this.#queueSleepReject(onRefused);
      return;
    }
    if (onRefused !== undefined && ++this.#refusedTimersWhenOver <= OVER_REFUSE_LIMIT) {
      this.#queueSleepReject(onRefused);
      this.#rejectQueuedSleeps();
    }
    this.onCodeRanWhenOver?.();
  }

  #queueSleepReject(fn?: () => void): void {
    if (fn !== undefined && !this.cancelled && this.#sleepRejectors.length < OVER_TIMERS_QUEUE_LIMIT) {
      this.#sleepRejectors.push(fn);
    }
  }

  #rejectQueuedSleeps(): void {
    if (!this.ranOut) this.#sleepRejectors.length = 0;
    if (this.#rejectingSleeps || this.#sleepRejectors.length === 0) return;
    this.#rejectingSleeps = true;
    Promise.resolve().then(() => {
      this.#rejectingSleeps = false;
      const batch = this.#sleepRejectors.splice(0);
      if (!this.cancelled) batch.forEach((fn) => fn());
    });
  }

  async #invokeTool(name: string, rawInput: unknown): Promise<unknown> {
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new Error(`${name} is not available in this REPL call`);
    }
    const checkedInput = this.homePaths.checkedInput(name, rawInput);
    const toolUseId = `call_${++nextToolCallSeq}`;
    const signal = this.stopSignal ?? new AbortController().signal;

    this.#onProgress?.({
      toolUseId,
      toolName: name,
      toolInput: checkedInput,
      phase: "start",
    });

    try {
      let finalInput = checkedInput;
      if (tool.validateInput) {
        const validated = tool.validateInput(finalInput);
        if (!validated.ok) {
          this.#emitError(toolUseId, name, finalInput, validated.error);
          return this.#handleToolFailure(tool, validated.error);
        }
        finalInput = validated.data;
      }

      if (this.#adapters.beforeToolCall) {
        const decision = await this.#adapters.beforeToolCall({
          toolName: name,
          input: finalInput,
          evalId: this.evalId,
          isMcp: tool.isMcp === true,
        });
        if (!decision.allow) {
          const msg = `Permission denied for ${name}: ${decision.reason}`;
          this.#emitError(toolUseId, name, finalInput, msg);
          return this.#handleToolFailure(tool, msg);
        }
        if (decision.updatedInput !== undefined) {
          finalInput = decision.updatedInput;
        }
      }

      const timeoutMs =
        isPlainObject(finalInput) && typeof finalInput.timeout === "number" && finalInput.timeout > 0
          ? finalInput.timeout
          : undefined;

      this.#onProgress?.({
        toolUseId,
        toolName: name,
        toolInput: finalInput,
        phase: "executing",
        nativeTimeoutMs: timeoutMs,
      });

      const result = await tool.execute(finalInput, {
        cwd: this.cwd,
        signal,
        evalId: this.evalId,
        toolUseId,
      });

      this.shared.recordToolUsed(name);
      this.#onProgress?.({
        toolUseId,
        toolName: name,
        toolInput: finalInput,
        phase: "complete",
        result,
      });
      return tool.isMcp === true ? markGuardedLists(result) : result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#emitError(toolUseId, name, checkedInput, msg);
      if (err instanceof McpToolError || err instanceof ReplOpError) throw err;
      return this.#handleToolFailure(tool, msg);
    }
  }

  #emitError(toolUseId: string, toolName: string, toolInput: unknown, error: string): void {
    this.#onProgress?.({
      toolUseId,
      toolName,
      toolInput,
      phase: "error",
      error,
    });
  }

  #handleToolFailure(tool: ToolDefinition, message: string): { error: string } {
    if (tool.isMcp === true && this.#adapters.mcpErrorsThrow !== false) {
      throw new McpToolError(tool.name, message);
    }
    return { error: message };
  }

  async #guardedCall(label: string, fn: () => unknown): Promise<unknown> {
    if (this.isOver) {
      const over = ++this.callsWhenOver - OVER_CALLS_LIMIT;
      this.onCodeRanWhenOver?.();
      if (over > 0) {
        if (this.ranOut && over <= OVER_REFUSE_LIMIT) {
          await Promise.resolve();
          this.shared.turns.start(this);
          throw new ScriptOverError();
        }
        return neverResolves();
      }
    }
    const cap = this.shared.maxToolCallsPerScript;
    if (this.#callCount >= cap) {
      if (this.#hitCallCap) return neverResolves();
      this.#hitCallCap = true;
      const err = new Error(
        `${label}: this script has made ${cap.toLocaleString("en-US")} calls, its cap. The call was not made, and no later call of this script will be answered.`,
      );
      this.onToolCallCap?.(err);
      throw err;
    }

    this.#callCount++;
    this.firstCallAt ??= performance.now();
    this.pendingCalls++;
    this.#onHostWait?.("start");
    try {
      return await this.#trackOutstanding(async () => {
        try {
          return await fn();
        } finally {
          await Promise.resolve();
        }
      });
    } finally {
      this.#onHostWait?.("end");
      this.pendingCalls--;
      this.onCallSettled?.();
      this.shared.turns.start(this);
      if (this.ended && this.pendingCalls === 0) this.onIdle?.();
    }
  }

  async #trackOutstanding<T>(fn: () => Promise<T> | T): Promise<T> {
    const { outstanding } = this.shared;
    const signal = this.stopSignal;
    if (signal === undefined || signal.aborted) return await fn();
    let active = false;
    const release = () => {
      if (!active) return;
      active = false;
      outstanding.count--;
      outstanding.changed.emit(this, "end");
    };
    try {
      active = true;
      outstanding.count++;
      outstanding.changed.emit(this, "start");
      signal.addEventListener("abort", release, { once: true });
      if (signal.aborted) release();
      return await fn();
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }
}

function neverResolves(): Promise<never> {
  return new Promise(() => {});
}

export interface ReplOptions {
  engine?: ReplEngine;
  adapters?: HostAdapters;
  stepTimeoutMs?: number;
  stepBudget?: number;
  consoleIsRing?: boolean;
  skipEngineCheck?: boolean;
  onSwallowedRejection?: (msg: string) => void;
}

export class Repl implements ScriptRunHost {
  readonly messages: TurnQueue;
  readonly ring = new RingConsole();
  readonly toolNames = new Set<string>();
  readonly homeSpellings = new Set<string>();
  readonly turns = new TurnTracker();
  readonly timers: TimerRegistry;
  readonly outstanding = { count: 0, changed: new SignalEmitter<[unknown, "start" | "end"]>() };
  readonly unset = new UnsetTracker();
  readonly maxToolCallsPerScript: number;
  readonly stepBudget: number;

  #engine: ReplEngine;
  #session: EngineSession;
  #dispatcher: OpDispatcher;
  #adapters: HostAdapters;
  #tools = new Map<string, ToolDefinition>();
  #runs = new Map<number, ScriptRun>();
  #retired = new Set<number>();
  #pendingRetire = new Set<number>();
  #installedTools = new Set<string>();
  #firingTimers = new Set<number>();
  #partialOutputs = new Map<number, unknown>();
  #nextPartialId = 0;
  #nextTag = SYSTEM_TAG;
  #bootstrapGlobals?: Set<string>;
  #cachedGlobalNames: string[] = [];
  #poisonedGlobal?: string;
  #stepTimeoutMs: number;
  #memoryChecker: (isFirstRead: boolean) => boolean;
  #outsideRun: { tag: number; binding: ScriptExecution; ending?: Promise<void>; within<T>(f: () => T): T };
  #closedRun: { tag: number; binding: ScriptExecution; ending?: Promise<void>; within<T>(f: () => T): T };
  #usedToolsThisTurn = new Set<string>();

  constructor(options: ReplOptions = {}) {
    installUnhandledRejectionFilter(options.onSwallowedRejection);
    const engine = options.engine ?? bunLinkEngine;
    if (!options.skipEngineCheck) {
      const check = checkEngine();
      if (check !== "passed") {
        throw new Error(
          `The REPL cannot run scripts in this session: the JavaScript engine check failed (${check}).`,
        );
      }
    }

    this.#engine = engine;
    this.#adapters = options.adapters ?? {};
    this.#stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    this.stepBudget = options.stepBudget ?? 300_000_000;
    this.maxToolCallsPerScript =
      this.#adapters.maxToolCallsPerScript ?? DEFAULT_CALL_CAP;
    this.#memoryChecker = createMemoryChecker(this.#adapters.memoryLimitBytes);
    this.timers = new TimerRegistry(this.turns);

    for (const tool of this.#adapters.tools ?? []) {
      this.#tools.set(tool.name, tool);
      this.toolNames.add(tool.name);
    }

    this.#outsideRun = this.#makeSyntheticRun(false);
    this.#closedRun = this.#makeSyntheticRun(true);

    this.#session = engine.open({
      ops: opDescriptorList(),
      called: (call) => this.#dispatcher.answer(call, this.#contextForCall(call)),
      released: (tag) => this.#releaseTag(tag),
    });
    this.messages = new TurnQueue(
      this.#session,
      (res, tag, elapsedMs) => this.#handleEngineError(res, tag, elapsedMs),
      () => this.#stepTimeoutMs,
    );
    this.#dispatcher = new OpDispatcher(
      this.messages,
      this.#createOpHandlers(),
      () => this.#stepTimeoutMs,
    );
    this.turns.onStart = (owner, kind) => {
      if (kind === "start") this.#dispatcher.turnStarted(owner);
    };

    const shellKind =
      this.#adapters.shell && typeof this.#adapters.shell === "object"
        ? this.#adapters.shell.kind
        : "bash";
    const bootstrap = buildKernelBootstrap(engine, {
      shellKind,
      consoleIsRing: options.consoleIsRing ?? true,
      memory: this.#session.inProcess
        ? {
            readMs: MEMORY_READ_MS,
            message:
              "REPL: the code used too much memory without awaiting a tool call or a timer, and was stopped. Check for a loop that never ends. Set large variables to null to free them, and run work on large data in a shell command.",
          }
        : undefined,
    });

    this.messages.post({
      tag: SYSTEM_TAG,
      send: (session) => session.run(bootstrap, { timeoutMs: this.#stepTimeoutMs, tag: SYSTEM_TAG }),
      reported: (res) => {
        const names = parseStringArrayResult(res);
        if (names) this.#bootstrapGlobals = new Set(names);
      },
    });
  }

  get isLost(): boolean {
    return this.messages.lost !== undefined;
  }

  stepTimeoutMs = (): number => this.#stepTimeoutMs;

  getCwd(): string {
    const c = this.#adapters.cwd;
    return typeof c === "function" ? c() : c ?? process.cwd();
  }

  registerTool(tool: ToolDefinition): void {
    this.#tools.set(tool.name, tool);
    this.toolNames.add(tool.name);
  }

  unregisterTool(name: string): boolean {
    const existed = this.#tools.delete(name);
    this.toolNames.delete(name);
    return existed;
  }

  listTools(): ToolDefinition[] {
    return [...this.#tools.values()];
  }

  recordToolUsed(name: string): void {
    this.#usedToolsThisTurn.add(name);
  }

  takeUsedTools(): string[] {
    const used = [...this.#usedToolsThisTurn];
    this.#usedToolsThisTurn.clear();
    return used;
  }

  clearAllTimers(): void {
    this.timers.clearAll();
  }

  scriptGlobalNames(): string[] {
    this.#refreshGlobalNames();
    return this.#cachedGlobalNames.filter((name) => !this.unset.names.has(name));
  }

  isGlobalName = (name: string): boolean => {
    return (
      (this.#bootstrapGlobals?.has(name) ?? Object.hasOwn(globalThis, name)) ||
      this.toolNames.has(name)
    );
  };

  enter(opts: {
    evalId?: number;
    stopSignal?: AbortSignal;
    onProgress?: (event: ToolCallEvent) => void;
    onHostWait?: (phase: "start" | "end") => void;
  } = {}): ScriptRun {
    this.#usedToolsThisTurn.clear();
    const binding = new ScriptExecution(this, {
      tools: new Map(this.#tools),
      adapters: this.#adapters,
      evalId: opts.evalId,
      stopSignal: opts.stopSignal,
      onProgress: opts.onProgress,
      onHostWait: opts.onHostWait,
      outside: false,
    });
    const run = new ScriptRun(
      this,
      {
        toolNames: this.toolNames,
        unset: this.unset,
        homePaths: binding.homePaths,
        warn: (line) => binding.console.warn(line),
      },
      binding,
      ++this.#nextTag,
    );
    this.#syncGlobals();
    if (this.#poisonedGlobal !== undefined) {
      throw new VMContextPoisonedError(this.#poisonedGlobal);
    }
    binding.run = run;
    binding.whenEnded(() => this.#onScriptEnded(run));
    this.#runs.set(run.tag, run);
    this.#pendingRetire.add(run.tag);
    binding.begin();
    this.#dispatcher.takeBudget(binding);
    binding.endOnAbort(opts.stopSignal);
    return run;
  }

  thrownText(err: unknown): string {
    if (err instanceof Error) return err.message;
    return stripInstrumentation(err instanceof ScriptThrownError ? err.text : String(err));
  }

  compile(code: string, source: { name: string; lineOffset: number }): string {
    const transformed = this.#engine.script?.(code) ?? code;
    this.#session.check?.(transformed, source);
    return transformed;
  }

  send(
    code: string,
    opts: { timeoutMs: number; tag: number; input: string; source: { name: string; lineOffset: number } },
  ): EngineRunResult | Promise<EngineRunResult> {
    this.#pendingRetire.delete(opts.tag);
    return this.#session.run(code, opts);
  }

  fire(timerId: number, owner: ScriptRun): void {
    this.#dispatcher.takeBudget(owner.binding);
    if (this.#firingTimers.has(timerId)) return;
    this.#firingTimers.add(timerId);
    this.#pendingRetire.delete(owner.tag);
    this.#postKernelEnter(owner.tag, () => {
      this.#firingTimers.delete(timerId);
      return owner.binding.ended ? undefined : { fire: timerId };
    });
  }

  keepPartialOutput(info: unknown): number {
    const id = ++this.#nextPartialId;
    this.#partialOutputs.set(id, info);
    this.#partialOutputs.delete(id - PARTIAL_OUTPUT_RING);
    return id;
  }

  partialOutput(id: number): unknown {
    return this.#partialOutputs.get(id);
  }

  close(): void {
    this.clearAllTimers();
    this.#session.close();
  }

  #makeSyntheticRun(ended: boolean) {
    const binding = new ScriptExecution(this, {
      tools: new Map(),
      adapters: this.#adapters,
      outside: true,
    });
    if (ended) binding.end("cancelled");
    const ctx: {
      tag: number;
      binding: ScriptExecution;
      ending?: Promise<void>;
      within<T>(fn: () => T): T;
    } = {
      tag: SYSTEM_TAG,
      binding,
      within: (fn) => fn(),
    };
    return ctx;
  }

  #contextForCall(call: EngineCall): DispatcherScriptContext {
    const ctx: DispatcherScriptContext | undefined =
      this.#runs.get(call.tag) ??
      (call.tag === SYSTEM_TAG ? this.#outsideRun : this.#closedRun);
    if (
      call.name === "stopped" &&
      (ctx.binding.ended || ctx.binding.outside)
    ) {
      const activeTag = this.messages.turnOf ?? SYSTEM_TAG;
      return this.#runs.get(activeTag) ?? ctx;
    }
    return ctx;
  }

  #postKernelEnter(
    tag: number,
    buildInput: () => unknown,
    reported?: (res: EngineRunResult | undefined) => void,
  ): void {
    this.messages.post({
      tag,
      send: (session) => {
        const input = buildInput();
        return input === undefined
          ? undefined
          : session.run(KERNEL_ENTER_CALL, {
              timeoutMs: this.#stepTimeoutMs + 1500,
              tag,
              input: JSON.stringify(input),
            });
      },
      reported,
    });
  }

  #syncGlobals(): void {
    const newTools = [...this.toolNames].filter((n) => !this.#installedTools.has(n));
    newTools.forEach((n) => this.#installedTools.add(n));
    this.#postKernelEnter(
      SYSTEM_TAG,
      () => ({
        install: {
          tools: newTools,
          armed: [...this.timers.armed.keys(), ...this.#firingTimers],
        },
      }),
      (res) => {
        if (res === undefined || (res.ok && res.value === "")) return;
        this.#poisonedGlobal = res.ok ? String(res.value).slice(0, 200) : "(script globals)";
        const err = new VMContextPoisonedError(this.#poisonedGlobal);
        this.messages.lose(err.message);
        this.#handleEngineError(
          { ok: false, cause: "lost", error: err.message },
          SYSTEM_TAG,
          0,
        );
      },
    );
  }

  #refreshGlobalNames(done?: () => void): void {
    this.#postKernelEnter(
      SYSTEM_TAG,
      () => ({ names: true }),
      (res) => {
        this.#cachedGlobalNames = parseStringArrayResult(res) ?? this.#cachedGlobalNames;
        done?.();
      },
    );
  }

  #onScriptEnded(run: ScriptRun): void {
    const { tag, binding } = run;
    if (binding.cancelled) {
      this.messages.cancel(tag);
      this.#dispatcher.forgetAllOf(tag);
    }
    if (!this.#session.inProcess) this.#refreshGlobalNames();
    this.#retired.add(tag);
    if (this.#pendingRetire.has(tag)) this.#releaseTag(tag);
    if (this.#retired.size > MAX_RETIRED_SCRIPTS) {
      const waiting = this.#dispatcher.waitingTags();
      const evict = [...this.#retired].find(
        (t) => !waiting.has(t) && this.#runs.get(t)?.binding.pendingCalls === 0,
      );
      if (evict !== undefined) this.#releaseTag(evict);
    }
  }

  #releaseTag(tag: number): void {
    if (this.#retired.delete(tag)) {
      this.#pendingRetire.delete(tag);
      this.#runs.delete(tag);
      this.#dispatcher.forgetAllOf(tag);
    } else if (this.#runs.has(tag)) {
      this.#pendingRetire.add(tag);
    }
  }

  #handleEngineError(res: EngineRunResult, tag: number, elapsedMs: number): void {
    if (res.ok) return;
    if (res.cause === "lost") {
      for (const run of this.#runs.values()) {
        run.fail(
          engineEndedError(
            `REPL: the script was stopped (${res.error}), and the REPL lost its variables and functions.`,
          ),
        );
      }
    } else if (res.cause === "timeout") {
      const run = this.#runs.get(res.tag ?? tag);
      const limitMs = this.#stepTimeoutMs;
      const syncTimeout = run?.hasWaited === false;
      const stoppers = [...this.#runs.values()]
        .filter((r) => r === run || (!syncTimeout && r.hasWaited && !r.binding.ended))
        .map((r) =>
          r.stopped(
            engineEndedError(
              r === run
                ? `REPL: ${
                    syncTimeout
                      ? `the script's synchronous run took ${limitMs} ms, its wall clock,`
                      : `a turn ran ${elapsedMs} ms, past its wall clock of ${limitMs} ms,`
                  } and was stopped. The step budget counts loops and calls, not the time one built-in call takes, such as a regular expression match over a long input; give such a call less to do.`
                : `REPL: this script was stopped, because code in this REPL ran past the wall clock of ${limitMs} ms, which stops every running script. The slow code may be another script's or this one's. What this script defined is kept. Check what it did, then run the rest again.`,
            ),
          ),
        );
      this.#refreshGlobalNames(() => stoppers.forEach((stop) => stop()));
    }
  }

  #createOpHandlers(): Record<string, OpHandler> {
    const repl = this;
    const shell = (): ShellAdapter | undefined =>
      repl.#adapters.shell && typeof repl.#adapters.shell === "object"
        ? repl.#adapters.shell
        : undefined;
    const fsAdapter = (): FileAdapter | undefined =>
      repl.#adapters.fs && typeof repl.#adapters.fs === "object" ? repl.#adapters.fs : undefined;
    const discovery = (): ToolDiscoveryProvider | undefined => repl.#adapters.discovery;

    const noteMiss = (script: ScriptExecution, filePath: string, content: string, old: string) => {
      const hint = describeClosestText(content, old);
      if (hint) script.console.warn(`[edit ${filePath}: ${hint}]`);
    };

    return {
      // Lifecycle
      firstWait: (s: ScriptExecution) => s.run?.firstWait(),
      returned: (s: ScriptExecution, { value }) => s.run?.returned(value),
      threw: (s: ScriptExecution, { text, stack, wasText }) =>
        s.run?.threw(String(text), String(stack), Boolean(wasText)),
      reached: (s: ScriptExecution, { slot, at }) =>
        repl.unset.reach(Number(slot), Number(at)),
      stopped: (s: ScriptExecution, { by }) =>
        s.noteStop(by as "clock" | "budget" | "memory"),
      isOver: (s: ScriptExecution) => s.isOver,
      isOverMemory: (_s: ScriptExecution, { isFirstRead }) =>
        repl.#memoryChecker(Boolean(isFirstRead)),

      // Clock / Timers
      now: () => Date.now(),
      zone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      setTimer: (s: ScriptExecution, { ms, repeats }) =>
        repl.timers.arm(s, ms as number | undefined, Boolean(repeats), (id) => s.run?.fire(id)),
      clearTimer: (_s: ScriptExecution, { id }) => {
        if (id !== undefined) repl.timers.disarm(Number(id));
      },
      sleep: (s: ScriptExecution, { ms }) =>
        new Promise<boolean>((resolve) => {
          repl.timers.arm(
            s,
            ms as number | undefined,
            false,
            () => resolve(true),
            () => resolve(false),
          );
        }),

      // Console
      log: (s: ScriptExecution, { line }) => s.console.log(String(line)),
      console: (s: ScriptExecution, { level, line }) => {
        if (level === "error" || level === "warn") s.console.warn(String(line));
        else s.console.log(String(line));
      },
      consoleToRing: (s: ScriptExecution, { line }) => {
        s.ringLines++;
        repl.ring.push(String(line));
      },
      consoleTail: (_s: ScriptExecution, { lines }) =>
        repl.ring.tail(typeof lines === "number" && lines > 0 ? lines : 20),
      consoleBuffer: () => repl.ring.buffer(),
      consoleDropped: () => repl.ring.dropped,
      note: (s: ScriptExecution, { line }) => s.console.warn(String(line)),

      // Base64
      atob: (_s: ScriptExecution, { text }) => atob(String(text)),
      btoa: (_s: ScriptExecution, { text }) => btoa(String(text)),

      // Shell
      rawCheckIsOff: () => false,
      placeCheckIsOff: () => false,
      noteRefusedValue: (s: ScriptExecution, { kind, place }) => {
        s.notedRefusedValues.push({ kind: String(kind), place: String(place) });
      },
      notePartialOutput: (s: ScriptExecution, { id, reader, onCommand }) => {
        if (typeof id !== "number") return;
        const info = repl.partialOutput(id) as
          | { describe?: (reader: string, onCommand: boolean) => string }
          | undefined;
        if (!info?.describe) return;
        const r = reader === "lines" || reader === "json" ? reader : "text";
        const msg = info.describe(r, Boolean(onCommand));
        const key = `${id} ${info.describe("text", Boolean(onCommand))}`;
        if (!s.notedPartialOutputs.has(key)) {
          s.notedPartialOutputs.add(key);
          s.console.warn(msg);
        }
      },
      sh: (s: ScriptExecution, { cmd, timeout, dir, wantsWhole, written }) => {
        const sh = shell();
        if (!sh) {
          return s.call("sh", () => ({
            stdout: "",
            stderr: "Shell execution is disabled in this REPL session.",
            exitCode: 1,
            error: "Shell execution is disabled in this REPL session.",
            text: "[error] Shell execution is disabled in this REPL session.",
            truncated: false,
            stdoutWhole: false,
          }));
        }
        return s.call("sh", async () => {
          const command = String(cmd);
          const timeoutMs = typeof timeout === "number" ? timeout : undefined;
          const baseDir = s.cwd;
          const prefix =
            baseDir !== repl.getCwd()
              ? sh.kind === "bash"
                ? `cd ${posixQuote(baseDir)} && `
                : `Set-Location -LiteralPath ${psQuote(baseDir)}; `
              : "";
          const raw = await sh.exec({
            command: prefix + command,
            cwd: baseDir,
            timeoutMs,
            signal: s.stopSignal ?? new AbortController().signal,
          });
          repl.recordToolUsed(sh.kind === "bash" ? "Bash" : "PowerShell");
          return buildShellRecord(raw, {
            wantsWhole: Boolean(wantsWhole),
            written: typeof written === "string" ? written : command,
            keepPartial: (entry) => repl.keepPartialOutput(entry),
            warn: (line) => s.console.warn(line),
            ended: s.ended,
          });
        });
      },

      // Files
      readFile: (s: ScriptExecution, { path: filePath, offset, limit, probe, isHelpersRead }) => {
        const fs = fsAdapter();
        if (!fs) return { error: "File operations are disabled in this REPL session." };
        const p = String(filePath);
        const resolved = path.isAbsolute(p) || s.homePaths.admits(p) ? p : path.resolve(s.cwd, p);
        return s.call("Read", async () => {
          repl.recordToolUsed("Read");
          return fs.readFile({
            path: resolved,
            cwd: s.cwd,
            offset: typeof offset === "number" ? offset : undefined,
            limit: typeof limit === "number" ? limit : undefined,
            probe: Boolean(probe),
            isHelpersRead: Boolean(isHelpersRead),
            signal: s.stopSignal ?? new AbortController().signal,
          });
        });
      },
      writeFile: (s: ScriptExecution, { path: filePath, text }) => {
        const fs = fsAdapter();
        if (!fs) return { error: "File operations are disabled in this REPL session." };
        const p = String(filePath);
        const resolved = path.isAbsolute(p) || isTildePath(p) ? p : path.resolve(s.cwd, p);
        return s.call("Write", async () => {
          repl.recordToolUsed("Write");
          return fs.writeFile({
            path: resolved,
            cwd: s.cwd,
            content: String(text),
            signal: s.stopSignal ?? new AbortController().signal,
          });
        });
      },
      editOnce: (s: ScriptExecution, { path: filePath, old, next, all, notesMiss }) => {
        const fs = fsAdapter();
        if (!fs) return { error: "File operations are disabled in this REPL session." };
        const p = String(filePath);
        const resolved = path.isAbsolute(p) || isTildePath(p) ? p : path.resolve(s.cwd, p);
        return s.call("Edit", async () => {
          repl.recordToolUsed("Edit");
          const res = await fs.editOnce({
            path: resolved,
            cwd: s.cwd,
            old: String(old),
            next: String(next),
            all: Boolean(all),
            signal: s.stopSignal ?? new AbortController().signal,
          });
          if ("error" in res && Boolean(notesMiss)) {
            const readRes = await fs.readFile({
              path: resolved,
              cwd: s.cwd,
              signal: s.stopSignal ?? new AbortController().signal,
            });
            if ("ok" in readRes) {
              noteMiss(s, resolved, readRes.ok.content, String(old));
            }
          }
          return res;
        });
      },
      noteMissedEdit: (s: ScriptExecution, { path: filePath, text, old }) =>
        noteMiss(s, String(filePath), String(text), String(old)),

      // Tools & discovery
      tool: (s: ScriptExecution, { name, input }) => s.callToolAsSent(String(name), input),
      searchTools: (s: ScriptExecution, { query, typeOf, max }) =>
        s.call("searchTools", async () => {
          const d = discovery();
          if (!d) return { error: "Tool discovery is not configured." };
          if (typeof query !== "string" || query.trim() === "") {
            throw new Error(
              "searchTools: pass the words to look for, e.g. searchTools('slack message')",
            );
          }
          return d.searchTools(query, typeof max === "number" ? max : undefined);
        }),
      describeTool: (s: ScriptExecution, { name, typeOf }) =>
        s.call("describeTool", async () => {
          const d = discovery();
          if (!d) return { error: "Tool discovery is not configured." };
          if (typeof name !== "string") {
            throw new Error(`describeTool: pass a tool name (a string), not a ${typeOf}`);
          }
          const info = await d.describeTool(name);
          if ("error" in info) {
            throw new Error(
              `describeTool: no tool named ${name}. searchTools('words') finds one.`,
            );
          }
          return info;
        }),

      // Running eval inspection
      running: (s: ScriptExecution) => {
        const list = repl.#adapters.evals?.list() ?? [];
        return list.map((e) => ({ ...e, self: s.evalId !== undefined && e.id === s.evalId }));
      },
      abort: (_s: ScriptExecution, { id }) => {
        if (typeof id !== "number") return "not an eval id";
        return repl.#adapters.evals?.abort(id) ?? "no such running eval";
      },
      toolNames: (s: ScriptExecution) =>
        markJsonPassthrough(
          JSON.stringify(
            s.toolNamesList.filter((n) => !BUILTIN_CONSOLE_ONLY.has(n) || repl.toolNames.has(n)),
          ),
        ),
      hasTool: (s: ScriptExecution, { name }) => s.hasTool(String(name)),
    };
  }
}

export function createRepl(options?: ReplOptions): Repl {
  return new Repl(options);
}

// --- Helpers used by shell & edit ops ---

function parseStringArrayResult(res: EngineRunResult | undefined): string[] | undefined {
  if (!res?.ok || typeof res.value !== "string") return undefined;
  try {
    return decodeStringArray(res.value);
  } catch {
    return undefined;
  }
}

function posixQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function psQuote(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

function buildShellRecord(
  raw: {
    stdout: string;
    stderr: string;
    code: number | null;
    error?: string;
    interrupted?: boolean;
    returnCodeInterpretation?: string;
    persistedOutputPath?: string;
    persistedOutputSize?: number;
    stdoutTruncated?: boolean;
    inlineChars?: number;
    withheld?: boolean;
    backgroundTaskId?: string;
    backgroundOutputPath?: string;
    timedOutAfterMs?: number;
    backgroundedByUser?: boolean;
    wholeText?: string;
    wholeTextCapped?: boolean;
  },
  ctx: {
    wantsWhole: boolean;
    written: string;
    keepPartial: (entry: unknown) => number;
    warn: (line: string) => void;
    ended: boolean;
  },
) {
  const exitMatch =
    typeof raw.code !== "number" && !raw.stdout && !raw.stderr && typeof raw.error === "string"
      ? /^Exit code (\d+)(?:\n|$)/.exec(raw.error)
      : null;
  const stdout = exitMatch ? raw.error!.slice(exitMatch[0].length) : raw.stdout;
  const stderr = raw.stderr;
  const err = exitMatch ? "" : raw.error ?? "";
  const running = raw.backgroundTaskId
    ? {
        taskId: raw.backgroundTaskId,
        outputPath: raw.backgroundOutputPath ?? "",
      }
    : undefined;
  const note =
    typeof raw.code !== "number" &&
    exitMatch === null &&
    !raw.interrupted &&
    typeof raw.returnCodeInterpretation === "string" &&
    raw.returnCodeInterpretation !== ""
      ? raw.returnCodeInterpretation
      : undefined;
  const exitCode = running
    ? null
    : typeof raw.code === "number"
      ? raw.code
      : exitMatch
        ? Number(exitMatch[1])
        : note !== undefined
          ? 1
          : err
            ? 1
            : 0;
  const empty = !stdout && !stderr && !err;
  const runningNotice = running
    ? `[still running] It was NOT killed: it continues as background task ${running.taskId}${running.outputPath ? `, and its output streams to ${running.outputPath}` : ""}.`
    : "";
  const exitLine = runningNotice
    ? ""
    : raw.interrupted && empty
      ? "[interrupted before it finished]"
      : note !== undefined
        ? `[exit 1] ${note}`
        : exitCode !== null && (exitCode !== 0 || empty)
          ? `[exit ${exitCode}]`
          : "";
  const truncated = raw.stdoutTruncated === true;
  const file = raw.persistedOutputPath;
  const after = [
    stderr && `[stderr]\n${stderr}`,
    err && `[error] ${err}`,
    runningNotice,
    exitLine,
  ]
    .filter(Boolean)
    .join("\n");
  const text = [
    stdout,
    truncated &&
      `... [output cut at ${stdout.length} chars; ${file ? `the whole of it is in ${file}` : "output truncated"}]`,
    after,
  ]
    .filter(Boolean)
    .join("\n");

  const whole =
    !truncated &&
    raw.withheld !== true &&
    exitMatch === null &&
    running === undefined &&
    !err &&
    (file === undefined || ctx.wantsWhole);

  let partialId: number | undefined;
  if (truncated || (file !== undefined && !raw.wholeText)) {
    const cmdShort = ctx.written.length > 60 ? `${ctx.written.slice(0, 60)}...` : ctx.written;
    partialId = ctx.keepPartial({
      describe: (reader: string, onCommand: boolean) => {
        if (!file) {
          return `$ \`${cmdShort}\`: .${reader}() read only the first ${stdout.length} characters of the command's output.`;
        }
        return onCommand
          ? `$ \`${cmdShort}\`: .${reader}() read the saved output in ${file}.`
          : `$ \`${cmdShort}\`: .${reader}() read only the first ${stdout.length} characters of the command's output. All of the output is in ${file}. A reader called right after $ with no await in between, as in await $\`cmd\`.text(), reads all of it.`;
      },
    });
  }

  const savedOutput =
    file !== undefined && typeof raw.persistedOutputSize === "number"
      ? {
          header: `Output too large (${raw.persistedOutputSize} bytes). Full output saved to: ${file}`,
          after,
          ...(typeof raw.inlineChars === "number" ? { inlineChars: raw.inlineChars } : {}),
        }
      : undefined;

  return {
    stdout,
    stderr: stderr || err,
    exitCode,
    text,
    ...(err ? { error: err } : {}),
    ...(file ? { file } : {}),
    ...(typeof raw.persistedOutputSize === "number" ? { bytes: raw.persistedOutputSize } : {}),
    truncated,
    stdoutWhole: whole,
    ...(raw.withheld === true ? { withheld: true } : {}),
    ...(running ? { running } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(savedOutput ? { savedOutput } : {}),
    ...(partialId !== undefined ? { partialId } : {}),
    ...(raw.wholeText !== undefined ? { wholeText: raw.wholeText } : {}),
    ...(raw.wholeTextCapped !== undefined ? { wholeTextCapped: raw.wholeTextCapped } : {}),
  };
}

const CLOSEST_LINES = 12;
const CLOSEST_COLS = 160;

export function describeClosestText(content: string, needle: string, onlyMulti = false): string {
  if (content.length > 2_000_000 || needle.length > 2_000_000) return "";
  const parts = content.split(needle).slice(0, -1);
  if (parts.length === 1 || (onlyMulti && parts.length === 0)) return "";
  if (parts.length > 1) {
    const needleNewlines = needle.split("\n").length - 1;
    let line = 1 - needleNewlines;
    const matchLines = parts.slice(0, 20).map((part) => {
      line += needleNewlines + (part.split("\n").length - 1);
      return line;
    });
    const unique = [...new Set(matchLines)];
    const extra = parts.length - matchLines.length;
    return `lines with a match: ${unique.join(", ")}${extra > 0 ? `, and ${extra} more matches` : ""}`;
  }

  const deadline = performance.now() + 100;
  const needleLines = needle.replace(/\n$/, "").split("\n");
  const fileLines = content.replace(/\n$/, "").split("\n");
  const fileTrimmed = fileLines.map((l) => l.trim());
  const needleData = needleLines.slice(0, 40).map((l) => {
    const trimmed = l.trim().slice(0, 400);
    const bigrams = new Map<string, number>();
    for (let i = 0; i + 1 < trimmed.length; i++) {
      const bg = trimmed.slice(i, i + 2);
      bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
    }
    return { trimmed, bigrams };
  });

  let bestScore = 0;
  let bestAt = -1;
  for (let i = 0; i < fileLines.length; i++) {
    if (performance.now() > deadline) return "";
    let score = 0;
    for (let j = 0; j < needleData.length; j++) {
      const target = fileTrimmed[i + j];
      if (target === undefined || score + needleData.length - j <= bestScore) break;
      const { trimmed, bigrams } = needleData[j]!;
      if (trimmed === target) {
        score += trimmed.length < 2 ? 0.5 : 1;
      } else if (trimmed.length < 2 || target.length > 2000) {
        continue;
      } else if (target.includes(trimmed)) {
        score += 0.95;
      } else {
        const seen = new Map<string, number>();
        let hits = 0;
        for (let k = 0; k + 1 < target.length; k++) {
          const bg = target.slice(k, k + 2);
          const cur = seen.get(bg) ?? 0;
          if (cur < (bigrams.get(bg) ?? 0)) {
            hits++;
            seen.set(bg, cur + 1);
          }
        }
        score += (2 * hits) / Math.max(1, trimmed.length + target.length - 2);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestAt = i;
    }
  }

  const nonTrivial = needleData.filter((d) => d.trimmed.length > 1).length;
  if (nonTrivial === 0 || bestScore / nonTrivial < 0.5 || bestAt < 0) return "";

  const lastIdx = needleLines.length - 1;
  const diffIdx = needleLines.findIndex((line, offset) => {
    const fLine = fileLines[bestAt + offset] ?? "";
    return lastIdx === 0
      ? !fLine.includes(line)
      : offset === 0
        ? !fLine.endsWith(line)
        : offset === lastIdx
          ? !fLine.startsWith(line)
          : fLine !== line;
  });
  const at = diffIdx === -1 ? lastIdx : diffIdx;
  const yours = `${needleLines[at] ?? ""}${diffIdx === -1 ? "\n" : ""}`;
  const theirs = fileLines[bestAt + at];
  let col = 0;
  while (col < yours.length && yours[col] === theirs?.[col]) col++;
  const startCol = Math.max(0, col - CLOSEST_COLS / 2);
  const wsOnly = yours.replace(/\s/g, "") === theirs?.replace(/\s/g, "");
  const snippetStart = Math.max(0, bestAt + at - CLOSEST_LINES / 2);
  const clip = (s: string, offset: number) => {
    const slice = s.slice(offset);
    return JSON.stringify((offset > 0 ? "…" : "") + (slice.length > CLOSEST_COLS ? `${slice.slice(0, CLOSEST_COLS)}…` : slice));
  };

  return [
    `the closest text differs at line ${bestAt + at + 1}${wsOnly ? ", only in white space" : ""}`,
    `  yours: ${clip(yours, startCol)}`,
    `  file:  ${theirs === undefined ? "(end of file)" : clip(theirs, startCol)}`,
    ...(lastIdx > 0
      ? fileLines
          .slice(snippetStart, snippetStart + CLOSEST_LINES)
          .map(
            (l, idx) =>
              `  ${snippetStart + idx + 1}\t${l.length > CLOSEST_COLS ? `${l.slice(0, CLOSEST_COLS)}…` : l}`,
          )
      : []),
  ].join("\n");
}
