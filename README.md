# codemode-repl

Standalone, hardened JavaScript **Code Mode REPL** packaged as a zero-dependency TypeScript library and CLI.

LLMs and agents write persistent, top-level-`await` JavaScript scripts that compose shell commands (`$`), filesystem helpers (`file`, `write`, `edit`), custom tools (`tools.<name>` / bare globals), tool discovery (`searchTools`, `describeTool`), and bounded logging (`self.log`, `console.tail`) inside a sealed `node:vm` sandbox.

## Features

- **Hardened `node:vm` Sandbox**: SES-style intrinsic freezing (`Object`, `Array`, `Promise`, `Error`, `TypedArray`, iterators, plus `Function.prototype.arguments`/`caller` removal, strict `RegExp`/`Iterator` wrappers, and global object chain freezing), `eval`/`Function`/`import()`/`WebAssembly`/`ShadowRealm`/`process`/`require` blocked, `Error.prepareStackTrace` locked, prototype override-mistake setters preserved.
- **Persistent Top-Level-`await` Context**: `const`, `let`, `function`, `class`, and top-level `return` persist across calls; unset-variable tracking prevents scripts from reading bindings declared by an earlier failed/timed-out script.
- **Step Budget & Wall-Clock Limits**: AST-instrumented loop/function step budgets (`__replStep()`) plus pause-aware wall-clock deadlines (time spent awaiting tools does not consume script CPU/turn budget).
- **Lossless Boundary Codec**: Cross-realm serialization preserving `Map`, `Set`, `RegExp`, `Date`, `BigInt`, `Symbol`, `TypedArray`, `ArrayBuffer`, `DataView`, `Error` + custom properties, `-0`/`NaN`/`Infinity`, circular references, and a long-string side channel.
- **Ergonomic Built-in Globals**:
  - `` $`cmd` `` tagged shell templates with safe automatic POSIX/PowerShell argument quoting, `.nothrow()`, `.timeout()`, `.cwd()`, `.env()`, `.text()`, `.lines()`, `.json()`, `preview()`, and automatic spill-to-disk for large outputs.
  - `file(path)` (`.text()`, `.json()`, `.lines()`, `.exists()`, `.slice()`), `write(path, content)`, and atomic `edit(path, old, next)` / `edit(path, pairs)` with closest-match diff hints.
  - `self.log(...)`, ring `console.*` + `console.tail(n)` / `console.buffer()`, `setTimeout` / `setInterval` / `sleep(ms)`.
- **Pluggable Tools, Hooks & Prompts**: Register custom tools with JSON Schema, intercept calls with `beforeToolCall` permission hooks, generate `<repl-output>` XML or text output, and emit TypeScript declarations + LLM prompt instructions.

## Quickstart

```ts
import { createReplSession, formatReplOutputXml } from "codemode-repl";

const session = createReplSession({
  cwd: process.cwd(),
  tools: [
    {
      name: "Echo",
      description: "Echo a message back",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      execute: async ({ text }) => ({ echoed: text }),
    },
  ],
  beforeToolCall: async ({ toolName, input }) => {
    // Optional permission / policy gate
    return { allow: true };
  },
});

const out1 = await session.eval(`
  const res = await Echo({ text: "hello codemode" });
  const files = await $\`ls -1\`.lines();
  ({ res, fileCount: files.length })
`);

console.log(formatReplOutputXml(out1));

// Persistent state across calls:
const out2 = await session.eval(`res.echoed.toUpperCase()`);
console.log(out2.result); // "HELLO CODEMODE"

session.close();
```

## Generating LLM Prompts & Declarations

```ts
const dts = session.buildDeclarations();
const systemPrompt = session.buildPrompt({ toolName: "REPL" });
```

## CLI Usage

```bash
# Evaluate a single script
bun run src/cli.ts -e "const x = 21; x * 2"

# Format output as <repl-output> XML
bun run src/cli.ts --xml -e "self.log('hi'); ({ ok: true })"

# Print TypeScript declarations or LLM prompt
bun run src/cli.ts --print-declarations
bun run src/cli.ts --print-prompt

# Interactive REPL
bun run src/cli.ts
```

## Installation

### Try Without Installing

```bash
nix run github:Bad3r/codemode-repl -- --help
nix run github:Bad3r/codemode-repl -- -e "const x = 21; x * 2"
```

### Using Nix Flakes (Recommended)

Add `codemode-repl` to your system configuration:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    codemode-repl = {
      url = "github:Bad3r/codemode-repl";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  # In your NixOS system packages:
  environment.systemPackages = [
    inputs.codemode-repl.packages.${pkgs.stdenv.hostPlatform.system}.codemode-repl
  ];
}
```

### Platform Support

- `x86_64-linux`
- `aarch64-linux`
- `aarch64-darwin`

## Development

### Setup Development Environment

Enter the flake development shell (`devshell.nix`) directly:

```bash
nix develop
```

### Building and Testing

```bash
# Run unit and integration tests
bun test

# Run the CLI from source
bun run src/cli.ts -e "21 * 2"

# Build and run the Nix package
nix build
nix run . -- --help
```

## Architecture

- `assets/preludes/`: VM-side preludes (`bunlink`, `kernel`, `shell`, `file`, `running`)
- `assets/declarations/`: Built-in `.d.ts` declarations for bash/powershell sync/async modes
- `src/parser/`: Self-contained ESTree parser and AST walker
- `src/vm/`: Context isolation, SES-style intrinsic hardening, `BunLinkEngine`, and engine self-checks
- `src/protocol/`: Structured cross-realm codec and op schema validator
- `src/compiler/`: AST step/raw instrumentation, top-level-`await` transpilation, global-overwrite checks, unset-variable tracking, and stack mapping
- `src/runtime/`: `Repl` coordinator, `TurnQueue`, `OpDispatcher`, `TimerRegistry`, pause-aware deadlines, and `EvalLedger`
- `src/adapters/: Pluggable `HostAdapters` plus built-in local shell, local filesystem, and tool discovery adapters
- `src/formatting/`: `<repl-output>` XML/text formatters and prompt/declaration builders

## License

Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`).
