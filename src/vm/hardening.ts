import { types } from "node:util";
import * as vm from "node:vm";

export const MAX_ARRAY_LENGTH = 4096;
export const MAX_ENTER_DEPTH = 100_000;
export const MAX_LEAVE_DEPTH = 28_000;

export const INTAKE_LIMITS = {
  longItems: 200_000,
  textChars: 16_777_216,
  textLevels: 2000,
  textObjects: 1_000_000,
} as const;

export const INTAKE_REFUSAL_PREFIX = "!";

export const INTAKE_ERRORS = {
  longItems: "too many items in long lists",
  textChars: "too much text",
  textLevels: "text nests too deep",
  textObjects: "text has too many lists and objects",
} as const;

const ENTER_DEPTH_MSG = `nesting deeper than ${MAX_ENTER_DEPTH} levels is not supported`;
const LEAVE_DEPTH_MSG = `nesting deeper than ${MAX_LEAVE_DEPTH} levels is not supported`;
const STACK_OUT_MSG = "the stack ran out while copying a value across the VM boundary";
const STACK_OVERFLOW_MESSAGES = [
  "Maximum call stack size exceeded.",
  "Maximum call stack size exceeded",
] as const;

const { isProxy } = types;
const { add: setAdd, has: setHas } = WeakSet.prototype;
const { apply } = Reflect;

const trackedContexts = new WeakSet<object>();

/**
 * Create a hardened node:vm context and register both the context object and
 * its realm `this` global so `isVmContextOrProxy` recognizes them.
 */
export function createSafeContext(
  sandbox: vm.Context = Object.create(null),
  options?: vm.CreateContextOptions,
): vm.Context {
  const ctx = vm.createContext(sandbox, options);
  let realmGlobal: unknown;
  try {
    realmGlobal = vm.runInContext("this", ctx);
  } catch (err) {
    if (!(err instanceof EvalError)) throw err;
    realmGlobal = undefined;
  }
  apply(setAdd, trackedContexts, [ctx]);
  if (realmGlobal !== undefined && realmGlobal !== null && typeof realmGlobal === "object") {
    apply(setAdd, trackedContexts, [realmGlobal]);
  }
  return ctx;
}

/**
 * Returns true for Proxies, tracked VM contexts/globals, or any vm.isContext object.
 */
export function isVmContextOrProxy(value: unknown): boolean {
  if (isProxy(value) || (typeof value === "object" && value !== null && apply(setHas, trackedContexts, [value]))) {
    return true;
  }
  return typeof value === "object" && value !== null && vm.isContext(value);
}

/**
 * SES-style intrinsic hardening script executed inside a VM realm before any
 * user/model code runs. Locks Error.prepareStackTrace, deletes escape globals,
 * enables override-mistake setters, and freezes intrinsics and iterator chains.
 */
