import { types } from "node:util";
import {
  INTAKE_ERRORS,
  INTAKE_LIMITS,
  INTAKE_REFUSAL_PREFIX,
  MAX_ARRAY_LENGTH,
  isVmContextOrProxy,
} from "../vm/hardening.ts";

export const MAX_JSON_CHARS = 134_217_728; // 128 MiB
export const MAX_TEXT_CHARS = 268_435_456; // 256 MiB
export const MAX_CODEC_DEPTH = 2000;
export const MAX_SCAN_DEPTH = 3 * MAX_CODEC_DEPTH + 8;
export const MAX_BIGINT_DIGITS = 1_000_000;
const OBJECT_SCAN_BUDGET = 2_097_152;
const LONG_STRING_THRESHOLD = 64;

const { keys, getOwnPropertyDescriptor, getPrototypeOf, defineProperty } = Object;
const { apply, ownKeys } = Reflect;
const { isArray } = Array;
const { stringify: jsonStringify, parse: jsonParse } = JSON;

const CONVERSIONS = ["valueOf", "toString", Symbol.toPrimitive, Symbol.toStringTag] as const;

const Builtin = {
  Map,
  Set,
  WeakMap,
  WeakSet,
  Date,
  RegExp,
  DataView,
  Uint8Array,
  TypeError,
};

const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const regexpPrototype = RegExp.prototype;
const globals = globalThis as Record<string, any>;

const getterOf = (proto: object, key: string | symbol) =>
  getOwnPropertyDescriptor(proto, key)!.get!;

const typedPrototype = getPrototypeOf(Int8Array.prototype);
const typedName = getterOf(typedPrototype, Symbol.toStringTag);
const typedLength = getterOf(typedPrototype, "length");
const regexpSource = getterOf(regexpPrototype, "source");
const mapSize = getterOf(Map.prototype, "size");
const setSize = getterOf(Set.prototype, "size");
const viewBuffer = getterOf(DataView.prototype, "buffer");
const viewOffset = getterOf(DataView.prototype, "byteOffset");
const viewLength = getterOf(DataView.prototype, "byteLength");
const bufferLength = getterOf(ArrayBuffer.prototype, "byteLength");
const mapForEach = Map.prototype.forEach;
const setForEach = Set.prototype.forEach;
const getTime = Date.prototype.getTime;
const stringValue = String.prototype.valueOf;
const numberValue = Number.prototype.valueOf;
const BOXED_VALUES = [Number, Boolean, BigInt].map((C) => C.prototype.valueOf);

const classesNamed = (names: string) =>
  new Builtin.Map<string, any>(
    names
      .split(" ")
      .filter((name) => typeof globals[name] === "function")
      .map((name) => [name, globals[name]]),
  );

const TYPED = classesNamed(
  "Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array",
);
const ERRORS = classesNamed(
  "Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError SuppressedError",
);
const ERROR_NAMES = new Map<object, string>(
  [...ERRORS].map(([name, C]) => [C.prototype, name]),
);

const FLAGS = Object.entries({
  d: "hasIndices",
  g: "global",
  i: "ignoreCase",
  m: "multiline",
  s: "dotAll",
  u: "unicode",
  v: "unicodeSets",
  y: "sticky",
})
  .filter(([, prop]) => prop in regexpPrototype)
  .map(([flag, prop]) => [flag, getterOf(regexpPrototype, prop)] as const);

const ERROR_KEYS_NOT_COPIED = new Set([
  "message",
  "name",
  "stack",
  "then",
  "toJSON",
  "toString",
  "valueOf",
]);

const MOST_PROTOTYPES = 64;

const STACK_KEYS = new Set([
  "line",
  "column",
  "originalLine",
  "originalColumn",
  "sourceURL",
]);

const KIND_WORDS: Record<string, string> = {
  typed: "a typed array",
  view: "a DataView",
  buffer: "an ArrayBuffer",
  regexp: "a RegExp",
  date: "a Date",
  map: "a Map",
  set: "a Set",
  error: "an Error",
};

const UNDEFINED_NODE = { $: "u" as const };
const LONG_SENTINEL = "\x00";
const LONG_ALONE = jsonStringify(LONG_SENTINEL);

// --- JSON passthrough and MCP list-guarding markers ---

const jsonPassthroughMap = new WeakMap<object, string>();
const guardedListsSet = new WeakSet<object>();

export function markGuardedLists<T>(value: T): T {
  if (value !== null && typeof value === "object") guardedListsSet.add(value);
  return value;
}

export function isGuardedLists(value: unknown): boolean {
  return typeof value === "object" && value !== null && guardedListsSet.has(value);
}

export function markJsonPassthrough(
  jsonText: string,
  opts: { guardsLists?: boolean } = {},
): object {
  const token = Object.freeze(Object.create(null));
  jsonPassthroughMap.set(token, jsonText);
  if (opts.guardsLists) guardedListsSet.add(token);
  return token;
}

