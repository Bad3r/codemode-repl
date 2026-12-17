import { AsyncResource } from "node:async_hooks";
import {
  SCRIPT_FILENAME,
  formatThrownWhere,
  lineOffsetFor,
  prepareScript,
  type PreparedScript,
  type PrepareScriptContext,
} from "../compiler/prepare.ts";
import { SOURCE_MARK, wrapReplEntry } from "../compiler/instrument.ts";
import { PRELUDES } from "../preludes.ts";
import {
  MAX_JSON_CHARS,
  MAX_TEXT_CHARS,
  MAX_BIGINT_DIGITS,
  encodeErrorReply,
  encodeReply,
} from "../protocol/codec.ts";
import { OP_SPECS, opDescriptorList, validateOpArgs } from "../protocol/ops.ts";
import {
  SYSTEM_TAG,
  type EngineCall,
  type EngineRunResult,
  type EngineSession,
  type ReplEngine,
} from "../vm/bunlink-engine.ts";
import {
  INTAKE_LIMITS,
  MAX_ARRAY_LENGTH,
  createGuardListsScript,
  createIntakeSanitizerScript,
  hardenVMIntrinsicsScript,
} from "../vm/hardening.ts";
import type { PauseSource } from "./deadline.ts";
import type { ScriptConsole } from "./console.ts";
import type { TimerRegistry } from "./timers.ts";

export const DEFAULT_STEP_TIMEOUT_MS = 60_000;
export const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;
export const DEFAULT_CALL_CAP = 50_000;
export const STRIDE_MAX = 64;
export const STRIDE_SLOW_MS = 5;
const REPLY_SLACK_MS = 1500;
const ASYNC_ENGINE_TIMEOUT_MS = 10_000;
const LEFTOVER_MS = 250;
const OVER_STOP_LIMIT = 1000;
const OVER_BUDGET_LIMIT = 60;
const INVALID_OP_MSG = "REPL: the host takes no such call, or an argument is too long.";

const REWRITE_PATTERNS: [string, string][] = [
  [";__replStep();", ""],
  ["__replRaw(0/*__replStep*/||", "("],
  ["0/*__replStep*/||", ""],
  ["0/*__replStep*/,", ""],
  ["{__replStep();", "{"],
  ["(__replStep(),", "("],
];

export const UNEXPIRED_PROMISE_MSG =
  "REPL: unawaited Promise coerced to string. A result used inline needs 'await' — e.g. const c = await file(f).text(); await write(f, c + s). Only the top-level keys of a returned object are awaited for you.";
export const LEFTOVER_CODE_MSG =
  "REPL: this code was stopped. The script that started it has ended, and the code kept running without waiting for anything. Await these steps inside one script.";

const KERNEL_ENTER_CALL = "__replEnter()";
const PRELUDE_GLOBALS_PARAM =
  "Array, Error, JSON, Map, Math, Number, Object, Promise, Proxy, Reflect, RegExp, String, Symbol, SyntaxError, WeakMap, globalThis";

function sliceStrictBody(source: string): string {
  const marker = "'use strict';";
  const idx = source.indexOf(marker);
  return `(${idx === -1 ? source : source.slice(idx + marker.length)})`;
}