export function hardenVMIntrinsicsScript(shownStackExpr = "s"): string {
  return `(() => {
    Object.defineProperty(Error, 'prepareStackTrace', {
      value: (err) => { const s = err.stack; return typeof s === 'string' ? ${shownStackExpr} : '' },
      writable: false, configurable: false,
    });
    for (const g of ['ShadowRealm', 'WebAssembly', 'FinalizationRegistry',
                     'WeakRef', 'Atomics', 'SharedArrayBuffer',
                     'queueMicrotask',
                     '$vm', 'gc', 'edenGC', 'fullGC', 'print', 'readFile',
                     'Loader']) {
      delete globalThis[g];
    }
    delete Function.prototype.arguments;
    delete Function.prototype.caller;
    function enableOverride(proto, key) {
      const d = Object.getOwnPropertyDescriptor(proto, key);
      if (!d || 'get' in d) return;
      const v = d.value;
      Object.defineProperty(proto, key, {
        get() { return v },
        set(nv) {
          'use strict';
          if (this === proto || (typeof this !== 'object' && typeof this !== 'function')) return;
          Object.defineProperty(this, key, { value: nv, writable: true, enumerable: true, configurable: true });
        },
        enumerable: d.enumerable, configurable: true,
      });
    }
    {
      const { apply, defineProperty, getOwnPropertyDescriptor } = Reflect;
      const standInFor = builtin => {
        const { standIn } = {
          standIn() { 'use strict'; const result = apply(builtin, this, arguments); return result },
        };
        for (const k of ['length', 'name']) defineProperty(standIn, k, getOwnPropertyDescriptor(builtin, k));
        return standIn;
      };
      for (const [proto, keys] of [
        [RegExp.prototype, ['test', Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search, Symbol.split]],
        [globalThis.Iterator?.prototype ?? {}, ['forEach', 'toArray', 'constructor', Symbol.toStringTag]],
      ]) for (const k of keys) {
        const d = Object.getOwnPropertyDescriptor(proto, k);
        const part = d?.set ? 'set' : 'value';
        if (typeof d?.[part] !== 'function') continue;
        Object.defineProperty(proto, k, { [part]: standInFor(d[part]) });
      }
    }
    const errorCtors = [Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateError, globalThis.SuppressedError].filter(Boolean);
    const errorProtos = errorCtors.map(C => C.prototype);
    for (const [proto, keys] of [
      [Object.prototype, Object.getOwnPropertyNames(Object.prototype)],
      [Function.prototype, ['toString', 'constructor', 'name', 'length']],
      [Array.prototype, ['toString', 'constructor']],
      [Date.prototype, ['toString', 'toLocaleString', 'valueOf', 'constructor']],
      ...errorProtos.map(p => [p, ['name', 'message', 'toString', 'constructor']]),
    ]) for (const k of keys) enableOverride(proto, k);
    for (const C of [Promise, Object, Array, Function, globalThis.Iterator,
                     Map, Set, WeakMap, WeakSet,
                     String, Number, Boolean, Symbol, BigInt,
                     Date, RegExp, ArrayBuffer, DataView,
                     ...errorCtors,
                     typeof URL !== 'undefined' ? URL : undefined,
                    ].filter(Boolean)) {
      Object.freeze(C);
      Object.freeze(C.prototype);
    }
    for (const C of [Object.getPrototypeOf(Int8Array),
                     Int8Array, Uint8Array, Uint8ClampedArray,
                     Int16Array, Uint16Array, Int32Array, Uint32Array,
                     globalThis.Float16Array, Float32Array, Float64Array,
                     BigInt64Array, BigUint64Array].filter(Boolean)) {
      Object.freeze(C);
      Object.freeze(C.prototype);
    }
    for (const f of [async()=>{}, function*(){}, async function*(){}]) {
      Object.freeze(f.constructor);
      Object.freeze(f.constructor.prototype);
    }
    for (const C of [globalThis.DisposableStack, globalThis.AsyncDisposableStack,
                     globalThis.Intl].filter(Boolean)) {
      Object.freeze(C);
      if (C.prototype) Object.freeze(C.prototype);
    }
    for (const ns of [JSON, Math, Reflect, Proxy]) Object.freeze(ns);
    Object.defineProperty(globalThis, 'then', {
      value: undefined, writable: false, configurable: false,
    });
    Object.defineProperty(globalThis, 'Error', {
      value: Error, writable: false, enumerable: false, configurable: false,
    });
    if (typeof Intl !== 'undefined') {
      for (const k of Object.getOwnPropertyNames(Intl)) {
        const C = Intl[k];
        if (typeof C === 'function') {
          Object.freeze(C);
          if (C.prototype) Object.freeze(C.prototype);
        }
      }
    }
    for (const it of [
      [][Symbol.iterator](),
      ''[Symbol.iterator](),
      new Map()[Symbol.iterator](),
      new Set()[Symbol.iterator](),
      'a'.matchAll(/a/g),
      ...(typeof Iterator !== 'undefined' && Iterator.from ? [
        [].values().map(x=>x),
        Iterator.from({next:()=>({done:true})}),
      ] : []),
      (function*(){})(),
      (async function*(){})(),
      ...(typeof Intl !== 'undefined' && Intl.Segmenter ? (s => [s, s[Symbol.iterator]()])(new Intl.Segmenter().segment('a')) : []),
    ]) {
      for (let p = Object.getPrototypeOf(it); p; p = Object.getPrototypeOf(p)) {
        Object.freeze(p);
      }
    }
    const freezeChain = o => {
      for (let p = o; p && !Object.isFrozen(p); p = Object.getPrototypeOf(p)) Object.freeze(p);
    };
    const freezeHeldBy = holder => {
      for (const k of Object.getOwnPropertyNames(holder)) {
        const { value } = Object.getOwnPropertyDescriptor(holder, k);
        if (!(value instanceof Object) || value === globalThis) continue;
        if (typeof value === 'function' && !value.prototype) continue;
        freezeChain(value);
        freezeChain(value.prototype);
        if (holder === globalThis && typeof value === 'object') freezeHeldBy(value);
      }
    };
    freezeHeldBy(globalThis);
    })()`;
}

