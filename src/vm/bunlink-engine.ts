import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import * as vm from "node:vm";
import { PRELUDES } from "../preludes.ts";
import type { OpMode } from "../protocol/ops.ts";
import {
  REJECT_IMPORT_SOURCE,
  createRejectImportHook,
  createSafeContext,
  trackVmPromisePrototype,
  trackVmRangeErrorPrototype,
} from "./hardening.ts";

export const SYSTEM_TAG = 0;
export const LINK_GLOBAL_NAME = "__replLink";
const KERNEL_SOURCE_INFO = { name: "repl-kernel", lineOffset: 0 };
const MAX_COMPILED_CACHE = 32;
const STACK_PAD = Array.from({ length: 4096 });
const MAX_QUEUED_BYTES = 536_870_912;
const MAX_QUEUED_CALLS = 65_536;
const LATE_TIMEOUT_BUFFER_MS = 500;
const EMPTY_LONG: string[] = [];

function noopApplyTarget() {}

function errorReply(msg: string): string {
  return `!${msg}`;
}

function charCountOf(items: unknown[]): number {
  let total = items.length;
  for (const item of items) {
    total += typeof item === "string" ? item.length : 0;
  }
  return total;
}

function isSimpleScalar(val: unknown): val is null | string | number | boolean | undefined {
  const t = typeof val;
  return val === null || t === "string" || t === "number" || t === "boolean" || t === "undefined";
}

function isNativeErrorFallback(err: unknown): boolean {
  try {
    let cur = err;
    if (cur === null || (typeof cur !== "object" && typeof cur !== "function")) return false;
    for (let i = 0; i < 64; i++) {
      const proto = Reflect.getPrototypeOf(cur);
      if (proto === null) return false;
      if (proto === Error.prototype) return true;
      cur = proto;
    }
    return false;
  } catch {
    return false;
  }
}

export interface EngineOpSpec {
  name: string;
  mode: OpMode;
  atOnce?: boolean;
  followsCalls?: boolean;
}

export interface EngineCall {
  name: string;
  args: unknown[];
  long: string[];
  tag: number;
  id?: number;
  reply: (text: string, long?: string[]) => void;
  refuse: (message: string) => void;
}

export interface EngineRunOptions {
  timeoutMs: number;
  tag: number;
  input?: string;
  source?: { name: string; lineOffset: number };
}

export type EngineRunResult =
  | { ok: true; value?: unknown }
  | { ok: false; cause: "parse" | "timeout" | "thrown" | "lost"; error: string; tag?: number };

export interface EngineSession {
  readonly inProcess: boolean;
  check?(code: string, source: { name: string; lineOffset: number }): void;
  run(code: string, options: EngineRunOptions): EngineRunResult | Promise<EngineRunResult>;
  reply(id: number, text: string, timeoutMs: number, long?: string[]): EngineRunResult | Promise<EngineRunResult>;
  forget(ids: number[]): { ok: true } | Promise<{ ok: true }>;
  cancel(): void;
  close(): void;
}

export interface EngineOpenOptions {
  ops: EngineOpSpec[];
  called: (call: EngineCall) => void;
  released: (tag: number) => void;
}

export interface ReplEngine {
  readonly link: string;
  readonly hasClock: boolean;
  readonly mostDepth: number;
  readonly hostFrames: string[];
  script?: (code: string) => string;
  open(options: EngineOpenOptions): EngineSession;
}

interface BunLinkBridge {
  addLong: (index: number, text: string) => void;
  settle: (id: number, reply: string) => void;
  forget: (id: number) => void;
  areBuiltinsFrozen: () => boolean;
  wordsOf: (thrown: unknown) => string;
}

export class BunLinkEngineSession implements EngineSession {
  readonly inProcess = true;
  readonly #host: EngineOpenOptions;
  readonly #opMap: Map<string, EngineOpSpec>;
  readonly #ctx: vm.Context;
  readonly #rejectImport: () => never;
  readonly #bridge: BunLinkBridge;
  readonly #asyncLocal = new AsyncLocalStorage<{ tag: number }>();
  readonly #tagStores = new Map<number, WeakRef<{ tag: number }>>();
  readonly #finalizer = new FinalizationRegistry<number>((tag) => this.#onStoreReclaimed(tag));
  readonly #scriptCache = new Map<string, vm.Script>();
  readonly #enterScript: vm.Script;
  #pendingInput = "";
  #nextCallId = 0;
  #longInbox: string[] = [];
  #deferredCalls: EngineCall[] = [];
  #deferredBytes = 0;
  #syncWaitDeadline = Number.POSITIVE_INFINITY;