export function buildKernelBootstrap(
  engine: ReplEngine,
  opts: {
    shellKind: "bash" | "powershell";
    consoleIsRing: boolean;
    memory?: { readMs: number; message: string };
  },
): string {
  const settings = {
    ...opts,
    ops: opDescriptorList(),
    hasClock: engine.hasClock,
    hostFrames: engine.hostFrames ?? [],
    mostDepth: engine.mostDepth,
    mostItems: MAX_ARRAY_LENGTH,
    mostTypedItems: INTAKE_LIMITS.longItems,
    mostTextChars: MAX_TEXT_CHARS,
    mostJsonChars: MAX_JSON_CHARS,
    mostDigits: MAX_BIGINT_DIGITS,
    stride: engine.hasClock
      ? { first: 1, most: STRIDE_MAX, slowMs: STRIDE_SLOW_MS }
      : { first: 4096, most: 16_384, slowMs: 50 },
    shellTextKey: "output",
    sourceMark: SOURCE_MARK,
    rewrites: REWRITE_PATTERNS,
    mcpErrorName: "McpToolError",
    unawaitedMessage: UNEXPIRED_PROMISE_MSG,
    leftoverMessage: LEFTOVER_CODE_MSG,
  };

  const entryBindings =
    "step: __replStep, raw: __replRaw, at: __replAt, enter: __replEnter";

  return `'use strict';
const { ${entryBindings} } =
${sliceStrictBody(PRELUDES.kernel)}(${engine.link}, ${JSON.stringify(settings)}, {
  harden: shownStack => { ${hardenVMIntrinsicsScript("shownStack(s)")} },
  intake: () => ({ sanitize: ${createIntakeSanitizerScript()} }),
  guardLists: ${createGuardListsScript()},
  preludes: ({ ${PRELUDE_GLOBALS_PARAM} }) => ({
    shell: ${sliceStrictBody(PRELUDES.shell)},
    file: ${sliceStrictBody(PRELUDES.file)},
    running: ${sliceStrictBody(PRELUDES.running)},
  }),
}).entries;
JSON.stringify(Object.getOwnPropertyNames(globalThis))`;
}

export class ScriptThrownError extends Error {
  readonly text: string;
  readonly vmStack: string;

  constructor(text: string, stack: string) {
    super(text);
    this.text = text;
    this.vmStack = stack;
  }
}

export function engineEndedError(message: string): Error {
  const err = new Error(message);
  err.stack = "";
  return err;
}

export interface TurnJob {
  tag: number;
  send: (session: EngineSession) => EngineRunResult | Promise<EngineRunResult> | undefined;
  reported?: (result: EngineRunResult | undefined) => void;
}

export class TurnQueue {
  #lost?: string;
  #session: EngineSession;
  #onError: (result: EngineRunResult, tag: number, elapsedMs: number) => void;
  #jobs: TurnJob[] = [];
  #afterTurn: (() => void)[] = [];
  #forgetIds: number[] = [];
  #activeJob?: TurnJob;
  #stepTimeoutMs: () => number;

  constructor(
    session: EngineSession,
    onError: (result: EngineRunResult, tag: number, elapsedMs: number) => void,
    stepTimeoutMs: () => number = () => DEFAULT_STEP_TIMEOUT_MS,
  ) {
    this.#session = session;
    this.#onError = onError;
    this.#stepTimeoutMs = stepTimeoutMs;
  }

  get lost(): string | undefined {
    return this.#lost;
  }

  get turnOf(): number | undefined {
    return this.#activeJob?.tag;
  }

  lose(reason: string): void {
    this.#lost = reason;
    this.#session.close();
  }

  post(job: TurnJob): void {
    this.#jobs.push(job);
    this.#drain();
  }

  forget(id: number): void {
    this.#forgetIds.push(id);
    this.#drain();
  }

  cancel(tag: number): void {
    if (this.#activeJob?.tag === tag && !this.#session.inProcess) {
      this.#session.cancel();
    }
  }

  afterTurn(fn: () => void): void {
    this.#afterTurn.push(fn);
  }

