import { describe, expect, test } from "bun:test";
import {
  MAX_BIGINT_DIGITS,
  MAX_CODEC_DEPTH,
  createCodec,
  createReplSession,
  decodeHostValue,
  encodeReply,
  getHostCodec,
} from "../src/index.ts";

describe("structured cross-realm codec", () => {
  test("round-trips primitives, special numbers, BigInt, Symbol, circular refs", () => {
    const codec = getHostCodec();
    const circ: any = { name: "root" };
    circ.self = circ;
    const circArr: any[] = [1, 2];
    circArr.push(circArr);

    const input = {
      str: "hello",
      num: 42,
      negZero: -0,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      ninf: Number.NEGATIVE_INFINITY,
      bool: true,
      nil: null,
      undef: undefined,
      big: 123456789012345678901234567890n,
      sym: Symbol("my-sym"),
      circ,
      circArr,
    };

    const { text, long } = codec.encode(input);
    const out = codec.decode(text, long) as any;

    expect(out.str).toBe("hello");
    expect(out.num).toBe(42);
    expect(Object.is(out.negZero, -0)).toBe(true);
    expect(Number.isNaN(out.nan)).toBe(true);
    expect(out.inf).toBe(Number.POSITIVE_INFINITY);
    expect(out.ninf).toBe(Number.NEGATIVE_INFINITY);
    expect(out.bool).toBe(true);
    expect(out.nil).toBeNull();
    expect(out.undef).toBeUndefined();
    expect(out.big).toBe(123456789012345678901234567890n);
    expect(typeof out.sym).toBe("symbol");
    expect(out.sym.description).toBe("my-sym");
    expect(out.circ.self).toBe(out.circ);
    expect(out.circArr[2]).toBe(out.circArr);
  });

  test("round-trips TypedArrays, DataView, ArrayBuffer, RegExp, Date, Map, Set, Error", () => {
    const codec = getHostCodec();
    const re = /foo\d+/gi;
    re.lastIndex = 3;
    const dt = new Date(1_700_000_000_000);
    const err = new TypeError("bad arg");
    (err as any).code = "E_BAD";
    const dv = new DataView(new Uint8Array([10, 20, 30, 40]).buffer, 1, 2);

    const payload = {
      u8: new Uint8Array([1, 2, 3]),
      f64: new Float64Array([1.5, -2.5]),
      i64: new BigInt64Array([10n, -20n]),
      dv,
      ab: new Uint8Array([9, 8, 7]).buffer,
      re,
      dt,
      map: new Map<unknown, unknown>([
        ["a", 1],
        [42, "b"],
      ]),
      set: new Set(["x", "y"]),
      err,
    };

    const { text, long } = codec.encode(payload);
    const out = codec.decode(text, long) as any;

    expect(out.u8).toBeInstanceOf(Uint8Array);
    expect([...out.u8]).toEqual([1, 2, 3]);
    expect(out.f64).toBeInstanceOf(Float64Array);
    expect([...out.f64]).toEqual([1.5, -2.5]);
    expect(out.i64).toBeInstanceOf(BigInt64Array);
    expect([...out.i64]).toEqual([10n, -20n]);
    expect(out.dv).toBeInstanceOf(DataView);
    expect(out.dv.byteLength).toBe(2);
    expect(out.dv.getUint8(0)).toBe(20);
    expect(out.ab).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(out.ab)]).toEqual([9, 8, 7]);
    expect(out.re).toBeInstanceOf(RegExp);
    expect(out.re.source).toBe("foo\\d+");
    expect(out.re.flags).toBe("gi");
    expect(out.re.lastIndex).toBe(3);
    expect(out.dt).toBeInstanceOf(Date);
    expect(out.dt.getTime()).toBe(1_700_000_000_000);
    expect(out.map).toBeInstanceOf(Map);
    expect(out.map.get("a")).toBe(1);
    expect(out.map.get(42)).toBe("b");
    expect(out.set).toBeInstanceOf(Set);
    expect(out.set.has("x")).toBe(true);
    expect(out.err).toBeInstanceOf(TypeError);
    expect(out.err.message).toBe("bad arg");
    expect(out.err.code).toBe("E_BAD");
  });

  test("long strings (>= 64 chars) use side-channel array and round-trip via encodeReply/decodeHostValue", () => {
    const longStr = "x".repeat(200);
    const { text, long } = encodeReply({ msg: longStr, short: "ok" });
    expect(long).toEqual([longStr]);
    const parsed = JSON.parse(text);
    expect(parsed.v.msg).toBe("\x00");

    const codec = getHostCodec();
    const encoded = codec.encode({ msg: longStr });
    expect(encoded.long).toEqual([longStr]);
    expect(decodeHostValue(encoded.text, encoded.long)).toEqual({ msg: longStr });
  });

  test("enforces strict nesting depth and BigInt digit caps when strictCallBounds is true", () => {
    const codec = createCodec({
      mostItems: 4096,
      mostDepth: 5,
      mostDigits: 10,
      mostChars: 1_000_000,
      kindOf: () => undefined,
      hides: () => false,
      jsonTextOf: () => undefined,
      shownStack: (s) => s,
      parseJsonText: () => undefined,
    });

    let deep: any = 1;
    for (let i = 0; i < 8; i++) deep = { next: deep };
    expect(() => codec.encode(deep, true)).toThrow(/more than 5 levels deep/);

    expect(() => codec.encode({ n: 123456789012n }, true)).toThrow(
      /over 10 digits together/,
    );
  });

  test("VM boundary round-trips complex values end-to-end inside REPL", async () => {
    const session = createReplSession();
    try {
      const res = await session.eval(`
        const m = new Map([['k', new Set([1, 2, 3])]]);
        const d = new Date(1700000000000);
        const r = /abc/i;
        ({ m, d, r, negZero: -0, big: 99n });
      `);
      expect(res.error).toBeUndefined();
      const val = res.result as any;
      expect(val.m).toBeInstanceOf(Map);
      expect(val.m.get("k")).toBeInstanceOf(Set);
      expect(val.d).toBeInstanceOf(Date);
      expect(val.r).toBeInstanceOf(RegExp);
      expect(Object.is(val.negZero, -0)).toBe(true);
      expect(val.big).toBe(99n);
      expect(MAX_CODEC_DEPTH).toBe(2000);
      expect(MAX_BIGINT_DIGITS).toBe(1_000_000);
    } finally {
      session.close();
    }
  });

  test("readsQuietly avoids invoking getter/proxy Error fields and omits STACK_KEYS when not quiet", async () => {
    const codec = getHostCodec();
    let messageGetterCalled = 0;
    let nameGetterCalled = 0;
    let stackGetterCalled = 0;

    const sneakyErr = new Error("initial");
    Object.defineProperty(sneakyErr, "message", {
      get() {
        messageGetterCalled++;
        return "trap";
      },
      configurable: true,
    });
    Object.defineProperty(sneakyErr, "name", {
      get() {
        nameGetterCalled++;
        return "TrapError";
      },
      configurable: true,
    });
    Object.defineProperty(sneakyErr, "stack", {
      get() {
        stackGetterCalled++;
        return "trap-stack";
      },
      configurable: true,
    });
    (sneakyErr as any).line = 42;
    (sneakyErr as any).column = 7;
    (sneakyErr as any).originalLine = 12345;
    (sneakyErr as any).safeNote = "kept";

    const tree = codec.treeOf(sneakyErr) as { s: null; v: [string, unknown, boolean][] };
    expect(tree.s).toBeNull();
    expect(tree.v.map(([k]) => k)).toEqual(["safeNote"]);

    const { text, long } = codec.encode(sneakyErr);
    expect(messageGetterCalled).toBe(0);
    expect(nameGetterCalled).toBe(0);
    expect(stackGetterCalled).toBe(0);

    const decoded = codec.decode(text, long) as any;
    expect(decoded).toBeInstanceOf(Error);
    expect(decoded.safeNote).toBe("kept");
    expect(decoded.line).not.toBe(42);
    expect(decoded.column).not.toBe(7);
    expect(decoded.originalLine).not.toBe(12345);
    expect(decoded.stack).toBeUndefined();

    // Also verify inside VM boundary when a script throws/returns an Error with a getter message
    const session = createReplSession();
    try {
      const vmRes = await session.eval(`
        let getterRan = false;
        const e = new Error("base");
        Object.defineProperty(e, "message", { get() { getterRan = true; return "pwn"; } });
        e.originalLine = 99999;
        e.extra = "ok";
        ({ err: e, getterRan });
      `);
      expect(vmRes.error).toBeUndefined();
      const val = vmRes.result as any;
      expect(val.getterRan).toBe(false);
      expect(val.err.extra).toBe("ok");
      expect(val.err.originalLine).not.toBe(99999);
    } finally {
      session.close();
    }
  });
});