  constructor(host: EngineOpenOptions) {
    this.#host = host;
    this.#opMap = new Map(host.ops.map((op) => [op.name, op]));
    const rejectImport = createRejectImportHook();
    this.#ctx = createSafeContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
      importModuleDynamically: rejectImport as any,
      microtaskMode: "afterEvaluate",
    });
    this.#rejectImport = vm.runInContext(REJECT_IMPORT_SOURCE, this.#ctx, {
      importModuleDynamically: rejectImport as any,
    });
    trackVmPromisePrototype(this.#evalInContext("Promise.prototype"));
    trackVmRangeErrorPrototype(this.#evalInContext("RangeError.prototype"));

    const dispatch = (name: string, ...args: unknown[]) => this.#handleHostCall(name, args);
    const factory = this.#evalInContext(
      `(${PRELUDES.bunlink.slice(PRELUDES.bunlink.indexOf("'use strict';") + "'use strict';".length)})`,
    ) as (
      hostFn: (name: string, ...args: unknown[]) => string,
      opsJson: string,
      linkName: string,
    ) => BunLinkBridge;

    this.#bridge = factory(
      Object.setPrototypeOf(dispatch, null),
      JSON.stringify(host.ops),
      LINK_GLOBAL_NAME,
    );
    this.#enterScript = this.#compileScript("0", KERNEL_SOURCE_INFO);
  }

  check(code: string, source: { name: string; lineOffset: number }): void {
    this.#cacheScript(code, this.#compileScript(code, source));
  }

  run(code: string, { timeoutMs, tag, input, source }: EngineRunOptions): EngineRunResult {
    if (source !== undefined && this.#bridge.areBuiltinsFrozen() !== true) {
      return {
        ok: false,
        cause: "lost",
        error: "the built-ins were not frozen before the first script",
      };
    }
    let script = this.#scriptCache.get(code);
    try {
      script ??= this.#compileScript(code, source ?? KERNEL_SOURCE_INFO);
    } catch (err) {
      return { ok: false, cause: "parse", error: String(err) };
    }
    if (source === undefined) {
      this.#cacheScript(code, script);
    } else {
      this.#scriptCache.delete(code);
    }
    this.#pendingInput = input ?? "";
    return this.#executeTurn(script, tag, timeoutMs);
  }

  reply(id: number, text: string, timeoutMs: number, long: string[] = []): EngineRunResult {
    this.#bridge.settle(id, this.#encodeWithLong(text, long));
    const outcome = this.#executeTurn(this.#enterScript, SYSTEM_TAG, timeoutMs);
    return outcome.ok ? { ok: true } : outcome;
  }

  forget(ids: number[]): { ok: true } {
    for (const id of ids) this.#bridge.forget(id);
    return { ok: true };
  }

  cancel(): void {}

  close(): void {
    this.#scriptCache.clear();
  }

  #executeTurn(script: vm.Script, tag: number, timeoutMs: number): EngineRunResult {
    this.#syncWaitDeadline =
      performance.now() + timeoutMs - Math.min(LATE_TIMEOUT_BUFFER_MS, timeoutMs / 2);
    try {
      const value = new AsyncResource("repl-turn").runInAsyncScope(() =>
        this.#asyncLocal.run(this.#storeFor(tag), () =>
          script.runInContext(this.#ctx, { timeout: timeoutMs, displayErrors: false }),
        ),
      );
      return { ok: true, value: isSimpleScalar(value) ? value : null };
    } catch (err) {
      if (!isNativeErrorFallback(err)) {
        return { ok: false, cause: "thrown", error: this.#bridge.wordsOf(err) };
      }
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
      const isTimeout = code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
      if (isTimeout) this.#dropTimedOutAsyncCalls();
      return {
        ok: false,
        cause: isTimeout ? "timeout" : "thrown",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.#pendingInput = "";
      this.#syncWaitDeadline = Number.POSITIVE_INFINITY;
      this.#flushDeferredCalls();
    }
  }

  #handleHostCall(name: string, args: unknown[]): string {
    if (name === "" && args[0] === true) {
      this.#asyncLocal.enterWith(this.#storeFor(SYSTEM_TAG));
      return "";
    }
    if (name === "+") {
      this.#longInbox.push(args[0] as string);
      return "";
    }
    if (name === "") {
      const text = this.#pendingInput;
      this.#pendingInput = "";
      return text;
    }

    const inbox = this.#longInbox.splice(0);
    Reflect.apply(noopApplyTarget, undefined, STACK_PAD);

    const spec = this.#opMap.get(name);
    const longCount = args.pop();
    const long = inbox.slice(inbox.length - (typeof longCount === "number" ? longCount : 0));

    if (spec === undefined || !args.every(isSimpleScalar) || !long.every(isSimpleScalar)) {
      return errorReply("REPL: only text, numbers and flags can be sent to the host.");
    }

    let replyText = spec.mode === "sync" ? errorReply("REPL: the host failed to answer.") : "";
    let replyLong = EMPTY_LONG;

    const call: EngineCall = {
      name,
      args,
      long: long as string[],
      tag: this.#asyncLocal.getStore()?.tag ?? SYSTEM_TAG,
      id: spec.mode === "async" ? ++this.#nextCallId : undefined,
      reply: (text, longArr = EMPTY_LONG) => {
        replyText = text;
        replyLong = longArr;
      },
      refuse: (msg) => {
        replyText = errorReply(msg);
        replyLong = EMPTY_LONG;
      },
    };

    if ((spec.mode === "async" && !spec.atOnce) || spec.followsCalls) {
      return this.#enqueueDeferred(call)
        ? String(call.id)
        : errorReply(
            "REPL: too many calls, or too much data, in one turn. Await some of the calls before making more.",
          );
    }

    while (performance.now() > this.#syncWaitDeadline) {
      // Spin until node:vm interrupts if turn exceeded wall budget
    }
    this.#host.called(call);
    return call.id === undefined ? this.#encodeWithLong(replyText, replyLong) : String(call.id);
  }

  #encodeWithLong(text: string, long: string[]): string {
    long.forEach((item, idx) => this.#bridge.addLong(idx, item));
    return long.length === 0 ? text : `+${text}`;
  }

  #enqueueDeferred(call: EngineCall): boolean {
    if (
      call.id === undefined
        ? this.#deferredCalls.length >= 2 * MAX_QUEUED_CALLS
        : this.#deferredCalls.length >= MAX_QUEUED_CALLS || this.#deferredBytes >= MAX_QUEUED_BYTES
    ) {
      return false;
    }
    this.#deferredCalls.push(call);
    this.#deferredBytes += charCountOf(call.args) + charCountOf(call.long);
    return true;
  }

  #dropTimedOutAsyncCalls(): void {
    const timedOutTags = new Set<number>();
    this.#deferredCalls = this.#deferredCalls.filter(({ id, tag }) => {
      if (id === undefined) return !timedOutTags.has(tag);
      this.#bridge.forget(id);
      timedOutTags.add(tag);
      return false;
    });
  }

  #flushDeferredCalls(): void {
    const batch = this.#deferredCalls;
    this.#deferredCalls = [];
    this.#deferredBytes = 0;
    for (const call of batch) {
      try {
        this.#host.called(call);
      } catch {
        // Turn callbacks swallow host failures cleanly
      }
    }
  }

  #storeFor(tag: number): { tag: number } {
    let store = this.#tagStores.get(tag)?.deref();
    if (store === undefined) {
      store = { tag };
      this.#tagStores.set(tag, new WeakRef(store));
      this.#finalizer.register(store, tag);
    }
    return store;
  }

  #onStoreReclaimed(tag: number): void {
    if (this.#tagStores.get(tag)?.deref() === undefined) {
      this.#tagStores.delete(tag);
      this.#host.released(tag);
    }
  }

  #cacheScript(code: string, script: vm.Script): void {
    this.#scriptCache.set(code, script);
    if (this.#scriptCache.size > MAX_COMPILED_CACHE) {
      const oldest = this.#scriptCache.keys().next().value;
      if (oldest !== undefined) this.#scriptCache.delete(oldest);
    }
  }

  #compileScript(code: string, source: { name: string; lineOffset: number }): vm.Script {
    return new vm.Script(code, {
      filename: source.name,
      lineOffset: source.lineOffset,
      importModuleDynamically: this.#rejectImport as any,
    });
  }

  #evalInContext(code: string): any {
    return vm.runInContext(code, this.#ctx, {
      importModuleDynamically: this.#rejectImport as any,
    });
  }
}

export const bunLinkEngine: ReplEngine = {
  link: `(link => (delete globalThis.${LINK_GLOBAL_NAME}, link))(globalThis.${LINK_GLOBAL_NAME})`,
  hasClock: true,
  mostDepth: 2000,
  hostFrames: ["\n    at runInContext (", "\nrunInContext@"],
  open: (options) => new BunLinkEngineSession(options),
};
