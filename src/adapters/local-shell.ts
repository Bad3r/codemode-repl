import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ShellAdapter, ShellExecRequest, ShellExecResult } from "./types.ts";

const DEFAULT_INLINE_LIMIT = 1_048_576; // 1 MiB
const DEFAULT_SPILL_CAP = 67_108_864; // 64 MiB
const DEFAULT_TIMEOUT_MS = 600_000;

const EXIT_ONE_OK_CMDS = /^(?:grep|rg|egrep|fgrep|find|diff|test|\[|git\s+(?:diff|grep))\b/;

function interpretExitOne(command: string): string | undefined {
  const trimmed = command.trim();
  // Check the last command in a pipeline or chain
  const segments = trimmed.split(/(?:\|\||&&|[|;\n])+/);
  const last = segments.at(-1)?.trim() ?? "";
  if (!EXIT_ONE_OK_CMDS.test(last)) return undefined;
  if (/^(?:rg|grep|egrep|fgrep|git\s+grep)\b/.test(last)) return "no matches found";
  if (/^find\b/.test(last)) return "some paths could not be read";
  if (/^(?:diff|git\s+diff)\b/.test(last)) return "files differ";
  return "condition evaluated to false";
}

export interface LocalShellOptions {
  kind?: "bash" | "powershell";
  shellPath?: string;
  inlineCapBytes?: number;
  spillCapBytes?: number;
  spillDir?: string;
  defaultTimeoutMs?: number;
}

/**
 * Default local shell adapter executing commands via bash or pwsh, merging
 * stderr into stdout, interpreting exit 1 for search/diff/test commands, and
 * spilling large outputs to temp files for `.text()` / `.lines()` / `.json()`.
 */
export function createLocalShellAdapter(options: LocalShellOptions = {}): ShellAdapter {
  const kind = options.kind ?? (process.platform === "win32" ? "powershell" : "bash");
  const inlineCap = options.inlineCapBytes ?? DEFAULT_INLINE_LIMIT;
  const spillCap = options.spillCapBytes ?? DEFAULT_SPILL_CAP;
  const spillDir = options.spillDir ?? path.join(os.tmpdir(), "codemode-repl-shell");
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    kind,
    exec(req: ShellExecRequest): Promise<ShellExecResult> {
      return new Promise((resolve) => {
        const timeoutMs =
          req.timeoutMs !== undefined && req.timeoutMs > 0 ? req.timeoutMs : defaultTimeoutMs;
        const bin =
          options.shellPath ??
          (kind === "powershell" ? (process.platform === "win32" ? "powershell.exe" : "pwsh") : "bash");
        const args =
          kind === "powershell" ? ["-NoProfile", "-Command", req.command] : ["-c", req.command];

        const child = spawn(bin, args, {
          cwd: req.cwd,
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        });

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let capped = false;
        let timedOut = false;
        let interrupted = false;

        const onData = (chunk: Buffer) => {
          if (capped) return;
          if (totalBytes + chunk.length > spillCap) {
            const room = Math.max(0, spillCap - totalBytes);
            if (room > 0) chunks.push(chunk.subarray(0, room));
            totalBytes = spillCap;
            capped = true;
            return;
          }
          chunks.push(chunk);
          totalBytes += chunk.length;
        };

        child.stdout.on("data", onData);
        child.stderr.on("data", onData);

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 1000).unref?.();
        }, timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          interrupted = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 500).unref?.();
        };
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });

        child.on("error", (err) => {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", onAbort);
          resolve({
            stdout: "",
            stderr: err.message,
            code: 1,
            error: err.message,
          });
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", onAbort);
          const fullBuf = Buffer.concat(chunks);
          const fullText = fullBuf.toString("utf8");

          if (timedOut) {
            resolve({
              stdout: fullText.slice(0, inlineCap),
              stderr: "",
              code: null,
              error: `Command timed out after ${timeoutMs}ms`,
              timedOutAfterMs: timeoutMs,
            });
            return;
          }

          if (interrupted) {
            resolve({
              stdout: fullText.slice(0, inlineCap),
              stderr: "",
              code: null,
              interrupted: true,
              error: "Interrupted",
            });
            return;
          }

          let returnCodeInterpretation: string | undefined;
          let finalCode: number | null = code ?? 0;
          if (code === 1) {
            const interp = interpretExitOne(req.command);
            if (interp !== undefined) {
              returnCodeInterpretation = interp;
              finalCode = null;
            }
          }

          if (fullBuf.length > inlineCap) {
            try {
              mkdirSync(spillDir, { recursive: true });
              const spillPath = path.join(spillDir, `out-${randomUUID()}.txt`);
              writeFileSync(spillPath, fullBuf);
              const inline = fullBuf.subarray(0, inlineCap).toString("utf8");
              const lastNl = inline.lastIndexOf("\n");
              const cleanInline = lastNl > 0 ? inline.slice(0, lastNl + 1) : inline;
              resolve({
                stdout: cleanInline,
                stderr: "",
                code: finalCode,
                returnCodeInterpretation,
                persistedOutputPath: spillPath,
                persistedOutputSize: fullBuf.length,
                stdoutTruncated: true,
                inlineChars: cleanInline.length,
                // Provide wholeText for direct `.text()`/`.lines()`/`.json()` readers
                wholeText: fullText,
                wholeTextCapped: capped,
              } as ShellExecResult & { wholeText: string; wholeTextCapped: boolean });
              return;
            } catch {
              // Fall through to inline truncated output if spill write fails
            }
          }

          resolve({
            stdout: fullText,
            stderr: "",
            code: finalCode,
            returnCodeInterpretation,
          });
        });
      });
    },
  };
}

export function readSpillFile(filePath: string): string {
  return readFileSync(filePath, "utf8");
}