function buildCopyBody(opts: {
  arrayLengthCap: number | undefined;
  isLeaving: boolean;
  isListSeenFirst: boolean;
  longItemsCap?: number;
  protoKey: string;
}): string {
  const { arrayLengthCap, isLeaving, isListSeenFirst, longItemsCap, protoKey } = opts;
  const lenGuard =
    arrayLengthCap === undefined
      ? ""
      : `if (len > ${arrayLengthCap}) {
          throw capErr('array length ' + len + ' exceeds the maximum of ${arrayLengthCap} supported across the VM boundary')
        }`;
  const [roomDecl, longListCheck, typedCheck] =
    longItemsCap === undefined
      ? ["", "", ""]
      : [
          `let room = ${longItemsCap}
           const take = (n) => { if ((room -= n) < 0) throw capErr('${INTAKE_ERRORS.longItems}') }`,
          `if (len > ${MAX_ARRAY_LENGTH}) { take(len); found.hasLongList = true }`,
          `if (_isView(v) && _apply(_typedName, v, []) !== undefined) take(_apply(_typedLength, v, []))`,
        ];

  return `
      const _WeakMap = WeakMap, _WeakSet = WeakSet, _isArray = Array.isArray,
            _keys = Object.keys, _defineProperty = Object.defineProperty,
            _Error = Error, _isSafeInteger = Number.isSafeInteger,
            _isError = typeof Error.isError === 'function' ? Error.isError : null,
            _ownDescriptor = Object.getOwnPropertyDescriptor
      const _capSet = new _WeakSet()
      function capErr(msg) {
        const e = new _Error(msg)
        _capSet.add(e)
        return e
      }
      function isCap(e) {
        try { return _capSet.has(e) } catch { return false }
      }
      function isStackEnd(e) {
        if (_isError === null || !_isError(e)) return false
        const said = _ownDescriptor(e, 'message')
        return said !== undefined && (said.value === '${STACK_OVERFLOW_MESSAGES[0]}' || said.value === '${STACK_OVERFLOW_MESSAGES[1]}')
      }
      function lost(e) {
        if (isCap(e)) throw e
        if (isStackEnd(e)) throw capErr('${STACK_OUT_MSG}')
      }
      function checkedLength(v) {
        let len
        try { len = v.length } catch (e) {
          lost(e)
          throw new _Error('unable to read array length across the VM boundary')
        }
        if (typeof len !== 'number' || !_isSafeInteger(len)) {
          throw capErr('array length is not a safe integer across the VM boundary')
        }
        ${lenGuard}
        return len
      }
      const copy = (rootVal, found) => {
        if (typeof rootVal === 'function') return undefined
        if (rootVal === null || typeof rootVal !== 'object') return rootVal
        const seen = new _WeakMap()
        let childKeys = null, childLength = 0
        ${roomDecl}
        function make(v, depth) {
          if (depth > ${isLeaving ? MAX_LEAVE_DEPTH : MAX_ENTER_DEPTH}) {
            throw capErr('${isLeaving ? LEAVE_DEPTH_MSG : ENTER_DEPTH_MSG}')
          }
          if (_isArray(v)) {
            ${isListSeenFirst ? "const out = []; seen.set(v, out)" : ""}
            const len = checkedLength(v)
            ${longListCheck}
            ${isListSeenFirst ? "" : "const out = []; seen.set(v, out)"}
            childKeys = null; childLength = len
            return out
          }
          const out = {}; seen.set(v, out)
          childLength = 0
          ${typedCheck}
          let ks; try { ks = _keys(v) } catch (e) { lost(e); return out }
          childKeys = ks; childLength = ks.length
          return out
        }
        const root = make(rootVal, 1)
        let src = rootVal, out = root, keys = childKeys, len = childLength, i = 0, depth = 1
        let own = null, below = null
        for (;;) {
          if (i >= len) {
            if (below === null) return root
            own = below; below = own.below
            src = own.src; out = own.out; keys = own.keys; len = own.len; i = own.i; depth = own.depth
            continue
          }
          const at = i++
          let down = null, made
          if (keys === null) {
            try {
              const vi = src[at]
              if (vi === null || typeof vi !== 'object') { out[at] = typeof vi === 'function' ? undefined : vi; continue }
              const hit = seen.get(vi)
              if (hit !== undefined) { out[at] = hit; continue }
              made = out[at] = make(vi, depth + 1)
              down = vi
            } catch (e) { lost(e); out[at] = undefined; continue }
          } else {
            const k = keys[at]
            ${protoKey === "carried" ? "" : "if (k === '__proto__') continue"}
            try {
              const vk = src[k]
              if (typeof vk === 'function') continue
              made = vk
              if (vk !== null && typeof vk === 'object') {
                const hit = seen.get(vk)
                if (hit !== undefined) made = hit
                else { made = make(vk, depth + 1); down = vk }
              }
              _defineProperty(out, k, { value: made, writable: true, enumerable: true, configurable: true })
            } catch (e) { lost(e); continue }
          }
          if (down === null || childLength === 0) continue
          if (own === null) own = { src, out, keys, len, i, depth, below }
          else own.i = i
          below = own; own = null
          src = down; out = made; keys = childKeys; len = childLength; i = 0; depth = depth + 1
        }
      }`;
}