export function getJsonPassthrough(value: unknown): string | undefined {
  return typeof value === "object" && value !== null
    ? jsonPassthroughMap.get(value)
    : undefined;
}

// --- JSON text structural checks ---

const JSON_START_RE = /^[\t\n\r ]*[[{]/;

function scanJsonStringEnd(text: string, start: number): number {
  for (let i = text.indexOf('"', start + 1); i !== -1; i = text.indexOf('"', i + 1)) {
    let slashes = 0;
    while (text.charCodeAt(i - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) return i;
  }
  return text.length - 1;
}

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isJsonDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isFollowedByColon(text: string, closeQuoteIdx: number): boolean {
  let i = closeQuoteIdx + 1;
  while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;
  return text.charCodeAt(i) === 58;
}

function scoreNumericKeys(nums: number[], start = 0): number {
  const Q = 1024;
  const Y = 200_000;
  const Z = 8;
  const q = 4;
  let sorted = true;
  for (let i = start + 1; i < nums.length && sorted; i++) {
    sorted = nums[i - 1]! <= nums[i]!;
  }
  if (!sorted && nums.length - start <= 32) {
    for (let i = start + 1; i < nums.length; i++) {
      const val = nums[i]!;
      let j = i;
      for (; j > start && nums[j - 1]! > val; j--) nums[j] = nums[j - 1]!;
      nums[j] = val;
    }
    sorted = true;
  }
  let arr: number[] | Uint32Array = nums;
  if (!sorted) {
    const typed = new Uint32Array(nums.length - start);
    for (let i = start; i < nums.length; i++) typed[i - start] = nums[i]!;
    typed.sort();
    arr = typed;
  }
  const offset = sorted ? start : 0;
  let s = 0;
  let o = 0;
  for (let i = offset; i < arr.length; i++) {
    const val = arr[i]!;
    const idx = i - offset;
    if ((val >= Q && val > 1.75 * s + 64) || (val >= Y && val > 8 * idx)) o = q;
    else s = val + 1;
  }
  nums.length = start;
  return Math.ceil(s / Z) + o;
}

export function checkJsonObjectBudget(text: string, maxBudget: number): number | undefined {
  if (!JSON_START_RE.test(text)) return maxBudget < 0 ? undefined : 0;
  let total = 0;
  let depth = 0;
  const depths: number[] = [];
  const starts: number[] = [];
  const nums: number[] = [];
  for (let i = 0; i < text.length && total <= maxBudget; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 91 || ch === 123) {
      depth++;
    } else if (ch === 93 || ch === 125) {
      if (depths.at(-1) === depth) {
        depths.pop();
        total += scoreNumericKeys(nums, starts.pop());
      }
      depth--;
    } else if (ch === 34) {
      const open = i;
      i = scanJsonStringEnd(text, open);
      const first = text.charCodeAt(open + 1);
      if ((isJsonDigit(first) || first === 92) && i - open <= 61 && isFollowedByColon(text, i)) {
        let val = 0;
        let digits = 0;
        for (let p = open + 1; p < i && digits >= 0; p++) {
          let code = text.charCodeAt(p);
          if (code === 92 && text.startsWith("\\u003", p)) {
            p += 5;
            code = text.charCodeAt(p);
          }
          digits = !isJsonDigit(code) || digits === 10 || (val === 0 && digits > 0) ? -1 : digits + 1;
          val = val * 10 + (code - 48);
        }
        if (digits > 0 && val < 4294967295) {
          if (depths.at(-1) !== depth) {
            depths.push(depth);
            starts.push(nums.length);
          }
          nums.push(val);
        }
      }
    }
  }
  if (total > maxBudget) return undefined;
  while (starts.length > 0) total += scoreNumericKeys(nums, starts.pop());
  return total > maxBudget ? undefined : total;
}

export function checkJsonDepth(text: string, maxDepth: number): boolean {
  if (!JSON_START_RE.test(text)) return true;
  let opens = 0;
  for (const ch of ["[", "{"]) {
    let idx = text.indexOf(ch);
    while (idx !== -1 && opens <= maxDepth) {
      opens++;
      idx = text.indexOf(ch, idx + 1);
    }
  }
  if (opens <= maxDepth) return true;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 91 || ch === 123) {
      if (++depth > maxDepth) return false;
    } else if (ch === 93 || ch === 125) {
      depth--;
    } else if (ch === 34) {
      i = scanJsonStringEnd(text, i);
    }
  }
  return true;
}

// --- Structured Codec ---

export interface CodecConfig {
  mostItems: number;
  mostDepth: number;
  mostDigits: number;
  mostChars: number;
  kindOf: (value: object) => string | undefined;
  hides: (value: object) => boolean;
  jsonTextOf: (value: object) => string | undefined;
  shownStack: (stack: string) => string;
  parseJsonText: (text: string) => unknown;
}

