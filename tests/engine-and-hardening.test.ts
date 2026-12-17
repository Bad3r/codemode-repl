import { describe, expect, test } from "bun:test";
import {
  bunLinkEngine,
  checkEngine,
  createRepl,
  createReplSession,
  doTurnsWork,
  KERNEL_VERIFY_SCRIPT,
} from "../src/index.ts";

describe("engine checks and VM hardening", () => {
  test("checkEngine passes on runtime", () => {
    expect(checkEngine()).toBe("passed");
  });

  test("doTurnsWork passes including microtasks, tags, timeout preemption, and kernel check", () => {
    const ok = doTurnsWork(bunLinkEngine, (engine) => {
      const repl = createRepl({ engine });
      let passed = false;
      repl.messages.post({
        tag: 0,
        send: (session) => session.run(KERNEL_VERIFY_SCRIPT, { timeoutMs: 5000, tag: 0 }),
        reported: (res) => {
          passed = res?.ok === true && res.value === true;
        },
      });
      repl.close();
      return passed;
    });
    expect(ok).toBe(true);
  });

  test("intrinsics are frozen and override-mistake works on Error subclasses", async () => {
    const session = createReplSession();
    try {
      const polluted = await session.eval(`
        'use strict';
        let threw = false;
        try { Object.prototype.polluted = 1; } catch (e) { threw = true; }
        threw;
      `);
      expect(polluted.error).toBeUndefined();
      expect(polluted.result).toBe(true);

      const overrideErr = await session.eval(`
        class MyCustomError extends Error {
          constructor(m) {
            super(m);
            this.name = 'MyCustomError';
          }
        }
        const err = new MyCustomError('boom');
        [err.name, err.message];
      `);
      expect(overrideErr.error).toBeUndefined();
      expect(overrideErr.result).toEqual(["MyCustomError", "boom"]);
    } finally {
      session.close();
    }
  });

  test("eval, Function, import(), import, require, process, WebAssembly, ShadowRealm are blocked", async () => {
    const session = createReplSession();
    try {
      const evalRes = await session.eval(`eval("1 + 1")`);
      expect(evalRes.error).toContain("EvalError");

      const fnRes = await session.eval(`new Function("return 1")()`);
      expect(fnRes.error).toContain("EvalError");

      const dynImport = await session.eval(`import("node:fs")`);
      expect(dynImport.error).toMatch(/import\(\) is not available|Module loading/);

      const statImport = await session.eval(`import fs from "node:fs";`);
      expect(statImport.error).toContain("Module loading (import) is not available");

      const req = await session.eval(`const fs = require("node:fs");`);
      expect(req.error).toContain("Module loading (require) is not available");

      const globalsCheck = await session.eval(`
        [
          typeof process,
          typeof WebAssembly,
          typeof ShadowRealm,
          typeof FinalizationRegistry,
          typeof WeakRef,
          Object.getOwnPropertyDescriptor(globalThis, 'then')?.writable,
          globalThis.then,
        ]
      `);
      expect(globalsCheck.error).toBeUndefined();
      expect(globalsCheck.result).toEqual([
        "undefined",
        "undefined",
        "undefined",
        "undefined",
        "undefined",
        false,
        undefined,
      ]);
    } finally {
      session.close();
    }
  });

  test("unhandled rejections from VM scripts are swallowed safely", async () => {
    const proc = Bun.spawn(
      [
        "bun",
        "-e",
        `
        import { createRepl } from "./src/index.ts";
        const notes = [];
        const repl = createRepl({ onSwallowedRejection: (m) => notes.push(m) });
        const run = repl.enter();
        run.prepare('Promise.reject(new Error("unread background failure")); "survived"', "model");
        run.compile();
        run.start();
        const res = await run.settled();
        run.end("returned");
        await new Promise((r) => setTimeout(r, 30));
        repl.close();
        console.log(JSON.stringify({ res, notes }));
        `,
      ],
      { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.res).toEqual({ v: "survived" });
    expect(parsed.notes.length).toBeGreaterThanOrEqual(1);
    expect(parsed.notes[0]).toContain("REPL: swallowed an unhandled rejection");
  });

  test("hardening deletes Function.prototype caller/arguments, guards primitive receivers, and freezes held globals", async () => {
    const session = createReplSession();
    try {
      const res = await session.eval(`
        'use strict';
        const hasCaller = 'caller' in Function.prototype;
        const hasArgs = 'arguments' in Function.prototype;
        let primSetterThrew = false;
        try {
          Object.getOwnPropertyDescriptor(Object.prototype, "hasOwnProperty").set.call("prim", 1);
        } catch {
          primSetterThrew = true;
        }
        const intlFrozen = typeof Intl === 'undefined' ? true : Object.isFrozen(Intl) && Object.isFrozen(Intl.DateTimeFormat.prototype);
        const regExpTestStrict = (() => {
          try {
            RegExp.prototype.test.call(/a/, "a");
            return true;
          } catch {
            return false;
          }
        })();
        ({ hasCaller, hasArgs, primSetterThrew, strOk: ("hi").toString(), intlFrozen, regExpTestStrict });
      `);
      expect(res.error).toBeUndefined();
      expect(res.result).toEqual({
        hasCaller: false,
        hasArgs: false,
        primSetterThrew: false,
        strOk: "hi",
        intlFrozen: true,
        regExpTestStrict: true,
      });
    } finally {
      session.close();
    }
  });
});
