import { inspect } from "node:util";
import { randomUUID } from "node:crypto";
import type { EvalResult } from "./types.ts";
import { isVmContextOrProxy } from "../vm/hardening.ts";

const DEFAULT_MAX_OUTPUT_CHARS = 30_000;
const MAX_INSPECT_ARRAY_LEN = 1000;
const RESERVED_SHELL_KEYS = new Set(["stdout", "stderr", "error", "result"]);
const XML_ESCAPE_RE = /[&<>]/g;
const XML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};

export function escapeXml(text: string): string {
  return text.replace(XML_ESCAPE_RE, (ch) => XML_ESCAPE_MAP[ch] ?? ch);
}

function getShellOutputText(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || isVmContextOrProxy(value)) {
    return undefined;
  }
  try {
    const out = Object.getOwnPropertyDescriptor(value, "output")?.value;
    const stdout = Object.getOwnPropertyDescriptor(value, "stdout")?.value;
    const exitCode = Object.getOwnPropertyDescriptor(value, "exitCode")?.value;
    if (
      typeof out === "string" &&
      typeof stdout === "string" &&
      (typeof exitCode === "number" || exitCode === null)
    ) {
      return out;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function formatLabeledStrings(value: unknown): string | undefined {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto === null || Object.getPrototypeOf(proto) !== null) return undefined;
    const entries: [string, string][] = [];
    for (const [k, v] of Object.entries(value)) {
      const s = typeof v === "string" ? v : getShellOutputText(v);
      if (s === undefined || RESERVED_SHELL_KEYS.has(k)) return undefined;
      entries.push([k, s]);
    }
    return entries.length === 0
      ? undefined
      : entries.map(([k, v]) => `${k}:\n${v}`).join("\n\n");
  } catch {
    return undefined;
  }
}

function elideMiddle(
  text: string,
  max: number,
  token: string,
  longTexts?: string[],
): string {
  if (longTexts !== undefined && text.length > max) {
    return `[see long text ${longTexts.push(text)} below]`;
  }
  if (text.length <= max) return text;
  const headLen = Math.floor(max * 0.6);
  const tailLen = max - headLen;
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(-tailLen) : "";
  const omitted = text.length - head.length - tail.length;
  return `${head} ... [${omitted} chars elided ${token}] ... ${tail}`;
}

