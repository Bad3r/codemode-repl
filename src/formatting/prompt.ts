import { DECLARATIONS } from "../declarations.ts";
import type { ToolDefinition } from "../adapters/types.ts";
import { formatToolsInterface } from "../adapters/tool-discovery.ts";

export interface BuildDeclarationsOptions {
  shellKind?: "bash" | "powershell";
  asyncLane?: boolean;
  hasShell?: boolean;
  hasFs?: boolean;
  mcpThrows?: boolean;
  tools?: ToolDefinition[];
}

const BUILTIN_GLOBAL_HELPERS = new Set(["$", "file", "write", "edit", "preview", "sleep", "log", "running"]);

function stripUnavailableHelpers(dts: string, unavailable: string[]): string {
  let out = dts;
  for (const name of unavailable) {
    if (name === "$") {
      // Remove `declare function $(...)` and `declare namespace $` + ShellPromise/ShellOutput/ShellError if shell is disabled
      out = out.replace(/^\/\*\*[^\n]*\n(?:declare function \$\([^\n]*\n)+declare namespace \$ \{[\s\S]*?\n\}\ninterface ShellPromise[\s\S]*?\n\}\ninterface ShellOutput[\s\S]*?\n\}\ninterface ShellError[\s\S]*?\n\}\n/m, "");
      continue;
    }
    out = out.replace(
      new RegExp(
        `^\\/\\*\\*[^\\n]*\\n(?:declare function ${name}\\([^\\n]*\\n(?:[ }][^\\n]*\\n)*)+`,
        "m",
      ),
      "",
    );
  }
  return out;
}

/**
 * Builds the complete TypeScript `.d.ts` declaration block describing all
 * globals, helpers, and registered tools inside the REPL.
 */
export function buildDeclarations(options: BuildDeclarationsOptions = {}): string {
  const shellKind = options.shellKind ?? (process.platform === "win32" ? "powershell" : "bash");
  const lane = options.asyncLane ? "async" : "sync";
  const unavailable: string[] = [];
  if (options.hasShell === false) unavailable.push("$", "preview");
  if (options.hasFs === false) unavailable.push("file", "write", "edit");

  const coreRaw = DECLARATIONS.core[shellKind][lane].trimEnd();
  const core = unavailable.length > 0 ? stripUnavailableHelpers(coreRaw, unavailable) : coreRaw;

  const customTools = (options.tools ?? []).filter((t) => !BUILTIN_GLOBAL_HELPERS.has(t.name));
  const toolsIface = formatToolsInterface(customTools);
  const mcpThrows = options.mcpThrows !== false;
  const toolsDoc =
    "Every tool of this session by name, with its usual input (each is a bare global too); a built-in resolves {error} on failure" +
    (mcpThrows
      ? "; an MCP tool throws (e.message carries the tool error, e.detail the parsed body when it was JSON)."
      : ".");

  const toolsDecl = [
    `/** ${toolsDoc} */`,
    toolsIface === ""
      ? "declare var tools: {[name: string]: (input: Record<string, unknown>) => Promise<unknown>} & {list(): string[]}"
      : `declare var tools: Tools & {[name: string]: (input: Record<string, unknown>) => Promise<unknown>} & {list(): string[]}`,
    ...(toolsIface ? [toolsIface] : []),
  ];

  const header =
    toolsIface === ""
      ? "// The globals of a REPL script, as TypeScript declarations. searchTools finds registered tools."
      : "// The globals of a REPL script, as TypeScript declarations. interface Tools covers registered tools; describeTool(name) returns a tool's full description and input schema, and searchTools finds tools by keyword.";

  const parts = [
    header,
    ...(unavailable.length > 0
      ? [`// Not available in this session: ${unavailable.join(", ")}.`]
      : []),
    core,
    ...toolsDecl,
  ];

  return `\`\`\`ts\n${parts.join("\n")}\n\`\`\``;
}

export interface BuildReplPromptOptions extends BuildDeclarationsOptions {
  toolName?: string;
  maxOutputChars?: number;
  stressesOutputCost?: boolean;
}

/**
 * Generates LLM system/tool instructions explaining the Code Mode REPL
 * environment, semantics, and available TypeScript declarations.
 */
export function buildReplPrompt(options: BuildReplPromptOptions = {}): string {
  const toolName = options.toolName ?? "REPL";
  const maxChars = options.maxOutputChars ?? 30_000;
  const decls = buildDeclarations(options);

  const costGuidance = options.stressesOutputCost
    ? `What a \`${toolName}\` call costs: mostly what it returns, which stays in your context for every later step. About 150 lines of output cost as much as one more call. So search first and print ranges of long files, summarise data files and logs inside the script (counts, shapes, the odd rows), and after an edit return the failing tests and \`git diff --stat\` unless you mean to review the diff.`
    : `What a \`${toolName}\` call costs: each call is a full model round-trip — the whole conversation is re-read before your script runs, and you wait for the reply — while the work inside a script (shell commands, file reads, searches, tool calls) is comparatively free, and runs concurrently when you fan it out with \`Promise.all\`. Gather what a decision needs in one script, and come back when the next step depends on what it shows.`;

  return [
    `The ${toolName} is one persistent JavaScript context: variables and functions you define in one call are there in the next, so keep results in variables (\`const out = await $\`…\`.text()\`) instead of re-reading a file or re-running a command whose output you already hold. Top-level \`await\` works. There is no \`import\`, \`require\` or \`process\`: the context is sealed, and the globals below are how it reaches the machine. The ${toolName} language is always JavaScript, whatever the codebase is written in — run the codebase's own tools with \`$\`.`,
    costGuidance,
    `A script's output is its last expression's value plus anything it \`self.log(...)\`s along the way. What it returns is added to your context; the value itself stays in the ${toolName} whether you return it or not. Each part of what a script returns is cut to about ${maxChars.toLocaleString("en-US")} characters, head and tail kept, with a marker where the middle went. Promise values inside a returned object are awaited for you (\`({status: $\`git status\`, branches: $\`git branch\`})\` needs no awaits); a promise used inline needs \`await\`. \`console.*\` goes to a bounded in-memory ring rather than into your context; \`console.tail(n)\` reads it back.`,
    `To keep a long output out of your context, return \`preview(out)\` or \`preview(out, 2000)\` instead of the output itself: it gives the first characters, and when \`out\` is an awaited \`$\` result whose output was saved to a file, it starts with the output's size and the file's path.`,
    `A call's result is a \`<repl-output>\` element: \`<log>\` lines, then the \`<result>\` (or \`<error>\`).`,
    `## Declarations\n${decls}`,
  ].join("\n\n");
}
