#!/usr/bin/env bun
import * as readline from "node:readline";
import { createReplSession, formatReplOutputText, formatReplOutputXml } from "./index.ts";

function parseArgs(argv: string[]) {
  let code: string | undefined;
  let xml = false;
  let cwd = process.cwd();
  let timeoutMs: number | undefined;
  let printDeclarations = false;
  let printPrompt = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-e" || arg === "--code") {
      code = argv[++i];
    } else if (arg === "--xml") {
      xml = true;
    } else if (arg === "--cwd") {
      cwd = argv[++i] ?? cwd;
    } else if (arg === "--timeout") {
      const val = Number(argv[++i]);
      if (Number.isFinite(val) && val > 0) timeoutMs = val;
    } else if (arg === "--print-declarations") {
      printDeclarations = true;
    } else if (arg === "--print-prompt") {
      printPrompt = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (!arg.startsWith("-") && code === undefined) {
      code = arg;
    }
  }
  return { code, xml, cwd, timeoutMs, printDeclarations, printPrompt, help };
}

function printHelp(): void {
  console.log(`codemode-repl - Hardened JavaScript Code Mode REPL

Usage:
  codemode-repl -e "<code>" [options]
  codemode-repl [options]                 Start interactive REPL

Options:
  -e, --code <code>        Execute JavaScript code and exit
  --xml                    Format output as <repl-output> XML
  --cwd <dir>              Working directory for $, file(), write(), edit()
  --timeout <ms>           Script execution timeout in milliseconds
  --print-declarations     Print TypeScript declarations for REPL globals
  --print-prompt           Print full LLM system prompt + declarations
  -h, --help               Show this help`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const session = createReplSession({ cwd: opts.cwd });
  try {
    if (opts.printDeclarations) {
      console.log(session.buildDeclarations());
      return;
    }
    if (opts.printPrompt) {
      console.log(session.buildPrompt());
      return;
    }

    const render = (res: Awaited<ReturnType<typeof session.eval>>) =>
      opts.xml ? formatReplOutputXml(res) : formatReplOutputText(res);

    if (opts.code !== undefined) {
      const res = await session.eval(opts.code, { timeoutMs: opts.timeoutMs });
      const text = render(res);
      if (text) console.log(text);
      if (res.error) process.exitCode = 1;
      return;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: "codemode> ",
    });
    console.log("Code Mode REPL (type .exit to quit, .globals to list bindings)");
    rl.prompt();
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (trimmed === ".exit" || trimmed === ".quit") {
        rl.close();
        return;
      }
      if (trimmed === ".globals") {
        console.log(session.scriptGlobalNames().join(", ") || "(none)");
        rl.prompt();
        return;
      }
      if (trimmed !== "") {
        const res = await session.eval(line, { timeoutMs: opts.timeoutMs });
        const text = render(res);
        if (text) console.log(text);
      }
      rl.prompt();
    });
    await new Promise<void>((resolve) => rl.on("close", resolve));
  } finally {
    session.close();
  }
}

await main();