function putOwn(target: object, key: string | number, value: unknown, enumerable = true): void {
  defineProperty(target, key, {
    value,
    writable: true,
    enumerable,
    configurable: true,
  });
}

function ownValue(target: object, key: string | number): unknown {
  const desc = getOwnPropertyDescriptor(target, key);
  return desc !== undefined && "value" in desc ? desc.value : undefined;
}

function canCall(fn: (...args: any[]) => unknown, self: unknown): boolean {
  try {
    apply(fn, self, []);
    return true;
  } catch {
    return false;
  }
}

function hasAnyProp(obj: object): boolean {
  for (const k in obj) {
    if (getOwnPropertyDescriptor(obj, k) !== undefined) return true;
  }
  return false;
}

function hasConversionProp(obj: object): boolean {
  for (let i = 0; i < CONVERSIONS.length; i++) {
    if (getOwnPropertyDescriptor(obj, CONVERSIONS[i]!) !== undefined) return true;
  }
  return false;
}

function isBoxedPrimitive(obj: object): boolean {
  if (hasConversionProp(obj) && canCall(numberValue, obj)) return true;
  return getOwnPropertyDescriptor(obj, "length") !== undefined
    ? canCall(stringValue, obj)
    : !hasAnyProp(obj) && BOXED_VALUES.some((fn) => canCall(fn, obj));
}

function isPlainNumber(n: number): boolean {
  return n - n === 0 && (n !== 0 || 1 / n > 0);
}

function encodeNumber(n: number): number | { $: "n"; v: string } {
  return isPlainNumber(n) ? n : { $: "n", v: n === 0 ? "-0" : String(n) };
}

function failType(msg: string): never {
  throw new Builtin.TypeError(msg);
}

function cloneWithLongSlots(value: any, objKeys?: string[]): any {
  const out: any = objKeys === undefined ? [] : { __proto__: null };
  const len = (objKeys ?? value).length;
  for (let i = 0; i < len; i++) {
    const k = objKeys === undefined ? i : objKeys[i]!;
    out[k] = value[k];
  }
  return out;
}

export function withoutLong(value: unknown, long: string[]): unknown {
  if (typeof value === "string") {
    if (value.length < LONG_STRING_THRESHOLD && value !== LONG_SENTINEL) return value;
    long[long.length] = value;
    return LONG_SENTINEL;
  }
  if (value === null || typeof value !== "object") return value;
  const objKeys = isArray(value) ? undefined : keys(value);
  const len = (objKeys ?? (value as unknown[])).length;
  let copy: any;
  for (let i = 0; i < len; i++) {
    const k = objKeys === undefined ? i : objKeys[i]!;
    const before = long.length;
    const child = withoutLong((value as any)[k], long);
    if (long.length > before) {
      copy ??= cloneWithLongSlots(value, objKeys);
      copy[k] = child;
    }
  }
  return copy ?? value;
}

export function withLong(value: unknown, long: string[]): unknown {
  let index = 0;
  const walk = (container: any) => {
    const objKeys = isArray(container) ? undefined : keys(container);
    const len = (objKeys ?? container).length;
    for (let i = 0; i < len; i++) {
      const k = objKeys === undefined ? i : objKeys[i]!;
      const item = container[k];
      if (item === LONG_SENTINEL) {
        const str = long[index++];
        if (typeof str !== "string") failType("not text");
        container[k] = str;
      } else if (item !== null && typeof item === "object") {
        walk(item);
      }
    }
  };
  const wrapper = { data: value };
  walk(wrapper);
  if (index !== long.length) failType("not its long strings");
  return wrapper.data;
}

export function charsOf(text: string, long: string[]): number {
  let total = text.length;
  for (let i = 0; i < long.length; i++) {
    const s = long[i];
    total += typeof s === "string" ? s.length : Number.NaN;
  }
  return total;
}

