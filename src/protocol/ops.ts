import { MAX_TEXT_CHARS, decodeHostValue } from "./codec.ts";

export type OpMode = "sync" | "async" | "notify";
export type FieldType = "string" | "number" | "boolean" | "any";

export interface OpFieldSpec {
  name: string;
  type: FieldType;
  optional?: boolean;
  nonNegative?: boolean;
  maxLength?: number;
  enumValues?: readonly string[];
}

export interface OpSpec {
  name: string;
  mode: OpMode;
  atOnce?: boolean;
  followsCalls?: boolean;
  fields: readonly OpFieldSpec[];
}

const str = (name: string, optional = false): OpFieldSpec => ({
  name,
  type: "string",
  optional,
  maxLength: MAX_TEXT_CHARS,
});
const num = (name: string, optional = false, nonNegative = false): OpFieldSpec => ({
  name,
  type: "number",
  optional,
  nonNegative,
});
const bool = (name: string, optional = false): OpFieldSpec => ({
  name,
  type: "boolean",
  optional,
});
const anyField = (name: string, optional = false): OpFieldSpec => ({
  name,
  type: "any",
  optional,
});

export const OP_SPECS: Record<string, OpSpec> = {
  firstWait: { name: "firstWait", mode: "notify", fields: [] },
  returned: { name: "returned", mode: "notify", followsCalls: true, fields: [anyField("value", true)] },
  threw: {
    name: "threw",
    mode: "notify",
    followsCalls: true,
    fields: [str("text"), str("stack"), bool("wasText")],
  },
  reached: {
    name: "reached",
    mode: "notify",
    fields: [num("slot", false, true), num("at", false, true)],
  },
  stopped: {
    name: "stopped",
    mode: "notify",
    fields: [{ name: "by", type: "string", enumValues: ["clock", "budget", "memory"] }],
  },
  isOver: { name: "isOver", mode: "sync", fields: [] },
  isOverMemory: { name: "isOverMemory", mode: "sync", fields: [bool("isFirstRead")] },
  now: { name: "now", mode: "sync", fields: [] },
  zone: { name: "zone", mode: "sync", fields: [] },
  setTimer: {
    name: "setTimer",
    mode: "sync",
    fields: [num("ms", true), bool("repeats")],
  },
  clearTimer: { name: "clearTimer", mode: "notify", fields: [num("id", true)] },
  sleep: { name: "sleep", mode: "async", atOnce: true, fields: [num("ms", true)] },
  log: { name: "log", mode: "notify", fields: [str("line")] },
  console: { name: "console", mode: "notify", fields: [str("level"), str("line")] },
  consoleToRing: { name: "consoleToRing", mode: "notify", fields: [str("line")] },
  consoleTail: { name: "consoleTail", mode: "sync", fields: [num("lines", true)] },
  consoleBuffer: { name: "consoleBuffer", mode: "sync", fields: [] },
  consoleDropped: { name: "consoleDropped", mode: "sync", fields: [] },
  note: { name: "note", mode: "notify", fields: [str("line")] },
  atob: { name: "atob", mode: "sync", fields: [str("text")] },
  btoa: { name: "btoa", mode: "sync", fields: [str("text")] },
  sh: {
    name: "sh",
    mode: "async",
    fields: [
      str("cmd"),
      num("timeout", true),
      str("dir", true),
      bool("wantsWhole"),
      str("written", true),
    ],
  },
  notePartialOutput: {
    name: "notePartialOutput",
    mode: "notify",
    fields: [num("id", true), str("reader", true), bool("onCommand")],
  },
  rawCheckIsOff: { name: "rawCheckIsOff", mode: "sync", fields: [] },
  placeCheckIsOff: { name: "placeCheckIsOff", mode: "sync", fields: [] },
  noteRefusedValue: {
    name: "noteRefusedValue",
    mode: "notify",
    fields: [str("kind"), str("place")],
  },
  readFile: {
    name: "readFile",
    mode: "async",
    fields: [
      str("path"),
      num("offset", true),
      num("limit", true),
      bool("probe"),
      bool("isHelpersRead"),
    ],
  },
  writeFile: {
    name: "writeFile",
    mode: "async",
    fields: [str("path"), str("text")],
  },
  editOnce: {
    name: "editOnce",
    mode: "async",
    fields: [str("path"), str("old"), str("next"), bool("all"), bool("notesMiss")],
  },
  noteMissedEdit: {
    name: "noteMissedEdit",
    mode: "notify",
    fields: [str("path"), str("text"), str("old")],
  },
  tool: { name: "tool", mode: "async", fields: [str("name"), anyField("input", true)] },
  searchTools: {
    name: "searchTools",
    mode: "async",
    fields: [str("query", true), str("typeOf"), num("max", true)],
  },
  describeTool: {
    name: "describeTool",
    mode: "async",
    fields: [str("name", true), str("typeOf")],
  },
  running: { name: "running", mode: "sync", fields: [] },
  abort: { name: "abort", mode: "sync", fields: [num("id", true)] },
  toolNames: { name: "toolNames", mode: "sync", fields: [] },
  hasTool: { name: "hasTool", mode: "sync", fields: [str("name")] },
};

export interface OpDescriptor {
  name: string;
  mode: OpMode;
  atOnce?: boolean;
  followsCalls?: boolean;
  fields: { name: string; type: FieldType; optional: boolean }[];
}

export function opDescriptorList(): OpDescriptor[] {
  return Object.values(OP_SPECS).map((spec) => ({
    name: spec.name,
    mode: spec.mode,
    ...(spec.atOnce !== undefined ? { atOnce: spec.atOnce } : {}),
    ...(spec.followsCalls !== undefined ? { followsCalls: spec.followsCalls } : {}),
    fields: spec.fields.map((f) => ({
      name: f.name,
      type: f.type,
      optional: f.optional === true,
    })),
  }));
}

export function validateOpArgs(
  spec: OpSpec,
  args: unknown[],
  long: string[],
): Record<string, unknown> | undefined {
  if (args.slice(spec.fields.length).some((v) => v != null)) return undefined;
  if (!Array.isArray(long)) return undefined;
  if (long.length > 0 && !spec.fields.some((f) => f.type === "any")) return undefined;

  const out: Record<string, unknown> = {};
  try {
    for (let i = 0; i < spec.fields.length; i++) {
      const field = spec.fields[i]!;
      const raw = args[i] ?? undefined;
      if (field.type === "any") {
        if (raw === undefined) {
          if (!field.optional) return undefined;
          out[field.name] = undefined;
        } else {
          out[field.name] = decodeHostValue(raw as string, long);
        }
        continue;
      }
      if (raw === undefined) {
        if (!field.optional) return undefined;
        out[field.name] = undefined;
        continue;
      }
      if (field.type === "string") {
        if (typeof raw !== "string") return undefined;
        if (field.maxLength !== undefined && raw.length > field.maxLength) return undefined;
        if (field.enumValues !== undefined && !field.enumValues.includes(raw)) return undefined;
      } else if (field.type === "number") {
        if (typeof raw !== "number" || Number.isNaN(raw)) return undefined;
        if (field.nonNegative && raw < 0) return undefined;
      } else if (field.type === "boolean") {
        if (typeof raw !== "boolean") return undefined;
      }
      out[field.name] = raw;
    }
  } catch {
    return undefined;
  }
  return out;
}
