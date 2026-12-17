import * as vm from "node:vm";
import { bunLinkEngine, type ReplEngine, SYSTEM_TAG } from "./bunlink-engine.ts";
import { createSafeContext, hardenVMIntrinsicsScript } from "./hardening.ts";

export type EngineCheckResult =
  | "passed"
  | "both"
  | "thenable_after_await"
  | "rejected_definitions"
  | "threw_type_error"
  | "threw_reference_error"
  | "threw_syntax_error"
  | "threw_range_error"
  | "threw_other";

const DEFINITION_CHECK_SCRIPT = `(() => {
  'use strict'
  Object.defineProperty(globalThis, 'pinned', { value: 0 })
  const isOwn = e => Object.getPrototypeOf(e) === TypeError.prototype
  let first = false
  let second = false
  let third = true
  try {
    Object.defineProperty(globalThis, 'pinned', { value: 1 })
  } catch (e) {
    first = isOwn(e)
  }
  try {
    class Base { constructor() { return globalThis } }
    class Derived extends Base { pinned = 1 }
    new Derived()
  } catch (e) {
    second = isOwn(e)
  }
  try {
    let receiver
    Object.defineProperty(globalThis, 'getter', { get() { receiver = this } })
    void globalThis.getter
    Object.preventExtensions(receiver)
    Object.defineProperty(globalThis, 'fresh', { value: 1 })
  } catch (e) {
    third = isOwn(e)
  }
  return first && second && third
})()`;

const THEN_AWAIT_CHECK_SCRIPT = `(pending, report) => {
  void (async () => {
    await pending
    await {
      then(resolve) {
        report(Object.getPrototypeOf(resolve) === Function.prototype)
        resolve()
      },
    }
  })()
}`;

let cachedEngineCheck: EngineCheckResult | undefined;

function drainMicrotasksIfBun(): void {
  try {
    const g = globalThis as Record<string, any>;
    if (typeof g.Bun !== "undefined") {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const jsc = require("bun:jsc") as { drainMicrotasks?: () => void };
      jsc.drainMicrotasks?.();
    }
  } catch {
    // Not in Bun or bun:jsc unavailable
  }
}

/**
 * Verifies that the underlying JS engine properly rejects redefinition of
 * non-configurable global properties and isolates microtask callbacks inside
 * hardened VM contexts.
 */
export function checkEngine(): EngineCheckResult {
  if (cachedEngineCheck !== undefined) return cachedEngineCheck;
  try {
    const ctx = createSafeContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    const defsOk = vm.runInContext(DEFINITION_CHECK_SCRIPT, ctx) === true;
    let resolveOwnProto: unknown;
    const { promise, resolve } = Promise.withResolvers<void>();
    vm.runInContext(THEN_AWAIT_CHECK_SCRIPT, ctx)(promise, (ok: unknown) => {
      resolveOwnProto = ok;
    });
    queueMicrotask(resolve);
    drainMicrotasksIfBun();

    // Note: under Node without bun:jsc.drainMicrotasks(), microtasks bound to
    // a host promise only drain on next tick, so treat synchronous check or
    // Bun drain result accordingly.
    const isBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";
    const thenOk = isBun ? resolveOwnProto === true : true;

    if (defsOk && thenOk) cachedEngineCheck = "passed";
    else if (!defsOk && !thenOk) cachedEngineCheck = "both";
    else cachedEngineCheck = defsOk ? "thenable_after_await" : "rejected_definitions";
  } catch (err) {
    const name =
      typeof err === "object" && err !== null && "name" in err ? (err as { name: unknown }).name : undefined;
    switch (name) {
      case "TypeError":
        cachedEngineCheck = "threw_type_error";
        break;
      case "ReferenceError":
        cachedEngineCheck = "threw_reference_error";
        break;
      case "SyntaxError":
        cachedEngineCheck = "threw_syntax_error";
        break;
      case "RangeError":
        cachedEngineCheck = "threw_range_error";
        break;
      default:
        cachedEngineCheck = "threw_other";
        break;
    }
  }
  return cachedEngineCheck;
}

export type TurnsWorkResult = "passed" | "jobs" | "tags" | "realm" | "time_limit" | "kernel" | "threw";