export function createCodec(config: CodecConfig) {
  const { mostItems, mostDepth, mostDigits, mostChars, kindOf, hides } = config;
  const tooLong = new Builtin.TypeError(
    "REPL: the call was not made, because its arguments are too large. Pass less, or write the data to a file.",
  );
  const capped = (n: number) => (n < mostItems ? n : mostItems);

  const readsQuietly = (value: object, key: string): boolean => {
    let hop: object | null = value;
    for (let hops = 0; hops < MOST_PROTOTYPES; hops++) {
      if (hop === null || ERROR_NAMES.has(hop)) return true;
      if (hides(hop)) return false;
      const found = getOwnPropertyDescriptor(hop, key);
      if (found !== undefined) {
        const kind = found.value === null ? "null" : typeof found.value;
        return "value" in found && kind !== "object" && kind !== "function";
      }
      hop = getPrototypeOf(hop);
    }
    return false;
  };

  const namesOf = (obj: object): string[] => {
    const len = ownValue(obj, "length");
    if (typeof len !== "number" || len <= mostItems || !canCall(stringValue, obj)) {
      return keys(obj);
    }
    const list: string[] = [];
    for (let i = 0; i < mostItems; i++) list[i] = String(i);
    return list;
  };

  const isPlainKind = (obj: object): boolean => kindOf(obj) === undefined && !isBoxedPrimitive(obj);

  const isPlain = (root: unknown): boolean => {
    const seen = new Builtin.Set<object>();
    let budget = mostChars;
    const checkProp = (obj: object, key: string | number, depth: number): boolean => {
      const desc = getOwnPropertyDescriptor(obj, key);
      return desc !== undefined && "value" in desc && visit(desc.value, depth);
    };
    const visit = (val: unknown, depth: number): boolean => {
      if (typeof val === "string") return (budget -= val.length) >= 0;
      if (typeof val === "boolean" || val === null) return true;
      if (typeof val === "number") return isPlainNumber(val);
      if (
        typeof val !== "object" ||
        depth > mostDepth ||
        hides(val) ||
        seen.has(val) ||
        getOwnPropertyDescriptor(val, "toJSON") !== undefined
      ) {
        return false;
      }
      seen.add(val);
      const proto = getPrototypeOf(val);
      if (isArray(val)) {
        if (proto !== arrayPrototype || val.length > mostItems) return false;
        for (let i = 0; i < val.length; i++) {
          if (!checkProp(val, i, depth + 1)) return false;
        }
        return true;
      }
      if (proto !== objectPrototype || !isPlainKind(val)) return false;
      const k = keys(val);
      for (let i = 0; i < k.length; i++) {
        if ((budget -= k[i]!.length) < 0 || !checkProp(val, k[i]!, depth + 1)) return false;
      }
      return true;
    };
    return visit(root, 0);
  };

  const treeOf = (
    root: unknown,
    strictCallBounds = false,
    inPlace?: (holder: object, name: string, member: unknown) => unknown,
  ): unknown => {
    const seen = new Builtin.Map<object, number>();
    const uncopiableSet = new Builtin.Set<string>();
    let charBudget = mostChars;
    let digitBudget = mostDigits;
    let capRejection: unknown;

    const failWith = (err: unknown): never => {
      capRejection = err;
      throw err;
    };
    const spendString = (s: string): string => {
      charBudget -= typeof s === "string" ? s.length : 0;
      if (charBudget < 0) failWith(tooLong);
      return s;
    };
    const spendItems = (count: number) => {
      charBudget -= 2 * capped(count);
      if (charBudget < 0) failWith(tooLong);
    };
    const copyBytes = (buf: ArrayBufferLike, byteOffset: number, byteLen: number): number[] => {
      spendItems(byteLen);
      const view = new Builtin.Uint8Array(buf, byteOffset, capped(byteLen));
      const arr: number[] = [];
      for (let i = 0; i < capped(byteLen); i++) arr[i] = view[i]!;
      return arr;
    };
    const isRealEntry = (encoded: unknown, raw: unknown): boolean =>
      encoded === UNDEFINED_NODE ? raw === undefined : encoded === raw || !uncopiableSet.has(encoded as string);

    const encodeError = (err: object, depth: number) => {
      const readField = (key: string): string | null => {
        const val = ownValue(err, key);
        const t = typeof val;
        return t === "string" || t === "number" || t === "boolean" || t === "bigint"
          ? spendString(String(val))
          : null;
      };
      const isQuiet = readsQuietly(err, "name") && readsQuietly(err, "message");
      const props = isQuiet ? ownKeys(err) : keys(err);
      const extra: [string, unknown, boolean][] = [];
      for (let i = 0; i < capped(props.length); i++) {
        const prop = props[i];
        if (
          typeof prop !== "string" ||
          ERROR_KEYS_NOT_COPIED.has(prop) ||
          (!isQuiet && STACK_KEYS.has(prop))
        ) {
          continue;
        }
        const desc = getOwnPropertyDescriptor(err, prop);
        if (desc === undefined || !("value" in desc)) continue;
        const encoded = encodeVal(desc.value, depth + 1);
        if (isRealEntry(encoded, desc.value)) {
          extra.push([spendString(prop), encoded, desc.enumerable === true]);
        }
      }
      const stack = isQuiet ? readField("stack") : null;
      return {
        $: "e",
        c: ERROR_NAMES.get(getPrototypeOf(err)) ?? null,
        m: readField("message") ?? "",
        n: readField("name"),
        s: stack === null ? null : config.shownStack(stack),
        v: extra,
      };
    };

    const encodeTypedObject = (obj: any, kind: string, depth: number) => {
      switch (kind) {
        case "typed": {
          const len = apply(typedLength, obj, []) as number;
          spendItems(len);
          const items: unknown[] = [];
          for (let i = 0; i < capped(len); i++) {
            const v = obj[i];
            items[i] = typeof v === "bigint" ? String(v) : encodeNumber(v);
          }
          return { $: "t", c: apply(typedName, obj, []), v: items, n: len };
        }
        case "view": {
          const len = apply(viewLength, obj, []) as number;
          const buf = apply(viewBuffer, obj, []) as ArrayBufferLike;
          const off = apply(viewOffset, obj, []) as number;
          return { $: "dv", v: copyBytes(buf, off, len), n: len };
        }
        case "buffer": {
          const len = apply(bufferLength, obj, []) as number;
          return { $: "ab", v: copyBytes(obj, 0, len), n: len };
        }
        case "regexp": {
          let flags = "";
          for (const [flag, getter] of FLAGS) flags += apply(getter, obj, []) ? flag : "";
          const lastIdx = ownValue(obj, "lastIndex");
          return {
            $: "re",
            s: spendString(apply(regexpSource, obj, []) as string),
            f: flags,
            l: typeof lastIdx === "number" ? encodeNumber(lastIdx) : 0,
          };
        }
        case "date":
          return { $: "d", v: encodeNumber(apply(getTime, obj, []) as number) };
        case "weakmap":
          return { $: "wm" };
        case "weakset":
          return { $: "ws" };
        case "map": {
          const entries: [unknown, unknown][] = [];
          apply(mapForEach, obj, [
            (val: unknown, key: unknown) => {
              if (entries.length < mostItems) entries.push([key, val]);
            },
          ]);
          const out: [unknown, unknown][] = [];
          for (const [k, v] of entries) {
            const ek = encodeVal(k, depth + 1);
            if (isRealEntry(ek, k)) out.push([ek, encodeVal(v, depth + 1)]);
          }
          return { $: "m", v: out, n: apply(mapSize, obj, []) };
        }
        case "set": {
          const items: unknown[] = [];
          apply(setForEach, obj, [
            (val: unknown) => {
              if (items.length < mostItems) items.push(val);
            },
          ]);
          const out: unknown[] = [];
          for (const item of items) {
            const ev = encodeVal(item, depth + 1);
            if (isRealEntry(ev, item)) out.push(ev);
          }
          return { $: "s", v: out, n: apply(setSize, obj, []) };
        }
        case "error":
          return encodeError(obj, depth);
        case "promise":
          return failType("a promise has no node");
      }
    };

    const encodeVal = (val: unknown, depth: number): unknown => {
      switch (typeof val) {
        case "string":
          return spendString(val);
        case "boolean":
          return val;
        case "number":
          return encodeNumber(val);
        case "undefined":
        case "function":
          return UNDEFINED_NODE;
        case "bigint": {
          const digits = spendString(String(val));
          digitBudget -= digits.length;
          if (strictCallBounds && digitBudget < 0) {
            failWith(
              new Builtin.TypeError(
                `REPL: the call was not made, because its BigInts have over ${mostDigits} digits together. Pass them as text.`,
              ),
            );
          }
          return { $: "b", v: digits };
        }
        case "symbol":
          return { $: "y", v: spendString(val.description ?? (null as any)) };
        case "object":
          return val === null ? null : encodeObject(val, depth);
      }
    };

    const encodeObject = (obj: object, depth: number): unknown => {
      const jt = config.jsonTextOf(obj);
      if (jt !== undefined) return { $: "j", t: jt };
      if (strictCallBounds && depth > mostDepth) {
        failWith(
          new Builtin.TypeError(
            `REPL: the call was not made, because an argument nests more than ${mostDepth} levels deep. Pass a flatter value.`,
          ),
        );
      }
      if (hides(obj) || depth > mostDepth) return UNDEFINED_NODE;
      const existingId = seen.get(obj);
      if (existingId !== undefined) return { $: "r", i: existingId };
      const kind = isArray(obj) ? undefined : kindOf(obj);
      if (kind === "promise") return "[a promise that was not awaited: add await to get its value]";
      const id = seen.size;
      seen.set(obj, id);
      if (kind !== undefined) {
        try {
          return { ...(encodeTypedObject(obj, kind, depth) as object), i: id };
        } catch {
          if (capRejection !== undefined) throw capRejection;
          seen.forEach((vId, kObj) => {
            if (vId >= id) seen.delete(kObj);
          });
          const fallback = `[${KIND_WORDS[kind] ?? "a value"} that could not be copied out of the script]`;
          uncopiableSet.add(fallback);
          return fallback;
        }
      }
      const out: unknown[] = [];
      if (isArray(obj)) {
        const len = obj.length;
        spendItems(len);
        for (let i = 0; i < capped(len); i++) {
          out[i] = encodeVal(ownValue(obj, i), depth + 1);
        }
        return { $: "a", i: id, v: out, n: len };
      }
      for (const k of namesOf(obj)) {
        const member = ownValue(obj, k);
        out.push(spendString(k), encodeVal(inPlace ? inPlace(obj, k, member) : member, depth + 1));
      }
      return { $: "o", i: id, v: out };
    };

    return encodeVal(root, 0);
  };

  const readTree = (node: unknown): unknown => {
    const refs = new Builtin.Map<number, unknown>();
    let digitBudget = mostDigits;

    const assertList = (v: unknown): unknown[] =>
      isArray(v) ? v : failType("not a list");
    const assertCount = (v: unknown): number =>
      typeof v === "number" && v >= 0 && v % 1 === 0 && v <= Number.MAX_SAFE_INTEGER
        ? v
        : failType("not a count");
    const assertText = (v: unknown, maxLen = Number.POSITIVE_INFINITY): string =>
      typeof v === "string" && v.length <= maxLen ? v : failType("not text");

    const remember = (entry: { i: number }, val: unknown) => {
      refs.set(entry.i, val);
      return val;
    };
    const rememberTruncated = (entry: { i: number; n: number }, val: object) => {
      if (assertCount(entry.n) > mostItems) putOwn(val, "truncatedFrom", entry.n);
      return remember(entry, val);
    };
    const decodeBuffer = (entry: { v: unknown }): ArrayBuffer => {
      const bytes = assertList(entry.v) as number[];
      const arr = new Builtin.Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) arr[i] = bytes[i]!;
      return arr.buffer;
    };
    const decodeError = (entry: any): Error => {
      const ctorName = ERRORS.has(entry.c) ? entry.c : "Error";
      const Ctor = ERRORS.get(ctorName);
      const message = assertText(entry.m);
      const err: Error =
        ctorName === "AggregateError"
          ? new Ctor([], message)
          : ctorName === "SuppressedError"
            ? new Ctor(undefined, undefined, message)
            : new Ctor(message);
      if (typeof entry.n === "string" && entry.n !== ctorName) {
        putOwn(err, "name", entry.n, false);
      }
      putOwn(err, "stack", typeof entry.s === "string" ? entry.s : undefined, false);
      ownKeys(err);
      remember(entry, err);
      for (const pair of assertList(entry.v)) {
        const [k, v, enumFlag] = assertList(pair);
        const keyStr = assertText(k);
        if (!ERROR_KEYS_NOT_COPIED.has(keyStr)) {
          putOwn(err, keyStr, read(v), enumFlag === true);
        }
      }
      return err;
    };

    const read = (val: unknown): unknown => {
      if (val === null || typeof val !== "object") return val;
      const entry = val as any;
      switch (entry.$) {
        case "u":
          return undefined;
        case "n":
          return entry.v === "-0" ? -0 : +assertText(entry.v);
        case "b": {
          const digits = assertText(entry.v);
          digitBudget -= digits.length;
          return digitBudget < 0
            ? `[a BigInt left out: the BigInts here have over ${mostDigits} digits together]`
            : BigInt(digits);
        }
        case "y":
          return Symbol(typeof entry.v === "string" ? entry.v : undefined);
        case "r":
          return refs.get(entry.i);
        case "j":
          return config.parseJsonText(assertText(entry.t));
        case "o": {
          const obj = remember(entry, {}) as Record<string, unknown>;
          const list = assertList(entry.v);
          for (let i = 0; i + 1 < list.length; i += 2) {
            putOwn(obj, assertText(list[i]), read(list[i + 1]));
          }
          return obj;
        }
        case "a": {
          const arr = remember(entry, []) as unknown[];
          const list = assertList(entry.v);
          if (capped(assertCount(entry.n)) !== list.length) failType("not its length");
          for (let i = 0; i < list.length; i++) arr[i] = read(list[i]);
          arr.length = entry.n;
          return arr;
        }
        case "t": {
          const Ctor = TYPED.get(assertText(entry.c)) ?? failType("not a typed array");
          const list = assertList(entry.v);
          const arr = new Ctor(list.length);
          const isBig = entry.c === "BigInt64Array" || entry.c === "BigUint64Array";
          for (let i = 0; i < list.length; i++) {
            arr[i] = isBig ? BigInt(assertText(list[i], 21)) : read(list[i]);
          }
          return rememberTruncated(entry, arr);
        }
        case "dv":
          return rememberTruncated(entry, new Builtin.DataView(decodeBuffer(entry)));
        case "ab":
          return rememberTruncated(entry, decodeBuffer(entry));
        case "re": {
          const re = new Builtin.RegExp(assertText(entry.s), assertText(entry.f));
          re.lastIndex = read(entry.l) as number;
          return remember(entry, re);
        }
        case "d":
          return remember(entry, new Builtin.Date(read(entry.v) as number));
        case "wm":
          return remember(entry, new Builtin.WeakMap());
        case "ws":
          return remember(entry, new Builtin.WeakSet());
        case "m": {
          const map = rememberTruncated(entry, new Builtin.Map()) as Map<unknown, unknown>;
          for (const pair of assertList(entry.v)) {
            const [k, v] = assertList(pair);
            map.set(read(k), read(v));
          }
          return map;
        }
        case "s": {
          const set = rememberTruncated(entry, new Builtin.Set()) as Set<unknown>;
          for (const item of assertList(entry.v)) set.add(read(item));
          return set;
        }
        case "e":
          return decodeError(entry);
        default:
          return failType("not a tag");
      }
    };
    return read(node);
  };

  return {
    isPlain,
    readsQuietly,
    namesOf,
    treeOf,
    readTree,
    tooLong,
    encode: (
      val: unknown,
      strictCallBounds = false,
      inPlace?: (holder: object, name: string, member: unknown) => unknown,
    ): { text: string; long: string[] } => {
      const long: string[] = [];
      const payload =
        typeof val === "string" || (!inPlace && isPlain(val))
          ? jsonStringify(withoutLong(val, long))
          : `~${jsonStringify(withoutLong(treeOf(val, strictCallBounds, inPlace), long))}`;
      return { text: payload, long };
    },
    decode: (text: string, long: string[]): unknown => {
      const isTree = text[0] === "~";
      const parsed = jsonParse(isTree ? text.slice(1) : text);
      const restored =
        long.length > 0 || text.includes(LONG_ALONE) ? withLong(parsed, long) : parsed;
      return isTree ? readTree(restored) : restored;
    },
  };
}