/**
 * Generates the intake sanitizer function expression run inside the VM realm
 * before tool arguments cross to the host.
 */
export function createIntakeSanitizerScript(
  limits: {
    longItems: number;
    textChars: number;
    textLevels: number;
    textObjects: number;
  } = INTAKE_LIMITS,
): string {
  return `(() => {
      'use strict';
      const _stringify = JSON.stringify, _apply = Reflect.apply, _isView = ArrayBuffer.isView,
            _typed = Object.getPrototypeOf(Int8Array.prototype),
            _typedName = Object.getOwnPropertyDescriptor(_typed, Symbol.toStringTag).get,
            _typedLength = Object.getOwnPropertyDescriptor(_typed, 'length').get
      ${buildCopyBody({
        arrayLengthCap: undefined,
        isLeaving: true,
        isListSeenFirst: true,
        longItemsCap: limits.longItems,
        protoKey: "left-out",
      })}
      function textOf(made) {
        const levels = new _WeakMap()
        let left = ${limits.textChars}, objectsLeft = ${limits.textObjects}, itemsLeft = ${limits.longItems}
        const text = _stringify(made, function (key, value) {
          left -= 1 + (_isArray(this) ? 0 : key.length) + (typeof value === 'string' ? value.length : 1)
          if (left < 0) throw capErr('${INTAKE_ERRORS.textChars}')
          if (value !== null && typeof value === 'object') {
            if (--objectsLeft < 0) throw capErr('${INTAKE_ERRORS.textObjects}')
            if (_isArray(value) && value.length > ${MAX_ARRAY_LENGTH} && (itemsLeft -= value.length) < 0) throw capErr('${INTAKE_ERRORS.longItems}')
            const level = (levels.get(this) ?? 0) + 1
            if (level > ${limits.textLevels}) throw capErr('${INTAKE_ERRORS.textLevels}')
            levels.set(value, level)
          }
          return value
        })
        if (text.length > ${limits.textChars}) throw capErr('${INTAKE_ERRORS.textChars}')
        return text
      }
      return (v) => {
        try {
          const found = { __proto__: null, hasLongList: false }
          const made = copy(v, found)
          return typeof made === 'string' || found.hasLongList ? textOf(made) : made
        } catch (e) {
          return '${INTAKE_REFUSAL_PREFIX}' + _ownDescriptor(e, 'message').value
        }
      }
    })()`;
}