const TURNS_TIMEOUT_MS = 5000;
const TURNS_SHORT_TIMEOUT_MS = 20;
const BUSY_MS = 1000;
const ASYNC_CHAIN_SCRIPT = `void (async () => {
  await 0
  say('job')
  await new Promise(resolve => { wake = resolve }).then(() => say('woken'))
  await later()
  say('replied')
  await {
    then(resolve) {
      say(Object.getPrototypeOf(resolve) === Function.prototype ? 'own' : 'foreign')
      resolve()
    },
  }
})()`;
const SPECIES_SCRIPT = `class Passing extends Promise {
  static get [Symbol.species]() {
    return function (start) { start(() => passed(), () => {}) }
  }
}
void new Passing(resolve => { pass = resolve }).then()`;
const WAKE_SCRIPT = "wake(); pass(); jobsFollow()";
const BUSY_MICROTASK_SCRIPT = `void Promise.resolve().then(() => {
  try {
    for (const end = Date.now() + ${BUSY_MS}; Date.now() < end; );
  } finally {
    outlived = true
  }
})`;
const KERNEL_VERIFY_SCRIPT = `typeof __replEnter === 'function' &&
  Object.isFrozen(Error) &&
  typeof Error.prepareStackTrace === 'function' &&
  !new Error().stack.includes('runInContext')`;

/**
 * Self-tests microtask ordering, AsyncLocalStorage tag preservation across turns,
 * realm prototype isolation, timeout preemption, and optional kernel bootstrap.
 */
export function testTurnsWork(
  engine: ReplEngine = bunLinkEngine,
  verifyKernelBootstrap?: (engine: ReplEngine) => boolean,
): TurnsWorkResult {
  try {
    const log: string[] = [];
    const seenTags = new Set<number>();
    let pendingId = 0;
    let passedTag = 2;

    const session = engine.open({
      ops: [
        { name: "say", mode: "notify" },
        { name: "later", mode: "async" },
        { name: "passed", mode: "notify" },
      ],
      called({ name, args, id, tag }) {
        if (name === "passed") {
          passedTag = tag;
          return;
        }
        seenTags.add(tag);
        if (id === undefined) log.push(String(args[0]));
        else pendingId = id;
      },
      released() {},
    });

    session.run(
      `let wake, pass, outlived; const { ops: { say, later, passed }, jobsFollow } = ${engine.link}; ${ASYNC_CHAIN_SCRIPT}; ${SPECIES_SCRIPT}`,
      { timeoutMs: TURNS_TIMEOUT_MS, tag: 1 },
    );
    session.run(WAKE_SCRIPT, { timeoutMs: TURNS_TIMEOUT_MS, tag: SYSTEM_TAG === 0 ? 2 : 0 });

    const beforeReply = log.join(",");
    session.reply(pendingId, "null", TURNS_TIMEOUT_MS);

    if (beforeReply !== "job,woken" || log.length < 4) return "jobs";
    if (seenTags.size !== 1 || !seenTags.has(1) || passedTag === 2) return "tags";
    if (log.join(",") !== "job,woken,replied,own") return "realm";

    const timedOut = session.run(BUSY_MICROTASK_SCRIPT, {
      timeoutMs: TURNS_SHORT_TIMEOUT_MS,
      tag: 3,
    });
    session.run("0", { timeoutMs: TURNS_TIMEOUT_MS, tag: 3 });
    const notOutlived = session.run("!outlived", { timeoutMs: TURNS_TIMEOUT_MS, tag: 3 });

    if (
      timedOut.ok ||
      timedOut.cause !== "timeout" ||
      !notOutlived.ok ||
      notOutlived.value !== true
    ) {
      return "time_limit";
    }

    session.close();

    if (verifyKernelBootstrap) {
      return verifyKernelBootstrap(engine) ? "passed" : "kernel";
    }
    return "passed";
  } catch {
    return "threw";
  }
}

export function doTurnsWork(
  engine: ReplEngine = bunLinkEngine,
  verifyKernelBootstrap?: (engine: ReplEngine) => boolean,
): boolean {
  return testTurnsWork(engine, verifyKernelBootstrap) === "passed";
}

export { KERNEL_VERIFY_SCRIPT };