const HOST_KINDS: [string, (v: unknown) => boolean][] = [
  ["promise", types.isPromise],
  ["typed", types.isTypedArray],
  ["view", types.isDataView],
  ["buffer", types.isArrayBuffer],
  ["regexp", types.isRegExp],
  ["date", types.isDate],
  ["weakmap", types.isWeakMap],
  ["weakset", types.isWeakSet],
  ["map", types.isMap],
  ["set", types.isSet],
  ["error", types.isNativeError],
];

let cachedHostCodec: ReturnType<typeof createCodec> | undefined;

export function getHostCodec() {
  if (!cachedHostCodec) {
    cachedHostCodec = createCodec({
      mostItems: MAX_ARRAY_LENGTH,
      mostDepth: MAX_CODEC_DEPTH,
      mostDigits: MAX_BIGINT_DIGITS,
      mostChars: Number.POSITIVE_INFINITY,
      kindOf: (obj) =>
        Object.getPrototypeOf(obj) === Object.prototype
          ? undefined
          : HOST_KINDS.find(([, pred]) => pred(obj))?.[0],
      hides: isVmContextOrProxy,
      jsonTextOf: (obj) => getJsonPassthrough(obj),
      shownStack: (s) => s,
      parseJsonText: () => {
        throw new TypeError("only the host writes JSON text into a tree");
      },
    });
  }
  return cachedHostCodec;
}

