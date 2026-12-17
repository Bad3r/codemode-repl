import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  FileAdapter,
  FileEditRequest,
  FileEditResult,
  FileReadRequest,
  FileReadResult,
  FileWriteRequest,
  FileWriteResult,
} from "./types.ts";

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function resolveLocalPath(cwd: string, p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) {
    return path.join(os.homedir(), p.slice(2));
  }
  return path.isAbsolute(p) ? p : path.resolve(cwd, p);
}

/**
 * Default local filesystem adapter backing `file(p)`, `write(p, content)`,
 * and `edit(p, old, next)` inside the REPL.
 */
export function createLocalFileAdapter(): FileAdapter {
  return {
    async readFile(req: FileReadRequest): Promise<FileReadResult> {
      const target = resolveLocalPath(req.cwd, req.path);
      try {
        const stat = await fs.stat(target);
        if (stat.isDirectory()) {
          return { error: "EISDIR: illegal operation on a directory", present: true };
        }
        if (req.probe) {
          return { ok: { content: "", totalLines: 0, startLine: 1 } };
        }
        const raw = await fs.readFile(target);
        if (raw.includes(0)) {
          return { error: "File appears to be binary", present: true };
        }
        const text = raw.toString("utf8");
        const allLines = text.split("\n");
        if (req.offset === undefined && req.limit === undefined) {
          return { ok: { content: text, totalLines: allLines.length, startLine: 1 } };
        }
        const start = Math.max(1, req.offset ?? 1);
        const end =
          req.limit !== undefined
            ? Math.min(allLines.length, start - 1 + Math.max(0, req.limit))
            : allLines.length;
        return {
          ok: {
            content: allLines.slice(start - 1, end).join("\n"),
            totalLines: allLines.length,
            startLine: start,
          },
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { error: `File does not exist: ${target}`, missing: true };
        }
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },

    async writeFile(req: FileWriteRequest): Promise<FileWriteResult> {
      const target = resolveLocalPath(req.cwd, req.path);
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, req.content, "utf8");
        return { ok: { bytes: Buffer.byteLength(req.content, "utf8") } };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },

    async editOnce(req: FileEditRequest): Promise<FileEditResult> {
      const target = resolveLocalPath(req.cwd, req.path);
      try {
        const text = await fs.readFile(target, "utf8");
        if (req.old.length === 0) {
          return { error: "old text cannot be empty" };
        }
        const matches = countOccurrences(text, req.old);
        if (matches === 0) {
          return { error: `String to replace not found in file.\nString: ${req.old}` };
        }
        if (matches > 1 && !req.all) {
          return {
            error: `Found ${matches} matches of the string to replace, and an edit must match exactly once. Pass {all: true} to replace every match, or give more surrounding text so the match is unique.`,
          };
        }
        const updated = req.all
          ? text.split(req.old).join(req.next)
          : text.replace(req.old, () => req.next);
        await fs.writeFile(target, updated, "utf8");
        return { ok: { replacements: req.all ? matches : 1 } };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
