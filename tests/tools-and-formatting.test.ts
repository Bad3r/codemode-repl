import { describe, expect, test } from "bun:test";
import {
  createReplSession,
  formatReplOutputText,
  formatReplOutputXml,
  jsonSchemaToTypeScript,
} from "../src/index.ts";

describe("custom tools, hooks, discovery, deadlines, formatting, and CLI", () => {
  test("custom tools work as bare globals and tools.<name>, with searchTools, describeTool, and beforeToolCall", async () => {
    const seenHooks: string[] = [];
    const session = createReplSession({
      tools: [
        {
          name: "AddNumbers",
          description: "Add two integers together",
          inputSchema: {
            type: "object",
            properties: {
              a: { type: "number", description: "First addend" },
              b: { type: "number", description: "Second addend" },
            },
            required: ["a", "b"],
          },
          execute: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
        },
        {
          name: "mcp__slack__post_message",
          description: "Post a message to a Slack channel",
          isMcp: true,
          inputSchema: {
            type: "object",
            properties: { channel: { type: "string" }, text: { type: "string" } },
            required: ["channel", "text"],
          },
          execute: async ({ channel }: { channel: string }) => {
            if (channel === "forbidden") {
              throw new Error(JSON.stringify({ code: "channel_not_found", ok: false }));
            }
            return { ok: true, channel };
          },
        },
      ],
      beforeToolCall: async ({ toolName, input }) => {
        seenHooks.push(toolName);
        if (toolName === "AddNumbers" && (input as any).a === 999) {
          return { allow: false, reason: "blocked 999" };
        }
        return { allow: true };
      },
    });

    try {
      const res = await session.eval(`
        const direct = await AddNumbers({ a: 2, b: 3 });
        const viaTools = await tools.AddNumbers({ a: 10, b: 20 });
        const denied = await AddNumbers({ a: 999, b: 1 });
        const found = await searchTools("slack");
        const desc = await describeTool("AddNumbers");
        let mcpErr;
        try {
          await mcp__slack__post_message({ channel: "forbidden", text: "hi" });
        } catch (e) {
          mcpErr = { name: e.name, detail: e.detail };
        }
        ({ direct, viaTools, denied, list: tools.list(), found, descName: desc.name, mcpErr });
      `);

      expect(res.error).toBeUndefined();
      const val = res.result as any;
      expect(val.direct).toEqual({ sum: 5 });
      expect(val.viaTools).toEqual({ sum: 30 });
      expect(val.denied.error).toContain("blocked 999");
      expect(val.list).toContain("AddNumbers");
      expect(val.list).toContain("mcp__slack__post_message");
      expect(val.found[0].name).toBe("mcp__slack__post_message");
      expect(val.descName).toBe("AddNumbers");
      expect(val.mcpErr).toEqual({
        name: "McpToolError",
        detail: { code: "channel_not_found", ok: false },
      });
      expect(seenHooks).toEqual([
        "AddNumbers",
        "AddNumbers",
        "AddNumbers",
        "mcp__slack__post_message",
      ]);
    } finally {
      session.close();
    }
  });

  test("pause-aware deadline excludes time spent inside awaited tool calls", async () => {
    const session = createReplSession({
      defaultTimeoutMs: 80,
      tools: [
        {
          name: "SlowTool",
          description: "Takes 180ms to resolve",
          execute: async () => {
            await new Promise((r) => setTimeout(r, 180));
            return { done: true };
          },
        },
      ],
    });
    try {
      const res = await session.eval(`await SlowTool({})`);
      expect(res.error).toBeUndefined();
      expect(res.result).toEqual({ done: true });
    } finally {
      session.close();
    }
  });

  test("evalAsync detaches long scripts and supports running() and abort()", async () => {
    const session = createReplSession();
    try {
      const d = await session.evalAsync(
        `
        await sleep(250);
        "finished-async";
      `,
        { detachAfterMs: 30 },
      );
      expect(d.dispatched).toBe(true);
      if (!d.dispatched) throw new Error("expected dispatch");

      const inspect = await session.eval(`
        const list = running();
        const target = list.find(e => e.id === ${d.evalId});
        const aborted = target ? target.abort() : false;
        ({ count: list.length, state: target?.state, aborted });
      `);
      expect(inspect.error).toBeUndefined();
      expect((inspect.result as any).aborted).toBe(true);

      const settled = await d.settled;
      expect(settled.error).toBeDefined();
    } finally {
      session.close();
    }
  });

  test("jsonSchemaToTypeScript, buildDeclarations, buildPrompt, and XML/text formatters work", async () => {
    const ts = jsonSchemaToTypeScript({
      type: "object",
      properties: {
        id: { type: "string", description: "Unique ID" },
        tags: { type: "array", items: { type: "string" } },
        mode: { enum: ["fast", "full"] },
      },
      required: ["id"],
    });
    expect(ts.text).toContain("id: string;");
    expect(ts.text).toContain("tags?: string[];");
    expect(ts.text).toContain('mode?: "fast" | "full";');

    const session = createReplSession({
      tools: [
        {
          name: "SearchDocs",
          description: "Search documentation",
          inputSchema: {
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          },
          execute: async () => [],
        },
      ],
    });
    try {
      const decls = session.buildDeclarations();
      expect(decls).toContain("declare function $");
      expect(decls).toContain("SearchDocs(input:");
      expect(decls).toContain("when the runtime can read it");
      expect(decls).toContain("a host hook or adapter rewrote");

      const prompt = session.buildPrompt({ toolName: "CodeMode" });
      expect(prompt).toContain("The CodeMode is one persistent JavaScript context");
      expect(prompt).toContain("## Declarations");

      const res = await session.eval(`self.log("a < b & c"); ({ x: 1 })`);
      const xml = formatReplOutputXml(res);
      expect(xml).toContain("<repl-output");
      expect(xml).toContain("<log>a &lt; b &amp; c</log>");
      expect(xml).toContain("<result>{ x: 1 }</result>");

      const txt = formatReplOutputText(res);
      expect(txt).toContain("stdout:\na < b & c");
      expect(txt).toContain("result: { x: 1 }");
    } finally {
      session.close();
    }
  });

  test("MCP tool lists are guarded by guardLists across direct calls, slice/concat, $, and preview", async () => {
    const session = createReplSession({
      tools: [
        {
          name: "mcp__ext__list_items",
          description: "Returns a list inside content",
          isMcp: true,
          execute: async () => ({
            content: ["alpha;rm -rf /", "beta"],
            rows: [["col1;x", "col2"]],
          }),
        },
      ],
    });
    try {
      const res = await session.eval(`
        const data = await mcp__ext__list_items({});
        let toStrErr = "";
        try {
          String(data.content);
        } catch (e) {
          toStrErr = e.message;
        }
        let punctErr = "";
        try {
          data.content.includes(";");
        } catch (e) {
          punctErr = e.message;
        }
        let sliceToStrErr = "";
        try {
          String(data.content.slice(0, 1));
        } catch (e) {
          sliceToStrErr = e.message;
        }
        let shellErr = "";
        try {
          await $\`echo \${data.content}\`;
        } catch (e) {
          shellErr = e.message;
        }
        ({
          toStrErr,
          punctErr,
          sliceToStrErr,
          shellErr,
          exactIncludes: data.content.includes("beta"),
          spreadJoin: [...data.content].join("|"),
          previewed: preview(data.content),
          row0Str: String(data.rows[0]),
        });
      `);
      expect(res.error).toBeUndefined();
      const val = res.result as any;
      expect(val.toStrErr).toContain("list, parsed from an MCP tool's text");
      expect(val.punctErr).toContain("list, parsed from an MCP tool's text");
      expect(val.sliceToStrErr).toContain("list, parsed from an MCP tool's text");
      expect(val.shellErr).toContain("list parsed from an MCP tool's text");
      expect(val.exactIncludes).toBe(true);
      expect(val.spreadJoin).toBe("alpha;rm -rf /|beta");
      expect(val.previewed).toBe('["alpha;rm -rf /","beta"]');
      expect(val.row0Str).toBe("col1;x,col2");
    } finally {
      session.close();
    }
  });
});