export interface ReplyMeta {
  leftoverMs?: number;
  keepsBudget?: boolean;
  guardsLists?: boolean;
}

function formatReplyPrefix({ leftoverMs, keepsBudget, guardsLists }: ReplyMeta): string {
  return `{${leftoverMs === undefined ? "" : `"l":${leftoverMs},`}${keepsBudget ? '"k":true,' : ""}${guardsLists ? '"g":true,' : ""}`;
}

function encodeEnvelope(meta: ReplyMeta, key: string, value: unknown): { text: string; long: string[] } {
  const long: string[] = [];
  const serialized = jsonStringify(withoutLong(value, long));
  return {
    text: `${formatReplyPrefix(meta)}"${key}":${serialized}}`,
    long,
  };
}

export function encodeReply(
  value: unknown,
  meta: ReplyMeta = {},
): { text: string; long: string[] } {
  const effectiveMeta = isGuardedLists(value) ? { ...meta, guardsLists: true } : meta;
  if (value !== null && typeof value === "object") {
    const rawJson = getJsonPassthrough(value);
    if (rawJson !== undefined) {
      return {
        text: `${formatReplyPrefix(effectiveMeta)}"v":${rawJson}}`,
        long: [],
      };
    }
  }
  const codec = getHostCodec();
  return codec.isPlain(value)
    ? encodeEnvelope(effectiveMeta, "v", value)
    : encodeEnvelope(effectiveMeta, "x", codec.treeOf(value));
}

