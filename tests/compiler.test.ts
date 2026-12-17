import { describe, expect, test } from "bun:test";
import { createRepl, createReplSession } from "../src/index.ts";

describe("compiler, persistence, budgets, and stack mapping", () => {
  test("persists const, let, function, class across calls and supports top-level await & return", async () => {
    const session = createReplSession();
    try {
      const r1 = await session.eval(`
        const base = 10;
        let counter = 1;
        function add(n) { return base + n; }
        class Box { constructor(v) { this.v = v; } }
        await Promise.resolve(add(counter));
      `);
      expect(r1.error).toBeUndefined();
      expect(r1.result).toBe(11);

      const r2 = await session.eval(`
        counter += 5;
        const b = new Box(add(counter));
        return b.v * 2;
      `);
      expect(r2.error).toBeUndefined();
      expect(r2.result).toBe(32);
      expect(session.scriptGlobalNames()).toEqual(
        expect.arrayContaining(["base", "counter", "add", "Box", "b"]),
      );
    } finally {
      session.close();
    }
  });

  test("handles leading object literal expressions", async () => {
    const session = createReplSession();
    try {
      const res = await session.eval(`{ a: 1, b: 2 }`);
      expect(res.error).toBeUndefined();
      expect(res.result).toEqual({ a: 1, b: 2 });
    } finally {
      session.close();
    }
  });

  test("rejects overwriting globals/tools and keeps shadowed log/preview/sleep local", async () => {
    const session = createReplSession({
      tools: [
        {
          name: "MyTool",
          description: "Test tool",
          execute: async () => "ok",
        },
      ],
    });
    try {
      const overwriteArray = await session.eval(`const Array = 123;`);
      expect(overwriteArray.error).toContain("would overwrite `Array`");

      const overwriteTool = await session.eval(`MyTool = 42;`);
      expect(overwriteTool.error).toContain("would overwrite `MyTool`");

      const shadowLog = await session.eval(`
        const log = (x) => "local:" + x;
        log("hi");
      `);
      expect(shadowLog.error).toBeUndefined();
      expect(shadowLog.result).toBe("local:hi");
      expect(shadowLog.stderr).toContain("stayed in this script");

      const afterShadow = await session.eval(`self.log("still-works"); typeof log`);
      expect(afterShadow.stdout).toBe("still-works");
      expect(afterShadow.result).toBe("function");
    } finally {
      session.close();
    }
  });

  test("tracks unset variables when an earlier script fails before assigning them", async () => {
    const session = createReplSession();
    try {
      const fail = await session.eval(`
        const before = 1;
        throw new Error("stop early");
        const unsetAfterThrow = 2;
      `);
      expect(fail.error).toContain("stop early");
      expect(fail.error).toContain("Not set by this script: unsetAfterThrow");

      const readUnset = await session.eval(`
        self.log("should not run");
        unsetAfterThrow + 1;
      `);
      expect(readUnset.error).toContain("ReferenceError: unsetAfterThrow has no value");
      expect(readUnset.stdout).toBe("");
    } finally {
      session.close();
    }
  });

  test("stops infinite loops by step budget while keeping prior globals intact", async () => {
    const repl = createRepl({ stepBudget: 50_000 });
    try {
      const run1 = repl.enter();
      run1.prepare("const ok = 7;", "model");
      run1.compile();
      run1.start();
      await run1.settled();
      run1.end("returned");

      const run2 = repl.enter();
      run2.prepare("while (true) {}", "model");
      run2.compile();
      run2.start();
      await expect(run2.settled()).rejects.toThrow(/steps, its budget/);
      run2.end("cancelled");

      const run3 = repl.enter();
      run3.prepare("ok * 6", "model");
      run3.compile();
      run3.start();
      expect(await run3.settled()).toEqual({ v: 42 });
      run3.end("returned");
    } finally {
      repl.close();
    }
  });

  test("stops synchronous CPU busy loop by wall clock", async () => {
    const repl = createRepl({ stepTimeoutMs: 120 });
    try {
      const run = repl.enter();
      run.prepare("const end = Date.now() + 2000; while (Date.now() < end) {}", "model");
      run.compile();
      run.start();
      await expect(run.settled()).rejects.toThrow(/wall clock/);
      run.end("cancelled");
    } finally {
      repl.close();
    }
  });

  test("includes Thrown at stack frame without __replStep artifacts", async () => {
    const session = createReplSession();
    try {
      const res = await session.eval(`
        function innerFail() {
          throw new Error("kaboom");
        }
        innerFail();
      `);
      expect(res.error).toContain("Error: kaboom");
      expect(res.error).toContain("Thrown at");
      expect(res.error).toContain("innerFail");
      expect(res.error).not.toContain("__replStep");
    } finally {
      session.close();
    }
  });

  test("sourceMark reconstructs clean fn.toString(), enforces reserved __replItem/__replStep text and 1000-param cap, and truncates huge TypedArray logs", async () => {
    const session = createReplSession();
    try {
      const fnStrings = await session.eval(`
        function addOne(x) {
          const star = "a * b /* star */";
          for (let i = 0; i < 1; i++) {
            const inner = y => y * 2;
            return inner(x) + 1 + star.length * 0;
          }
        }
        const exprArrow = x => x + 10;
        const nestedArrows = a => b => a + b;
        ({
          addOneStr: addOne.toString(),
          exprStr: exprArrow.toString(),
          nestedStr: nestedArrows.toString(),
          nestedVal: nestedArrows(3)(4),
        });
      `);
      expect(fnStrings.error).toBeUndefined();
      const fsVal = fnStrings.result as any;
      expect(fsVal.addOneStr).not.toContain("__replStep");
      expect(fsVal.addOneStr).toContain("a * b /* star */");
      expect(fsVal.addOneStr).toContain("y * 2");
      expect(fsVal.addOneStr).toContain("const inner = (y) => y * 2");
      expect(fsVal.exprStr).not.toContain("__replStep");
      expect(fsVal.exprStr).toContain("=> x + 10");
      expect(fsVal.nestedStr).not.toContain("__replStep");
      expect(fsVal.nestedVal).toBe(7);

      const itemIdent = await session.eval(`const __replItem = 1;`);
      expect(itemIdent.error).toContain("__replItem is reserved, also in text");

      const itemText = await session.eval(`const s = "__replItem"; s`);
      expect(itemText.error).toContain("__replItem is reserved, also in text");

      const stepText = await session.eval(`const s = ";__replStep();"; s`);
      expect(stepText.error).toContain("text in this script matches code that REPL reserves");

      const params = Array.from({ length: 1001 }, (_, i) => `p${i}`).join(",");
      const tooManyParams = await session.eval(`function f(${params}) {}`);
      expect(tooManyParams.error).toContain("1,000 parameters at most");

      const typedLog = await session.eval(`
        self.log(new Uint8Array(250_000));
        "logged";
      `);
      expect(typedLog.error).toBeUndefined();
      expect(typedLog.stdout).toContain("truncatedFrom");
      expect(typedLog.stdout).toContain("250000");
    } finally {
      session.close();
    }
  });
});
