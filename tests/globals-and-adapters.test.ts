import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  createLocalFileAdapter,
  createLocalShellAdapter,
  createRepl,
  createReplSession,
  type FileReadRequest,
  type ScriptExecution,
} from "../src/index.ts";

describe("built-in globals and local shell/fs adapters", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "codemode-repl-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("$ quotes interpolated values safely, supports .nothrow/.cwd/.env/.text/.lines/.json, grep exit-1, and rejects untrusted raw", async () => {
    const session = createReplSession({ cwd: tmpDir });
    try {
      const quoted = await session.eval(`
        const tricky = "hello world 'single' $(uname) \`tick\`";
        await $\`printf '%s' \${tricky}\`.text();
      `);
      expect(quoted.error).toBeUndefined();
      expect(quoted.result).toBe("hello world 'single' $(uname) `tick`");

      const arrArgs = await session.eval(`
        const items = ["one two", "three"];
        await $\`printf '%s|' \${items}\`.text();
      `);
      expect(arrArgs.result).toBe("one two|three|");

      const envAndCwd = await session.eval(`
        async function fsCheck() {
          await write("sub/hi.txt", "a\\nb\\nc");
          const out = await $\`pwd && echo $GREETING\`.cwd("sub").env({ GREETING: "hi there" }).lines();
          return out;
        }
        await fsCheck();
      `);
      expect(envAndCwd.error).toBeUndefined();
      expect(envAndCwd.result).toEqual([path.join(tmpDir, "sub"), "hi there", ""]);

      const nonZero = await session.eval(`
        const res = await $\`exit 7\`.nothrow();
        res.exitCode;
      `);
      expect(nonZero.result).toBe(7);

      const grepMiss = await session.eval(`
        const g = await $\`grep -q NO_SUCH_TOKEN sub/hi.txt\`;
        [g.exitCode, g.note];
      `);
      expect(grepMiss.error).toBeUndefined();
      expect(grepMiss.result).toEqual([1, "no matches found"]);

      const rawTrusted = await session.eval(`
        await $\`echo \${{ raw: "one   two" }}\`.text();
      `);
      expect(rawTrusted.result).toBe("one two\n");

      const rawUntrusted = await session.eval(`
        const parsed = JSON.parse('{"raw": "x; echo pwned"}');
        await $\`echo \${parsed}\`;
      `);
      expect(rawUntrusted.error).toContain("not a one-key {raw: ...} literal written in a script");
    } finally {
      session.close();
    }
  });

  test("$ spills large stdout to file and supports preview() and .text()", async () => {
    const session = createReplSession({
      cwd: tmpDir,
      shell: createLocalShellAdapter({ inlineCapBytes: 128, spillDir: path.join(tmpDir, "spills") }),
    });
    try {
      const res = await session.eval(`
        const out = await $\`python3 -c 'print("line\\n" * 100)'\`;
        const p = preview(out, 40);
        const full = await $\`python3 -c 'print("line\\n" * 100)'\`.text();
        ({ truncated: out.truncated, hasFile: Boolean(out.file), preview: p, fullLen: full.length });
      `);
      expect(res.error).toBeUndefined();
      const val = res.result as any;
      expect(val.truncated).toBe(true);
      expect(val.hasFile).toBe(true);
      expect(val.preview).toContain("Output too large");
      expect(val.fullLen).toBe(501);
    } finally {
      session.close();
    }
  });

  test("file(), write(), and edit() single, all, soft, atomic batch, and miss hint", async () => {
    const session = createReplSession({ cwd: tmpDir });
    try {
      const basic = await session.eval(`
        const bytes = await write("a/b.txt", '{"k": 1, "arr": ["x", "y"]}\\nline2\\nline3');
        const f = file("a/b.txt");
        const exists = await f.exists();
        const missing = await file("no-such-file.txt").exists();
        const slice = await f.slice(2, 2);
        const lines = await f.lines();
        ({ bytes, exists, missing, slice, linesLen: lines.length });
      `);
      expect(basic.error).toBeUndefined();
      expect(basic.result).toEqual({
        bytes: 39,
        exists: true,
        missing: false,
        slice: "line2\nline3",
        linesLen: 3,
      });

      const editRes = await session.eval(`
        await write("code.txt", "foo 1\\nfoo 2\\nbar 3");
        const r1 = await edit("code.txt", "foo", "baz", { all: true });
        const r2 = await edit("code.txt", "missing", "x", { soft: true });
        const atomicErr = await edit("code.txt", [["bar 3", "qux 3"], ["not_here", "nope"]], { soft: true });
        const textAfter = await file("code.txt").text();
        ({ r1, r2, atomicErr, textAfter });
      `);
      expect(editRes.error).toBeUndefined();
      const ev = editRes.result as any;
      expect(ev.r1).toEqual({ ok: true, replacements: 2 });
      expect(ev.r2.ok).toBe(false);
      expect(ev.atomicErr.ok).toBe(false);
      expect(ev.textAfter).toBe("baz 1\nbaz 2\nbar 3");

      const missHint = await session.eval(`
        await write("hint.txt", "alpha\\nbeta_value\\ngamma\\n");
        await edit("hint.txt", "beta_valeu", "fixed");
      `);
      expect(missHint.error).toContain("String to replace not found");
      expect(missHint.stderr).toContain("the closest text differs at line 2");
    } finally {
      session.close();
    }
  });

  test("self.log vs console.tail ring, timers, sleep, and top-level object promise auto-await", async () => {
    const session = createReplSession({ cwd: tmpDir });
    try {
      const res = await session.eval(`
        self.log("delivered");
        console.log("ring-1");
        console.log("ring-2");
        let timerRan = false;
        setTimeout(() => { timerRan = true; }, 10);
        await sleep(30);
        ({
          ring: console.tail(2),
          timerRan,
          a: Promise.resolve(10),
          b: Promise.resolve(20),
        });
      `);
      expect(res.error).toBeUndefined();
      expect(res.stdout).toBe("delivered");
      expect(res.result).toEqual({
        ring: "ring-1\nring-2",
        timerRan: true,
        a: 10,
        b: 20,
      });

      const unawaitedTrap = await session.eval(`"" + Promise.resolve(1)`);
      expect(unawaitedTrap.error).toContain("unawaited Promise coerced to string");
    } finally {
      session.close();
    }
  });

  test("shell place checks refuse unsafe contexts and record noteRefusedValue", async () => {
    const repl = createRepl({ adapters: { shell: createLocalShellAdapter() } });
    try {
      const run = repl.enter();
      run.prepare(
        `
        const x = "a$(uname)";
        const results = {};
        for (const [name, fn] of Object.entries({
          inOwnQuotes: () => $\`sh -c "echo \${x}"\`,
          inProgram: () => $\`python3 - <<EOF
print("\${x}")
EOF\`,
          afterDollar: () => $\`echo $\${x}\`,
          uncalledMod: () => { const p = $\`echo ok\`; void p.cwd; return p; },
        })) {
          try {
            await fn();
            results[name] = "allowed";
          } catch (e) {
            results[name] = e.message;
          }
        }
        results;
        `,
        "model",
      );
      run.compile();
      run.start();
      const out = (await run.settled()) as { v: Record<string, string> };
      run.end("returned");

      expect(out.v.inOwnQuotes).toContain("inside quote marks of your own");
      expect(out.v.inProgram).toContain("here-document goes to a program");
      expect(out.v.afterDollar).toContain("right after a $ of your own");
      expect(out.v.uncalledMod).toContain("a modifier such as .cwd() or .env() was read but not called");
      expect((run.binding as ScriptExecution).notedRefusedValues.map((r) => r.kind)).toEqual([
        "own_quotes",
        "place",
        "place",
        "other",
      ]);
    } finally {
      repl.close();
    }
  });

  test("file.prelude.js batch edit sets isHelpersRead, rejects non-batch second arg, and local-fs expands tilde", async () => {
    const seenReads: FileReadRequest[] = [];
    const baseFs = createLocalFileAdapter();
    const spyFs = {
      ...baseFs,
      async readFile(req: FileReadRequest) {
        seenReads.push(req);
        return baseFs.readFile(req);
      },
    };
    const session = createReplSession({ cwd: tmpDir, fs: spyFs });
    try {
      const res = await session.eval(`
        await write("batch.txt", "hello world");
        const batchRes = await edit("batch.txt", [["hello", "hi"]]);
        let nonBatchErr = "";
        try {
          await edit("batch.txt", [1], "x");
        } catch (e) {
          nonBatchErr = e.message;
        }
        ({ batchRes, nonBatchErr, text: await file("batch.txt").text() });
      `);
      expect(res.error).toBeUndefined();
      const val = res.result as any;
      expect(val.batchRes).toEqual({ ok: true, replacements: 1 });
      expect(val.nonBatchErr).toContain("edit:");
      expect(val.text).toBe("hi world");
      expect(seenReads.some((r) => r.isHelpersRead === true)).toBe(true);
    } finally {
      session.close();
    }

    const probe = await baseFs.readFile({
      path: "~/.codemode-repl-nonexistent-probe-test",
      cwd: tmpDir,
      signal: new AbortController().signal,
    });
    expect("error" in probe).toBe(true);
    if ("error" in probe) {
      expect(probe.error).toContain(path.join(os.homedir(), ".codemode-repl-nonexistent-probe-test"));
    }
  });

  test("custom shell adapter withheld flag sets out.withheld and marks out.whole false", async () => {
    const session = createReplSession({
      cwd: tmpDir,
      shell: {
        kind: "bash",
        exec: async () => ({
          stdout: "redacted",
          stderr: "",
          code: 0,
          withheld: true,
        }),
      },
    });
    try {
      const res = await session.eval(`
        const out = await $\`echo secret\`;
        ({ withheld: out.withheld, whole: out.whole, stdout: out.stdout });
      `);
      expect(res.error).toBeUndefined();
      expect(res.result).toEqual({
        withheld: true,
        whole: false,
        stdout: "redacted",
      });
    } finally {
      session.close();
    }
  });
});