export interface FailurePayload {
  name?: string;
  message?: string;
  toolName?: string;
  error?: string;
  detailJson?: string;
}

export function encodeErrorReply(
  failure: FailurePayload,
  meta: ReplyMeta = {},
): { text: string; long: string[] } {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(failure)) {
    if (typeof v === "string") clean[k] = v;
  }
  return encodeEnvelope(meta, "e", clean);
}

export function decodeHostValue(text: string, long: string[] = []): unknown {
  if (typeof text !== "string") throw new TypeError("not text");
  const maxBytes = text === LONG_ALONE ? MAX_TEXT_CHARS : MAX_JSON_CHARS;
  if (
    !(
      long.length * LONG_ALONE.length <= text.length &&
      charsOf(text, long) <= maxBytes &&
      checkJsonDepth(text[0] === "~" ? text.slice(1) : text, MAX_SCAN_DEPTH)
    )
  ) {
    throw new TypeError("too long, or nested too deep");
  }
  return getHostCodec().decode(text, long);
}

export function decodeStringArray(text: string): string[] {
  if (text.length > MAX_JSON_CHARS || !checkJsonDepth(text, 1)) {
    throw new TypeError("too long, or nested too deep");
  }
  const parsed = jsonParse(text);
  if (!Array.isArray(parsed)) throw new TypeError("not a list");
  return parsed.filter((item): item is string => typeof item === "string");
}