  #drain(): void {
    while (this.#activeJob === undefined) {
      const next = this.#jobs.shift() ?? this.#nextForgetJob();
      if (next === undefined) return;
      this.#activeJob = next;
      const startedAt = performance.now();
      const result = this.#dispatchJob(next);
      if (result instanceof Promise) {
        this.#awaitAsync(result).then((resolved) => {
          this.#finishJob(next, resolved, startedAt);
          this.#drain();
        });
        return;
      }
      this.#finishJob(next, result, startedAt);
    }
  }

  #nextForgetJob(): TurnJob | undefined {
    if (this.#forgetIds.length === 0) return undefined;
    const ids = this.#forgetIds;
    this.#forgetIds = [];
    return {
      tag: SYSTEM_TAG,
      send: (session) => session.forget(ids),
    };
  }

  #dispatchJob(job: TurnJob): EngineRunResult | Promise<EngineRunResult> | undefined {
    if (this.#lost !== undefined) return undefined;
    try {
      return job.send(this.#session);
    } catch (err) {
      return {
        ok: false,
        cause: "lost",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async #awaitAsync(promise: Promise<EngineRunResult>): Promise<EngineRunResult> {
    const { promise: timeoutPromise, reject } = Promise.withResolvers<EngineRunResult>();
    const timer = setTimeout(
      reject,
      this.#stepTimeoutMs() + ASYNC_ENGINE_TIMEOUT_MS,
      new Error("the engine did not answer"),
    );
    try {
      return await Promise.race([promise, timeoutPromise]);
    } catch (err) {
      return {
        ok: false,
        cause: "lost",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  #finishJob(job: TurnJob, result: EngineRunResult | undefined, startedAt: number): void {
    if (result?.ok === false) {
      if (result.cause === "lost") this.lose(result.error);
      this.#onError(result, job.tag, Math.round(performance.now() - startedAt));
    }
    job.reported?.(result);
    this.#afterTurn.splice(0).forEach((fn) => fn());
    this.#activeJob = undefined;
  }
}

export interface DispatcherScriptContext {
  readonly tag: number;
  readonly binding: {
    readonly isOver: boolean;
    readonly outside: boolean;
    readonly cancelled: boolean;
    readonly console: ScriptConsole;
    readonly shared: { turns: { resume: (owner: any) => void } };
    holdPending(): () => void;
  };
  ending?: Promise<void>;
  within<T>(fn: () => T): T;
}

export type OpHandler = (script: any, input: Record<string, unknown>) => unknown;

export class OpDispatcher {
  #queue: TurnQueue;
  #handlers: Record<string, OpHandler>;
  #stepTimeoutMs: () => number;
  #waiting = new Map<number, number>();
  #gcRegistry = new FinalizationRegistry<number>((id) => this.#forget(id));
  #overAtStart = new WeakMap<object, boolean>();
  #turnBudgets = new WeakMap<object, number>();
  #lateStoppedCounts = new WeakMap<object, number>();
  #overBudgetCounts = new WeakMap<object, number>();

  constructor(
    queue: TurnQueue,
    handlers: Record<string, OpHandler>,
    stepTimeoutMs: () => number = () => DEFAULT_STEP_TIMEOUT_MS,
  ) {
    this.#queue = queue;
    this.#handlers = handlers;
    this.#stepTimeoutMs = stepTimeoutMs;
  }

  answer(call: EngineCall, ctx: DispatcherScriptContext): void {
    const spec = OP_SPECS[call.name];
    const invoke = () => {
      const valid =
        spec !== undefined && (spec.mode === "async") === (call.id !== undefined)
          ? validateOpArgs(spec, call.args, call.long)
          : undefined;
      if (valid === undefined) {
        ctx.binding.console.warn(INVALID_OP_MSG);
        throw new TypeError(INVALID_OP_MSG);
      }
      const handler = this.#handlers[call.name];
      if (!handler) throw new Error(`No host handler registered for op '${call.name}'`);
      return ctx.within(() => handler(ctx.binding, valid));
    };

    if (call.id !== undefined) {
      if (!this.#waiting.has(call.id)) {
        this.#waiting.set(call.id, ctx.tag);
        this.#dispatchAsync(call.id, ctx, invoke);
      }
      return;
    }

    try {
      const value = invoke();
      if (spec?.mode === "sync") {
        const { text, long } = encodeReply(value);
        call.reply(text, long);
      }
    } catch (err) {
      call.refuse(err instanceof Error ? err.message : String(err));
    }
  }

  turnStarted(binding: object & { isOver: boolean }): void {
    this.#overAtStart.set(binding, binding.isOver);
    this.#turnBudgets.set(binding, (this.#turnBudgets.get(binding) ?? 0) + 1);
  }

  takeBudget(binding: object): boolean {
    const remaining = this.#turnBudgets.get(binding) ?? 0;
    this.#turnBudgets.set(binding, Math.max(0, remaining - 1));
    return remaining > 0;
  }

  waitingTags(): Set<number> {
    return new Set(this.#waiting.values());
  }

  forgetAllOf(tag: number): void {
    for (const [id, ownerTag] of this.#waiting) {
      if (ownerTag === tag) this.#forget(id);
    }
  }

  #forget(id: number): void {
    if (this.#waiting.delete(id)) {
      this.#queue.forget(id);
    }
  }

  #dispatchAsync(id: number, ctx: DispatcherScriptContext, invoke: () => unknown): void {
    if (ctx.ending !== undefined) {
      ctx.ending.then(() => this.#dispatchAsync(id, ctx, invoke));
      return;
    }
    if (ctx.binding.cancelled || this.#exceededOverCap(ctx.binding)) {
      this.#forget(id);
      return;
    }
    const nextTick = Promise.resolve();
    const callPromise = new Promise<unknown>((resolve) => resolve(invoke()));
    this.#gcRegistry.register(callPromise, id, callPromise);
    const tracked = callPromise.finally(() => this.#gcRegistry.unregister(callPromise));
    Promise.allSettled([tracked, nextTick]).then(([settled]) =>
      this.#settleAsync(id, ctx, settled),
    );
  }

  #exceededOverCap(binding: object & { isOver: boolean; outside: boolean }): boolean {
    if (!binding.isOver && !binding.outside) return false;
    const count = (this.#lateStoppedCounts.get(binding) ?? 0) + 1;
    this.#lateStoppedCounts.set(binding, count);
    return count > OVER_STOP_LIMIT;
  }

  #settleAsync(
    id: number,
    { tag, binding }: DispatcherScriptContext,
    settled: PromiseSettledResult<unknown>,
  ): void {
    const keepsBudget = !this.takeBudget(binding);
    if (keepsBudget && binding.isOver) {
      const count = (this.#overBudgetCounts.get(binding) ?? 0) + 1;
      this.#overBudgetCounts.set(binding, count);
      if (count > OVER_BUDGET_LIMIT) {
        this.#forget(id);
        return;
      }
    }
    const releaseHold = binding.holdPending();
    const wasOver = this.#overAtStart.get(binding) ?? binding.isOver;
    this.#overAtStart.delete(binding);
    const meta = {
      leftoverMs: wasOver ? LEFTOVER_MS : undefined,
      keepsBudget,
    };

    this.#queue.post({
      tag,
      send: (session) => {
        if (binding.cancelled) this.#forget(id);
        if (!this.#waiting.delete(id)) return undefined;
        binding.shared.turns.resume(binding);
        const { text, long } = encodeAsyncOutcome(settled, meta);
        return session.reply(id, text, this.#stepTimeoutMs() + REPLY_SLACK_MS, long);
      },
      reported: releaseHold,
    });
  }
}

function encodeAsyncOutcome(
  settled: PromiseSettledResult<unknown>,
  meta: { leftoverMs?: number; keepsBudget?: boolean },
): { text: string; long: string[] } {
  try {
    if (settled.status === "fulfilled") {
      return encodeReply(settled.value, meta);
    }
    const reason = settled.reason;
    if (reason instanceof TypeError && reason.message === INVALID_OP_MSG) {
      return encodeErrorReply({ name: "TypeError", message: INVALID_OP_MSG }, meta);
    }
    const errName = reason instanceof Error ? reason.name : undefined;
    if (errName === "McpToolError") {
      const mcp = reason as {
        name: string;
        message: string;
        toolName: string;
        error: string;
        detailJson?: string;
      };
      return encodeErrorReply(
        {
          name: mcp.name,
          message: mcp.message,
          toolName: mcp.toolName,
          error: mcp.error,
          detailJson: mcp.detailJson,
        },
        meta,
      );
    }
    if (errName === "UnwritableArgumentsError") {
      return encodeErrorReply(
        { name: "TypeError", message: reason instanceof Error ? reason.message : String(reason) },
        meta,
      );
    }
    return encodeReply(
      { error: reason instanceof Error ? reason.message : String(reason) },
      meta,
    );
  } catch (err) {
    return encodeReply({ error: err instanceof Error ? err.message : String(err) }, meta);
  }
}

export interface ScriptRunHost {
  readonly messages: TurnQueue;
  readonly isGlobalName: (name: string) => boolean;
  readonly stepTimeoutMs: () => number;
  compile(code: string, source: { name: string; lineOffset: number }): string;
  send(code: string, options: { timeoutMs: number; tag: number; input: string; source: { name: string; lineOffset: number } }): EngineRunResult | Promise<EngineRunResult>;
  fire(timerId: number, owner: ScriptRun): void;
}

export interface ScriptBindingHandle {
  readonly cancelled: boolean;
  readonly ended: boolean;
  readonly outside: boolean;
  readonly isOver: boolean;
  readonly pendingCalls: number;
  readonly stepBudget: number;
  readonly firstCallAt?: number;
  readonly clockStops: number;
  readonly budgetStops: number;
  readonly memoryStops: number;
  readonly timers: Set<number>;
  readonly console: ScriptConsole;
  readonly shared: {
    readonly outstanding: PauseSource["outstanding"];
    readonly turns: {
      started: { subscribe: (fn: () => void) => () => void };
      resume: (owner: any) => void;
    };
  };
  run?: ScriptRun;
  begin(): void;
  end(reason: "returned" | "cancelled"): void;
  whenEnded(fn: () => void): void;
  endOnAbort(signal?: AbortSignal): void;
  holdPending(): () => void;
}

export class ScriptRun implements DispatcherScriptContext {
  readonly tag: number;
  readonly binding: ScriptBindingHandle;
  readonly pauseSource: PauseSource;
  ending?: Promise<void>;

  #host: ScriptRunHost;
  #prepareCtx: PrepareScriptContext;
  #settled = Promise.withResolvers<{ v: unknown }>();
  #asyncRes = new AsyncResource("repl-script");
  #prepared?: PreparedScript;
  #compiledCode = "";
  #firstWaitAt?: number;
  #stoppedByTimeout = false;

  constructor(
    host: ScriptRunHost,
    prepareCtx: PrepareScriptContext,
    binding: ScriptBindingHandle,
    tag: number,
  ) {
    this.#host = host;
    this.#prepareCtx = prepareCtx;
    this.binding = binding;
    this.tag = tag;
    this.#settled.promise.catch(() => {});
    const { outstanding, turns } = binding.shared;
    this.pauseSource = {
      self: binding,
      outstanding,
      ownTimers: () => binding.timers.size,
      subscribeTurns: (fn) => turns.started.subscribe(fn),
    };
  }

  get hasWaited(): boolean {
    return this.#firstWaitAt !== undefined;
  }

  get preparedCode(): string {
    return this.#prepared?.code ?? "";
  }

  within<T>(fn: () => T): T {
    return this.#asyncRes.runInAsyncScope(fn);
  }

  prepare(code: string, mode: "model" | "mod"): string {
    this.#prepared = prepareScript(this.#prepareCtx, code, mode, this.#host.isGlobalName);
    return this.#prepared.code;
  }

  compile(): void {
    this.#compiledCode = this.#host.compile(
      wrapReplEntry(this.#prepared?.code ?? ""),
      this.#sourceInfo(),
    );
  }

  start(): { spentMs: number } {
    if (this.#prepared !== undefined) this.#prepared.started = true;
    this.#asyncRes = new AsyncResource("repl-script");
    const stepMs = this.#host.stepTimeoutMs();
    const inputPayload = {
      start: {
        budget: this.binding.stepBudget,
        bound: stepMs,
      },
    };
    this.#host.messages.post({
      tag: this.tag,
      send: () =>
        this.binding.cancelled
          ? undefined
          : this.#host.send(this.#compiledCode, {
              timeoutMs: stepMs + REPLY_SLACK_MS,
              tag: this.tag,
              input: JSON.stringify(inputPayload),
              source: this.#sourceInfo(),
            }),
      reported: (res) => {
        if (res === undefined) {
          this.fail(
            engineEndedError(
              `REPL: ${this.#host.messages.lost ?? "the script was stopped before it started"}`,
            ),
          );
        } else if (!res.ok && res.cause === "parse") {
          this.fail(engineEndedError(res.error));
        } else if (!res.ok && res.cause === "thrown") {
          this.fail(new ScriptThrownError(res.error, ""));
        }
      },
    });
    return {
      spentMs:
        this.#firstWaitAt !== undefined && this.ending === undefined
          ? (this.binding.firstCallAt ?? performance.now()) - this.#firstWaitAt
          : 0,
    };
  }

  settled(): Promise<{ v: unknown }> {
    return this.#settled.promise;
  }

  end(reason: "returned" | "cancelled"): void {
    this.binding.end(reason);
    this.#prepared?.end();
  }

  namesNotSet(): string[] {
    return this.#prepared?.namesNotSet() ?? [];
  }

  isUnsetRead(thrown: unknown): boolean {
    return this.#prepared?.isUnsetRead(thrown) ?? false;
  }

  stops(): { clock: number; budget: number; memory: number } {
    const { clockStops, budgetStops, memoryStops } = this.binding;
    return { clock: clockStops, budget: budgetStops, memory: memoryStops };
  }

  firstWait(): void {
    this.#firstWaitAt ??= performance.now();
  }

  returned(value: unknown): void {
    this.#afterTurn(() => {
      if (this.#prepared !== undefined) this.#prepared.returned = true;
      this.#settled.resolve({ v: value });
    });
  }

  threw(text: string, stack: string, wasText: boolean): void {
    this.#afterTurn(() =>
      this.fail(wasText ? text : new ScriptThrownError(text, stack)),
    );
  }

  fire(timerId: number): void {
    this.#host.fire(timerId, this);
  }

  fail(err: unknown): void {
    this.#settled.reject(err);
  }

  stopped(err: Error): () => void {
    this.#stoppedByTimeout = true;
    return this.#scheduleEnding(() => this.fail(err));
  }

  thrownWhere(err: unknown): string {
    return err instanceof ScriptThrownError
      ? formatThrownWhere(err.vmStack, this.preparedCode, SCRIPT_FILENAME)
      : "";
  }

  #afterTurn(fn: () => void): void {
    if (this.#stoppedByTimeout) return;
    this.#host.messages.afterTurn(this.#scheduleEnding(fn));
  }

  #scheduleEnding(fn: () => void): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ending = promise;
    return () => {
      fn();
      Promise.resolve().then(() => {
        if (this.ending === promise) this.ending = undefined;
        resolve();
      });
    };
  }

  #sourceInfo() {
    return {
      name: SCRIPT_FILENAME,
      lineOffset: lineOffsetFor(this.#prepared?.code ?? ""),
    };
  }
}

export function createTimerRegistryForTurns(
  turns: { start(owner: any): void; resume(owner: any): void },
  RegistryClass: typeof TimerRegistry,
): TimerRegistry {
  return new RegistryClass(turns);
}

export { KERNEL_ENTER_CALL };
