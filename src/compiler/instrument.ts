import { parse, type AstNode, type ProgramNode } from "../parser/parse.js";
import { full } from "../parser/walk.js";
import { isVmContextOrProxy } from "../vm/hardening.ts";

export const STEP_FN = "__replStep";
export const RAW_FN = "__replRaw";
export const AT_MAP = "__replAt";
export const ENTER_FN = "__replEnter";
export const ITEM_NAME = "__replItem";
export const SOURCE_MARK = "/*__replStep[";
export const MAX_PARAMS = 1000;

export const DEFAULT_STEP_BUDGET = 300_000_000;
export const STRIDE_MAX = 64;
export const STRIDE_SLOW_MS = 5;
export const MAX_NESTING = 500;
export const MAX_PARSE_COST = 2_000_000;
const COST_DEPTH_BASELINE = 120;

export const STEP_BRACE = `{${STEP_FN}();`;
export const STEP_PAREN = `(${STEP_FN}(),`;
export const STEP_SEMI = `;${STEP_FN}();`;
export const STEP_OR = `0/*${STEP_FN}*/||`;
export const STEP_COMMA = `0/*${STEP_FN}*/,`;
export const RAW_OR = `${RAW_FN}(${STEP_OR}`;
const RESERVED_CODE_TEXT = [
  SOURCE_MARK,
  STEP_PAREN,
  STEP_SEMI,
  STEP_BRACE,
  STEP_COMMA,
  RAW_OR,
] as const;
const SOURCE_MARK_RE = /\/\*__replStep\[[^*]*\*\//g;

const COSTLY_PARSE_MSG =
  "This script is too costly to parse: it nests default values, destructuring or for heads too deeply, nests a lot of code too deeply, or has a regular expression with too many named groups. Move the inner parts into variables or functions of their own.";
const BUN_WRAP_HELPER = "bun:wrap";

export class ReplSyntaxError extends Error {
  place?: { line: number; column: number };
  position?: { line: number; column: number; lineText?: string };

  constructor(message: string, place?: { line: number; column: number }) {
    super(message);
    this.place = place;
  }
}

export function stripInstrumentation(text: string): string {
  return text
    .replaceAll(SOURCE_MARK_RE, "")
    .replaceAll(RAW_OR, "(")
    .replaceAll(STEP_OR, "")
    .replaceAll(STEP_COMMA, "");
}

function regExpCost(pattern: string): number {
  const namedGroups = pattern.split(/\(\?<[^=!]/).length - 1;
  return namedGroups && namedGroups * pattern.split(/[(|]/).length;
}

function isAstNode(v: unknown): v is AstNode {
  return typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";
}

export function parseScript(code: string, parenStarts?: Set<number>): ProgramNode {
  let regexBudget = 0;
  let prevToken: { type: string; start: number; end: number } | undefined;
  let pendingParen = false;
  try {
    return parse(code, {
      onRegExp: (pattern) => {
        regexBudget += regExpCost(pattern);
        if (regexBudget > MAX_PARSE_COST) throw new ReplSyntaxError(COSTLY_PARSE_MSG);
      },
      onToken: (tok) => {
        if (pendingParen) parenStarts?.add(tok.start);
        pendingParen =
          tok.type === "(" &&
          (prevToken?.type !== "name" ||
            prevToken.end !== tok.start ||
            /^(of|yield)$/.test(code.slice(prevToken.start, prevToken.end)));
        prevToken = tok;
      },
      sourceType: "script",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch (err) {
    if (
      !(err instanceof SyntaxError) ||
      typeof err !== "object" ||
      err === null ||
      !("loc" in err)
    ) {
      throw err;
    }
    const loc = (err as { loc?: unknown }).loc as
      | { line?: unknown; column?: unknown }
      | null
      | undefined;
    if (
      typeof loc !== "object" ||
      loc === null ||
      typeof loc.line !== "number" ||
      typeof loc.column !== "number"
    ) {
      throw err;
    }
    const suffix = ` (${loc.line}:${loc.column})`;
    const message = err.message.endsWith(suffix)
      ? err.message.slice(0, -suffix.length)
      : err.message;
    throw new ReplSyntaxError(message, { line: loc.line, column: loc.column });
  }
}

export function findReplIife(ast: ProgramNode): AstNode | undefined {
  const last = ast.body.at(-1);
  if (last === undefined) return undefined;
  const allTopVarsBare = ast.body
    .slice(0, -1)
    .every(
      (stmt) =>
        stmt.type === "VariableDeclaration" &&
        stmt.kind === "var" &&
        stmt.declarations.every((d: AstNode) => d.id.type === "Identifier" && !d.init),
    );
  if (
    allTopVarsBare &&
    last.type === "ExpressionStatement" &&
    last.expression.type === "CallExpression" &&
    last.expression.arguments.length === 0
  ) {
    const callee = last.expression.callee;
    if (
      (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") &&
      callee.params.length === 0 &&
      !callee.generator
    ) {
      return callee;
    }
  }
  const err = new Error(
    "REPL: the script was not run. The REPL tool could not prepare it to run; this is a fault in the tool, not in the script. The same script will fail the same way, so write it another way, and tell the user.",
  );
  err.stack = undefined;
  throw err;
}

export function analyzeAstCost(ast: AstNode, parenStarts: Set<number>) {
  let maxDepth = 0;
  let weightedDepth = 0;
  let nodeCount = 0;
  let costAsWritten = 0;
  let cost = 0;
  const rewritable: AstNode[] = [];
  const stack: [AstNode, number, number, number, number, boolean][] = [[ast, 0, 0, 1, 1, false]];

  for (let frame = stack.pop(); frame; frame = stack.pop()) {
    const [node, depth, flatDepth, weightWritten, weightNorm, inPatternHead] = frame;
    if (depth > maxDepth) maxDepth = depth;
    const wd = depth + flatDepth / 16;
    if (wd > weightedDepth) weightedDepth = wd;
    nodeCount++;

    if (node.type === "Literal" && node.regex) {
      const rc = regExpCost(node.regex.pattern);
      costAsWritten += rc && rc * weightWritten;
      cost += rc && rc * weightNorm;
    }

    const nextInHead =
      /^(Variable|Function|Catch)/.test(node.type) ||
      (inPatternHead && /Pattern|Property|Rest/.test(node.type));
    let isSimpleComposite =
      node.type === "ArrayExpression" || node.type === "ObjectExpression";

    for (const child of Object.values(node).flat()) {
      if (!isAstNode(child)) continue;
      const sameStart =
        child.start === node.start ||
        (node.type === "IfStatement" &&
          child === node.alternate &&
          child.type === "IfStatement");
      const isHeavyHead =
        (node.type === "ArrowFunctionExpression" &&
          child !== node.body &&
          child.type !== "Identifier") ||
        (child.type !== "VariableDeclaration" &&
          (node.type === "ForStatement"
            ? child === node.init
            : (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
              child === node.left)) ||
        (node.type === "CallExpression" &&
          node.callee.type === "Identifier" &&
          node.callee.name === "async" &&
          child !== node.callee);
      const isPattern =
        !nextInHead &&
        (child.type === "ArrayPattern" || child.type === "ObjectPattern");
      const isLiteralSeq =
        child.type === "ArrayExpression" || child.type === "ObjectExpression";
      const isParenComposite =
        (isLiteralSeq ||
          child.type === "AssignmentExpression" ||
          child.type === "SequenceExpression") &&
        parenStarts.has(child.start) &&
        !(sameStart && node.type === "SequenceExpression");
      const normMult = (isHeavyHead ? 2 : 1) * (isPattern ? 2 : 1);
      const writtenMult =
        normMult * (isSimpleComposite ? 2 : 1) * (isParenComposite ? 2 : 1);

      isSimpleComposite &&=
        !/Literal$|FunctionExpression$|^CallExpression$/.test(
          child.type === "Property" ? child.value.type : child.type,
        );

      const span = child.end - child.start;
      if (writtenMult > 1) costAsWritten += span * weightWritten * (writtenMult - 1);
      if (normMult > 1) cost += span * weightNorm * (normMult - 1);
      if (isLiteralSeq || isParenComposite) rewritable.push(child);
      stack.push([
        child,
        sameStart ? depth : depth + 1,
        sameStart ? flatDepth + 1 : flatDepth,
        weightWritten * writtenMult,
        weightNorm * normMult,
        nextInHead,
      ]);
    }
  }

  const depthPenalty = 2 * nodeCount * Math.max(0, maxDepth - COST_DEPTH_BASELINE);
  return {
    nesting: maxDepth,
    cost: cost * weightedDepth + depthPenalty,
    costAsWritten: costAsWritten * weightedDepth + depthPenalty,
    rewritable,
  };
}

interface TrackedFunction {
  node: AstNode;
  id: number;
  spanStart: number;
  spanEnd: number;
  parent?: AstNode;
  children: TrackedFunction[];
  markBox: { text: string };
}

function methodSpanStart(code: string, node: AstNode, parent: AstNode | undefined): number {
  if (
    node.type !== "FunctionExpression" ||
    !parent ||
    ((parent.type !== "MethodDefinition" || parent.value !== node) &&
      (parent.type !== "Property" || parent.value !== node || (!parent.method && parent.kind === "init")))
  ) {
    return node.start;
  }
  if (parent.type === "MethodDefinition" && parent.static) {
    const m = /^\s*static\s+/.exec(code.slice(parent.start, node.start));
    if (m) return parent.start + m[0].length;
  }
  return parent.start;
}

export function instrumentScript(code: string): string {
  if (code.includes(ITEM_NAME)) {
    throw new SyntaxError(`REPL: the name ${ITEM_NAME} is reserved, also in text. Use another name.`);
  }
  if (RESERVED_CODE_TEXT.some((s) => code.includes(s))) {
    throw new SyntaxError(
      "REPL: text in this script matches code that REPL reserves for itself (__replStep with its punctuation). To use it as data, write the name in two parts: '__repl' + 'Step'.",
    );
  }

  const parenStarts = new Set<number>();
  const ast = parseScript(code, parenStarts);
  let patches: { at: number; text: string | (() => string) }[] = [];
  const rawObjects: AstNode[] = [];
  const trackedByNode = new Map<AstNode, TrackedFunction>();
  const trackedList: TrackedFunction[] = [];

  const iife = findReplIife(ast);
  if (iife !== undefined && !iife.async) {
    patches.push({ at: iife.start, text: "async " });
  }

  const patchBlock = (body: AstNode) => {
    if (body.type === "BlockStatement") {
      const lastDir = body.body.findLast(
        (stmt: AstNode) => stmt.type === "ExpressionStatement" && stmt.directive !== undefined,
      );
      patches.push(
        lastDir === undefined
          ? { at: body.start + 1, text: `${STEP_FN}();` }
          : { at: lastDir.end, text: STEP_SEMI },
      );
      return;
    }
    patches.push({ at: body.start, text: STEP_BRACE }, { at: body.end, text: "}" });
  };

  const trackFunction = (node: AstNode, ancestors: AstNode[]): TrackedFunction | undefined => {
    if (node === iife) return undefined;
    const parent = ancestors.at(-2);
    const spanStart = methodSpanStart(code, node, parent);
    const spanEnd =
      spanStart !== node.start && parent ? parent.end : node.end;
    let enclosingFn: AstNode | undefined;
    for (let i = ancestors.length - 2; i >= 0; i--) {
      const anc = ancestors[i]!;
      if (
        anc !== iife &&
        (anc.type === "FunctionDeclaration" ||
          anc.type === "FunctionExpression" ||
          anc.type === "ArrowFunctionExpression")
      ) {
        enclosingFn = anc;
        break;
      }
    }
    const entry: TrackedFunction = {
      node,
      id: trackedList.length,
      spanStart,
      spanEnd,
      parent: enclosingFn,
      children: [],
      markBox: { text: "" },
    };
    trackedList.push(entry);
    trackedByNode.set(node, entry);
    return entry;
  };

  const patchArrow = (arrow: AstNode, tracked?: TrackedFunction) => {
    if (arrow.body.type === "BlockStatement") {
      patchBlock(arrow.body);
      if (tracked) {
        patches.push({ at: arrow.body.end - 1, text: () => tracked.markBox.text });
      }
      return;
    }
    parenStarts.delete(arrow.body.start);
    patches.push({ at: arrow.body.start, text: STEP_PAREN });
    if (tracked) {
      patches.push({ at: arrow.body.end, text: () => tracked.markBox.text });
    }
    patches.push({ at: arrow.body.end, text: ")" });
  };

  full(ast, (node, ancestors) => {
    switch (node.type) {
      case "Identifier":
        if (node.name === STEP_FN) {
          throw new SyntaxError(`REPL: the name ${STEP_FN} is reserved. Use another name.`);
        }
        if (node.name === RAW_FN) {
          throw new SyntaxError(`REPL: the name ${RAW_FN} is reserved. Use another name.`);
        }
        if (node.name === AT_MAP) {
          throw new SyntaxError(`REPL: the name ${AT_MAP} is reserved. Use another name.`);
        }
        if (node.name === ENTER_FN) {
          throw new SyntaxError(`REPL: the name ${ENTER_FN} is reserved. Use another name.`);
        }
        if (node.name === ITEM_NAME) {
          throw new SyntaxError(`REPL: the name ${ITEM_NAME} is reserved, also in text. Use another name.`);
        }
        return;
      case "ObjectExpression": {
        const [first] = node.properties;
        if (
          node.properties.length === 1 &&
          first?.type === "Property" &&
          (first.key.type === "Literal"
            ? first.key.value === "raw"
            : !first.computed && first.key.type === "Identifier" && first.key.name === "raw")
        ) {
          rawObjects.push(node);
        }
        return;
      }
      case "WithStatement":
        throw new SyntaxError("REPL: a with block is not supported.");
      case "ImportExpression":
        if (node.source.type === "Literal" && node.source.value === BUN_WRAP_HELPER) {
          throw new ReplSyntaxError(
            "This script uses syntax that REPL code cannot run, such as a decorator, an `accessor` field or a `using` declaration: it needs helper functions that are loaded by import, and REPL code cannot import.",
          );
        }
        return;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
        patchBlock(node.body);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression": {
        if (node.params.length > MAX_PARAMS) {
          throw new ReplSyntaxError("REPL: a function can take 1,000 parameters at most.");
        }
        patchBlock(node.body);
        const tracked = trackFunction(node, ancestors);
        if (tracked && node.body.type === "BlockStatement") {
          patches.push({ at: node.body.end - 1, text: () => tracked.markBox.text });
        }
        return;
      }
      case "ArrowFunctionExpression": {
        if (node.params.length > MAX_PARAMS) {
          throw new ReplSyntaxError("REPL: a function can take 1,000 parameters at most.");
        }
        const tracked = trackFunction(node, ancestors);
        patchArrow(node, tracked);
        return;
      }
      default:
        return;
    }
  });

  for (const entry of trackedList) {
    if (entry.parent) {
      trackedByNode.get(entry.parent)?.children.push(entry);
    }
  }
  for (const entry of trackedList) {
    entry.children.sort((a, b) => a.spanStart - b.spanStart);
    const items: (number | string)[] = [entry.id];
    let pos = entry.spanStart;
    for (const child of entry.children) {
      items.push(code.slice(pos, child.spanStart), child.id);
      pos = child.spanEnd;
    }
    items.push(code.slice(pos, entry.spanEnd));
    entry.markBox.text = `${SOURCE_MARK}${JSON.stringify(items).slice(1).replaceAll("*", "\\u002a")}*/`;
  }

  const { nesting, cost, costAsWritten, rewritable } = analyzeAstCost(ast, parenStarts);
  if (nesting > MAX_NESTING) {
    throw new ReplSyntaxError(
      `This script is nested too deeply: the limit is ${MAX_NESTING} levels of syntax. Build a deep value with a loop or JSON.parse.`,
    );
  }
  if (cost > MAX_PARSE_COST) throw new ReplSyntaxError(COSTLY_PARSE_MSG);

  if (costAsWritten > MAX_PARSE_COST) {
    patches = [
      ...rewritable.map((n) => ({ at: n.end, text: ")" })),
      ...patches,
      ...rewritable.map((n) => ({
        at: n.start,
        text:
          n.type === "ArrayExpression" || n.type === "ObjectExpression"
            ? `(${STEP_OR}`
            : `(${STEP_COMMA}`,
      })),
    ];
  }

  patches = [
    ...rawObjects.map((n) => ({ at: n.end, text: "))" })),
    ...patches,
    ...rawObjects.map((n) => ({ at: n.start, text: `(${RAW_OR}` })),
  ];

  let out = "";
  let cursor = 0;
  for (const { at, text } of patches.sort((a, b) => a.at - b.at)) {
    const str = typeof text === "function" ? text() : text;
    out += code.slice(cursor, at) + str;
    cursor = at;
  }
  return out + code.slice(cursor);
}

export function wrapReplEntry(code: string): string {
  const last = parseScript(code).body.at(-1);
  const { start, end } =
    last?.type === "ExpressionStatement"
      ? last.expression
      : { start: code.length, end: code.length };
  return `${code.slice(0, start)}${ENTER_FN}()(${code.slice(start, end)})${code.slice(end)}`;
}

export function unwrapReplValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (
    isVmContextOrProxy(value) ||
    Object.getPrototypeOf(value) !== null ||
    Reflect.ownKeys(value).length !== 1
  ) {
    return value;
  }
  const desc = Object.getOwnPropertyDescriptor(value, "value");
  return desc && "value" in desc ? desc.value : value;
}