// --- Tool input intake decoding (host side of createIntakeSanitizerScript) ---

export class UnwritableArgumentsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnwritableArgumentsError";
  }
}

const sanitizedInputSet = new WeakSet<object>();

export function isSanitizedToolInput(value: unknown): boolean {
  return typeof value === "object" && value !== null && sanitizedInputSet.has(value);
}

function classifySerializationReason(msg: string): string | undefined {
  if (/bigint/i.test(msg)) return "bigint";
  if (/cyclic/i.test(msg)) return "circular";
  return undefined;
}

function mapIntakeErrorReason(reason: string): string | undefined {
  switch (reason) {
    case INTAKE_ERRORS.longItems:
      return "too many items";
    case INTAKE_ERRORS.textChars:
      return "too large for a long list";
    case INTAKE_ERRORS.textObjects:
      return "too large";
    case INTAKE_ERRORS.textLevels:
    case `nesting deeper than ${MAX_LEAVE_DEPTH} levels is not supported`:
      return "too deep";
    default:
      return classifySerializationReason(reason);
  }
}

function formatIntakeRejection(toolName: string, because: string, rawMsg?: string): string {
  const prefix = `${toolName} was not called, because`;
  switch (because) {
    case "bigint":
      return `${prefix} its arguments contain a BigInt, which can't be written as JSON. Pass a number or a string instead, such as Number(n) or String(n).`;
    case "circular":
      return `${prefix} its arguments contain a circular reference, which can't be written as JSON. Copy the fields that the tool needs into a new object, and pass that.`;
    case "too deep":
      return `${prefix} its arguments are nested too deep to be written as JSON. Pass a flatter value.`;
    case "too large":
      return `${prefix} its arguments together are too large to be written as JSON. Pass less data in one call.`;
    case "too large for a long list":
      return `${prefix} its arguments are longer than ${INTAKE_LIMITS.textChars.toLocaleString("en-US")} characters as JSON, the limit when they have a list of over ${MAX_ARRAY_LENGTH.toLocaleString("en-US")} items. Send the items in several calls.`;
    case "too many items":
      return `${prefix} the typed arrays and the lists of over ${MAX_ARRAY_LENGTH.toLocaleString("en-US")} items in its arguments have more than ${INTAKE_LIMITS.longItems.toLocaleString("en-US")} items together. Send the items in several calls, or pass bytes as base64 text.`;
    default:
      return `${prefix} JSON.stringify threw "${rawMsg ?? because}" on its arguments. Pass only strings, numbers, booleans, null, arrays and plain objects.`;
  }
}

export function parseSanitizedToolInput(toolName: string, raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  let failureReason: string;
  if (raw.length > INTAKE_LIMITS.textChars) {
    failureReason = INTAKE_ERRORS.textChars;
  } else if (raw.startsWith(INTAKE_REFUSAL_PREFIX)) {
    failureReason = raw.slice(INTAKE_REFUSAL_PREFIX.length);
  } else if (!checkJsonDepth(raw, INTAKE_LIMITS.textLevels)) {
    failureReason = INTAKE_ERRORS.textLevels;
  } else if (checkJsonObjectBudget(raw, OBJECT_SCAN_BUDGET) === undefined) {
    failureReason = INTAKE_ERRORS.textObjects;
  } else {
    try {
      const parsed = jsonParse(raw, (k, v) => (k === "__proto__" ? undefined : v));
      if (typeof parsed === "object" && parsed !== null) sanitizedInputSet.add(parsed);
      return parsed;
    } catch (err) {
      failureReason = err instanceof Error ? err.message : String(err);
    }
  }
  const mapped = mapIntakeErrorReason(failureReason);
  const preview = failureReason.length > 200 ? `${failureReason.slice(0, 200)}…` : failureReason;
  throw new UnwritableArgumentsError(
    mapped === undefined
      ? `${toolName} was not called, because its arguments could not be copied (${preview}). Pass only strings, numbers, booleans, null, arrays and plain objects.`
      : formatIntakeRejection(toolName, mapped, failureReason),
  );
}