export function createGuardListsScript(): string {
  return `(() => {
  'use strict'
  const { apply } = Reflect, { defineProperty, hasOwn } = Object, { stringify } = JSON, { isArray } = Array
  const { slice, concat, includes, indexOf, lastIndexOf } = Array.prototype
  const textIncludes = String.prototype.includes, textSlice = String.prototype.slice
  const { exec } = RegExp.prototype, Refusal = TypeError
  const refuse = () => {
    throw new Refusal(
      "REPL: this value is a list, parsed from an MCP tool's text, and the script used it as text or searched it for punctuation that is inside an item. It may be outside data, so check it first. JSON.stringify(x) gives it as JSON, x.join(', ') joins its items, and [...x] is an ordinary list.",
    )
  }
  const copying = method => function (...args) { return guard(apply(method, this, args)) }
  const isInside = (list, sought) => {
    let is = false
    try {
      if (apply(textIncludes, stringify(list), [apply(textSlice, stringify(sought), [1, -1])])) {
        stringify(list, (key, value) => {
          is ||= apply(textIncludes, key, [sought]) || (typeof value === 'string' && apply(textIncludes, value, [sought]))
          return is ? undefined : value
        })
      }
      return is
    } catch {
      return true
    }
  }
  const searching = (method, missing) => function (...args) {
    const found = apply(method, this, args), sought = args[0]
    return found === missing && typeof sought === 'string' &&
      apply(exec, /^[\\s\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f]+$/, [sought]) !== null &&
      isInside(this, sought)
      ? refuse()
      : found
  }
  const members = [
    ['toString', refuse], ['toLocaleString', refuse],
    ['slice', copying(slice)], ['concat', copying(concat)],
    ['includes', searching(includes, false)],
    ['indexOf', searching(indexOf, -1)], ['lastIndexOf', searching(lastIndexOf, -1)],
  ]
  const guard = list => {
    for (let i = 0; i < members.length; i++) {
      defineProperty(list, members[i][0], { __proto__: null, value: members[i][1], writable: true, configurable: true })
    }
    return list
  }
  const names = ['body', 'content', 'data', 'message', 'output', 'result', 'stdout', 'text', 'value']
  const visit = (value, depth) => {
    if (value === null || typeof value !== 'object' || depth > 6) {
      return value
    }
    if (!isArray(value)) {
      for (let i = 0; i < names.length; i++) {
        if (hasOwn(value, names[i])) visit(value[names[i]], depth + 1)
      }
      return value
    }
    for (let i = 0; i < value.length; i++) {
      if (!isArray(value[i])) visit(value[i], depth + 1)
    }
    return guard(value)
  }
  return result => visit(result, 0)
})()`;
}

let cachedCopyHelper: { copy: (v: unknown) => unknown; lost: (e: unknown) => void } | undefined;