function cloneForInspect(
  value: unknown,
  depth: number,
  seen: Map<object, { copy: unknown; depth: number }>,
  elideOpts?: { max: number; token: string; longTexts?: string[] },
): unknown {
  if (typeof value === "string") {
    return elideOpts === undefined ? value : elideMiddle(value, elideOpts.max, elideOpts.token, elideOpts.longTexts);
  }
  if (value === null || typeof value !== "object" || isVmContextOrProxy(value)) return value;
  const shellText = getShellOutputText(value);
  if (shellText !== undefined) {
    return elideOpts === undefined
      ? shellText
      : elideMiddle(shellText, elideOpts.max, elideOpts.token, elideOpts.longTexts);
  }
  const existing = seen.get(value);
  if (existing !== undefined && existing.depth >= depth) return existing.copy;

  const proto = Object.getPrototypeOf(value);
  const isArr = Array.isArray(value);
  const baseProto = isArr && proto !== null ? Object.getPrototypeOf(proto) : proto;
  if (
    baseProto === null ||
    Object.getPrototypeOf(baseProto) !== null ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return value;
  }
  if (depth < 0) {
    const stub = isArr
      ? (value as unknown[]).length > 0
        ? [undefined]
        : []
      : Object.keys(value).length > 0
        ? { _: undefined }
        : {};
    seen.set(value, { copy: stub, depth });
    return stub;
  }
  if (isArr) {
    const len = Number.isSafeInteger(value.length) ? value.length : 0;
    const props: [number, PropertyDescriptor][] = [];
    for (let i = 0; i < Math.min(len, MAX_INSPECT_ARRAY_LEN); i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (desc === undefined) continue;
      if (!("value" in desc)) return value;
      props.push([i, desc]);
    }
    const copy: unknown[] = [];
    seen.set(value, { copy, depth });
    for (const [i, desc] of props) {
      copy[i] = cloneForInspect(desc.value, depth - 1, seen, elideOpts);
    }
    copy.length = len;
    return copy;
  }
  const props: [string, PropertyDescriptor][] = [];
  for (const k of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (desc === undefined || !("value" in desc)) return value;
    props.push([k, desc]);
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, { copy, depth });
  for (const [k, desc] of props) {
    Object.defineProperty(copy, k, {
      value: cloneForInspect(desc.value, depth - 1, seen, elideOpts),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

export function formatValue(
  value: unknown,
  depth = 10,
  elideOpts?: { max: number; token: string; longTexts?: string[] },
): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  const shellText = getShellOutputText(value);
  if (shellText !== undefined && shellText.trim() !== "") return shellText;
  const labeled = formatLabeledStrings(value);
  if (labeled !== undefined) return labeled;
  try {
    let target = value;
    try {
      target = cloneForInspect(value, depth, new Map(), elideOpts);
    } catch {
      // Fallback to inspecting raw value
    }
    return inspect(target, {
      colors: false,
      depth,
      customInspect: false,
      maxStringLength: elideOpts === undefined ? DEFAULT_MAX_OUTPUT_CHARS : 2 * elideOpts.max,
      maxArrayLength: MAX_INSPECT_ARRAY_LEN,
    });
  } catch {
    return "[non-serializable value]";
  }
}

export function truncateMiddle(
  text: string,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS,
  token?: string,
): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.6);
  const head = text.slice(0, headLen);
  const tail = text.slice(-(maxChars - headLen));
  const sep = text[text.length - tail.length - 1] === "\n" ? "\n" : " ";
  let omitted = text.length - head.length - tail.length;
  if (token !== undefined) {
    const re = new RegExp(` \\.\\.\\. \\[(\\d+) chars elided ${token}\\] \\.\\.\\. `, "g");
    for (const m of text.matchAll(re)) {
      omitted += Number(m[1]) - m[0].length;
    }
  }
  return `${head}\n... [${omitted} chars elided] ...${sep}${tail}`;
}

export function formatResult(value: unknown, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  if (typeof value === "string") return truncateMiddle(value, maxChars);
  const token = randomUUID().replaceAll("-", "");
  const opts = { max: maxChars, token };
  const inspected = formatValue(value, 10, opts);
  const shown = truncateMiddle(inspected, maxChars, token);
  return shown;
}

/**
 * Formats an EvalResult as `<repl-output>` XML.
 */
export function formatReplOutputXml(
  out: Pick<EvalResult, "evalId" | "durationMs" | "toolsUsed" | "stdout" | "stderr" | "error" | "result">,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const parts: { tag: string; text: string }[] = [];
  if (out.toolsUsed && out.toolsUsed.length > 0) {
    parts.push({ tag: "tools", text: out.toolsUsed.join(", ") });
  }
  if (out.stdout) {
    parts.push({ tag: "log", text: truncateMiddle(out.stdout, maxChars) });
  }
  if (out.stderr) {
    parts.push({ tag: "log", text: `[stderr] ${truncateMiddle(out.stderr, maxChars)}` });
  }
  if (out.error) {
    parts.push({ tag: "error", text: truncateMiddle(out.error, maxChars) });
  } else {
    parts.push({
      tag: "result",
      text: out.result === undefined ? "" : formatResult(out.result, maxChars),
    });
  }

  const body = parts
    .map(({ tag, text }) => {
      const escaped = escapeXml(text);
      return escaped === "" ? `<${tag}/>` : `<${tag}>${escaped}</${tag}>`;
    })
    .join("\n");

  const attrs =
    (out.evalId !== undefined ? ` eval="${out.evalId}"` : "") +
    (out.durationMs !== undefined ? ` ms="${Math.round(out.durationMs)}"` : "");
  return `<repl-output${attrs}>\n${body}\n</repl-output>`;
}

/**
 * Formats an EvalResult as clean human-readable text.
 */
export function formatReplOutputText(
  out: Pick<EvalResult, "toolsUsed" | "stdout" | "stderr" | "error" | "result">,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const header =
    out.toolsUsed && out.toolsUsed.length > 0 ? `Tools used: ${out.toolsUsed.join(", ")}\n` : "";

  if (!out.stdout && !out.stderr && !out.error && out.result !== undefined) {
    return header + formatResult(out.result, maxChars);
  }
  const sections: string[] = [];
  if (out.stdout) sections.push(`stdout:\n${truncateMiddle(out.stdout, maxChars)}`);
  if (out.stderr) sections.push(`stderr:\n${truncateMiddle(out.stderr, maxChars)}`);
  if (out.error) sections.push(`error: ${truncateMiddle(out.error, maxChars)}`);
  if (out.result !== undefined && out.error === undefined) {
    sections.push(`result: ${formatResult(out.result, maxChars)}`);
  }
  return header + sections.join("\n\n");
}

export function diagnoseError(errorText: string, code: string): string {
  if (/^TypeError: ".*" is not a function/s.test(errorText) && code.includes("``")) {
    return "Hint: two backticks in a row end one template literal and tag the next, so a string gets called. Text that contains backticks or `${` is safer in a '…' or \"…\" string, or read from a file.";
  }
  const promiseChain = /\.(text|json|lines)\(\)\.(\w+) is not a function/.exec(errorText);
  if (promiseChain !== null) {
    const [, method, prop] = promiseChain;
    return `Hint: \`.${method}()\` returns a promise: \`(await file(p).${method}()).${prop}(…)\` — the await needs its own parentheses before the next method.`;
  }
  if (/^.*EvalError: Code generation from strings disallowed/.test(errorText)) {
    return "Hint: `eval` and the `Function` constructors are off in this context by design, so a script cannot run a string as code here. To reload helpers saved in a file, read it, then send its text as the code of its own call: its top-level declarations stay defined for later calls.";
  }
  return "";
}

export function formatStopNote(kind: string, count: number, limitText: string): string {
  return `[The ${kind} stopped this script's code ${count} ${count === 1 ? "time" : "times"}: a turn took more than ${limitText}. A turn is the code that runs from the script's start, a tool call's result or a timer's firing until the next tool call's result or timer. If nothing awaited the stopped code (a timer's callback, an async function called without await), it ended partway with no error. Give one turn less to do, or split it with an await of a tool call or a timer.]`;
}

export function formatUnsetVariablesNote(names: string[]): string {
  if (names.length === 0) return "";
  const shown = names.slice(0, 8);
  const rest = names.length - shown.length;
  return ` Not set by this script: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""} (a name that already had a value keeps it, unless this script has it in a \`let\` with no value).`;
}