function getCopyHelper() {
  if (!cachedCopyHelper) {
    cachedCopyHelper = vm.runInThisContext(
      `(() => {
        'use strict';
        ${buildCopyBody({
          arrayLengthCap: MAX_ARRAY_LENGTH,
          isLeaving: true,
          isListSeenFirst: true,
          protoKey: "left-out",
        })}
        return { __proto__: null, copy, lost }
      })()`,
      { filename: "primitivizeDeep" },
    );
  }
  return cachedCopyHelper!;
}

/**
 * Deeply copies a VM value into plain host objects/arrays up to MAX_ARRAY_LENGTH and MAX_LEAVE_DEPTH.
 */
export function primitivizeDeep(value: unknown): unknown {
  return getCopyHelper().copy(value);
}

export const REJECT_IMPORT_SOURCE = `(() => {
  const msg = 'import() is not available in REPL code.'
  const err = Object.freeze({
    __proto__: null,
    name: 'Error',
    message: msg,
    stack: 'Error: ' + msg,
    toString: Object.freeze(() => 'Error: ' + msg),
  })
  return () => { throw err }
})()`;

let cachedRejectImport: (() => never) | undefined;

/**
 * Returns a hardened `importModuleDynamically` hook from a locked-down VM context.
 */
export function createRejectImportHook(): () => never {
  if (cachedRejectImport !== undefined) return cachedRejectImport;
  const ctx = createSafeContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const hook = vm.runInContext(REJECT_IMPORT_SOURCE, ctx) as () => never;
  vm.runInContext(hardenVMIntrinsicsScript("s"), ctx);
  cachedRejectImport = hook;
  return hook;
}

const trackedPromiseProtos = new WeakSet<object>();
const trackedRangeErrorProtos = new WeakSet<object>();
const trackedVmErrors = new WeakSet<object>();
const MAX_PROTO_HOPS = 4;
let rejectionFilterInstalled = false;
let rejectionNoteHandler: ((reason: string) => void) | undefined;

export function trackVmPromisePrototype(proto: unknown): void {
  if (typeof proto === "object" && proto !== null) {
    trackedPromiseProtos.add(proto);
  }
}

export function trackVmRangeErrorPrototype(proto: unknown): void {
  if (typeof proto === "object" && proto !== null) {
    trackedRangeErrorProtos.add(proto);
  }
}

export function trackVmErrorInstance(err: unknown): void {
  if (typeof err === "object" && err !== null) {
    trackedVmErrors.add(err);
  }
}

function isTrackedRangeError(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    !isVmContextOrProxy(reason) &&
    trackedRangeErrorProtos.has(Object.getPrototypeOf(reason))
  );
}

function isTrackedVmPromise(promise: unknown): boolean {
  let cur: unknown = promise;
  for (let i = 0; i <= MAX_PROTO_HOPS; i++) {
    if (typeof cur !== "object" || cur === null || isVmContextOrProxy(cur)) return false;
    if (trackedPromiseProtos.has(cur)) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

export function isTrackedVmRejection(reason: unknown, promise: unknown): string | undefined {
  if (typeof reason === "object" && reason !== null && trackedVmErrors.has(reason)) {
    return "REPL: swallowed an unhandled rejection (not exiting): the step budget, the wall clock or the memory limit stopped script code that nothing awaited";
  }
  if (isTrackedVmPromise(promise) || isTrackedRangeError(reason)) {
    return "REPL: swallowed an unhandled rejection (not exiting): a promise that a script left unread was rejected";
  }
  return undefined;
}

/**
 * Installs a process-level `unhandledRejection` filter that suppresses unhandled
 * rejections originating inside REPL VM contexts instead of crashing the host.
 */
export function installUnhandledRejectionFilter(onSwallowed?: (msg: string) => void): void {
  if (onSwallowed) rejectionNoteHandler = onSwallowed;
  if (rejectionFilterInstalled) return;
  rejectionFilterInstalled = true;
  process.on("unhandledRejection", (reason, promise) => {
    const msg = isTrackedVmRejection(reason, promise);
    if (msg !== undefined) {
      rejectionNoteHandler?.(msg);
    }
  });
}
