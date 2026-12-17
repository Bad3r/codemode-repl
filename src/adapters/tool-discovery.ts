import type {
  ToolDefinition,
  ToolDescribeEntry,
  ToolDiscoveryProvider,
  ToolSearchEntry,
} from "./types.ts";

const DEFAULT_DOC_CHARS = 120;
const MAX_SCHEMA_DEPTH = 3;
const MAX_SCHEMAS = 1000;
const MAX_INLINE_INPUT_CHARS = 6000;

interface SchemaBudget {
  docChars: number;
  schemasLeft: number;
  charsLeft: number;
  isWhole: boolean;
}

function isSchemaObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clipDoc(doc: string, budget: SchemaBudget): string {
  const clean = doc
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("```", "'''")
    .replaceAll("*/", "*\\/");
  if (clean.length <= budget.docChars) {
    budget.charsLeft -= clean.length;
    return clean;
  }
  budget.isWhole = false;
  budget.charsLeft -= budget.docChars;
  return `${clean.slice(0, budget.docChars)}…`;
}

function formatIdent(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function renderSchemaNode(
  schema: unknown,
  indent: string,
  depth: number,
  defs: { $defs: Record<string, unknown>; definitions: Record<string, unknown> },
  visitedRefs: Set<string>,
  budget: SchemaBudget,
): string {
  if (budget.charsLeft <= 0 || budget.schemasLeft <= 0) {
    budget.isWhole = false;
    return "unknown";
  }
  budget.charsLeft--;
  budget.schemasLeft--;

  if (schema === true) return "unknown";
  if (schema === false) return "never";
  if (!isSchemaObj(schema)) return "unknown";

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    const pool = match?.[1] === "$defs" ? defs.$defs : defs.definitions;
    const key = match?.[2];
    if (key !== undefined && !visitedRefs.has(ref) && Object.hasOwn(pool, key)) {
      visitedRefs.add(ref);
      try {
        return renderSchemaNode(pool[key], indent, depth, defs, visitedRefs, budget);
      } finally {
        visitedRefs.delete(ref);
      }
    }
    budget.isWhole = false;
    return "unknown";
  }

  if ("const" in schema) {
    const lit = JSON.stringify(schema.const) ?? "unknown";
    budget.charsLeft -= lit.length;
    return lit;
  }

  if (Array.isArray(schema.enum)) {
    const vals = schema.enum.map((v) => JSON.stringify(v) ?? "unknown");
    budget.charsLeft -= vals.reduce((a, b) => a + b.length + 3, 0);
    return vals.join(" | ") || "never";
  }

  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branchList = (schema.anyOf ?? schema.oneOf) as unknown[];
    const rendered = branchList.map((b) =>
      renderSchemaNode(b, indent, depth, defs, visitedRefs, budget),
    );
    return rendered.join(" | ") || "unknown";
  }

  if (Array.isArray(schema.allOf)) {
    const rendered = schema.allOf.map((b) =>
      renderSchemaNode(b, indent, depth, defs, visitedRefs, budget),
    );
    return rendered.join(" & ") || "unknown";
  }

  const t = schema.type;
  if (Array.isArray(t)) {
    return t
      .filter((x): x is string => typeof x === "string")
      .map((kind) =>
        renderSchemaNode({ ...schema, type: kind }, indent, depth, defs, visitedRefs, budget),
      )
      .join(" | ");
  }

  const hasProps = isSchemaObj(schema.properties);
  if (t === "object" || hasProps) {
    if (depth >= MAX_SCHEMA_DEPTH) {
      budget.isWhole = false;
      return "Record<string, unknown>";
    }
    const props = hasProps ? (schema.properties as Record<string, unknown>) : {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((r): r is string => typeof r === "string")
        : [],
    );
    const entries = Object.entries(props);
    if (entries.length === 0) {
      if (isSchemaObj(schema.additionalProperties)) {
        const valType = renderSchemaNode(
          schema.additionalProperties,
          indent,
          depth + 1,
          defs,
          visitedRefs,
          budget,
        );
        return `Record<string, ${valType}>`;
      }
      return "Record<string, unknown>";
    }
    const innerIndent = `${indent}  `;
    const lines = entries.map(([k, v]) => {
      budget.charsLeft -= k.length + 4;
      const doc =
        isSchemaObj(v) && typeof v.description === "string"
          ? `${innerIndent}/** ${clipDoc(v.description, budget)} */\n`
          : "";
      const opt = required.has(k) ? "" : "?";
      const valType = renderSchemaNode(v, innerIndent, depth + 1, defs, visitedRefs, budget);
      return `${doc}${innerIndent}${formatIdent(k)}${opt}: ${valType};`;
    });
    return `{\n${lines.join("\n")}\n${indent}}`;
  }

  if (t === "array" || "items" in schema || "prefixItems" in schema) {
    if (Array.isArray(schema.prefixItems)) {
      const tuple = schema.prefixItems.map((el) =>
        renderSchemaNode(el, indent, depth + 1, defs, visitedRefs, budget),
      );
      return `[${tuple.join(", ")}]`;
    }
    if (Array.isArray(schema.items)) {
      const tuple = schema.items.map((el) =>
        renderSchemaNode(el, indent, depth + 1, defs, visitedRefs, budget),
      );
      return `[${tuple.join(", ")}]`;
    }
    if (schema.items !== undefined) {
      const itemType = renderSchemaNode(schema.items, indent, depth + 1, defs, visitedRefs, budget);
      return itemType.includes(" | ") || itemType.includes(" & ")
        ? `(${itemType})[]`
        : `${itemType}[]`;
    }
    return "unknown[]";
  }

  switch (t) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    default:
      return "unknown";
  }
}

/**
 * Converts a JSON Schema object into a compact TypeScript type expression.
 */
export function jsonSchemaToTypeScript(
  schema: Record<string, unknown>,
  options: { indent?: string; docChars?: number; maxChars?: number } = {},
): { text: string; isWhole: boolean } {
  const budget: SchemaBudget = {
    docChars: options.docChars ?? DEFAULT_DOC_CHARS,
    schemasLeft: MAX_SCHEMAS,
    charsLeft: options.maxChars ?? Number.POSITIVE_INFINITY,
    isWhole: true,
  };
  const defs = {
    $defs: isSchemaObj(schema.$defs) ? schema.$defs : {},
    definitions: isSchemaObj(schema.definitions) ? schema.definitions : {},
  };
  const text = renderSchemaNode(
    schema,
    options.indent ?? "",
    0,
    defs,
    new Set(),
    budget,
  );
  return { text, isWhole: budget.isWhole };
}

/**
 * Renders `interface Tools { ... }` for all tools that provide an inputSchema.
 */
export function formatToolsInterface(tools: ToolDefinition[]): string {
  const lines: string[] = [];
  const untyped: string[] = [];

  for (const tool of tools) {
    if (!tool.inputSchema) {
      untyped.push(tool.name);
      continue;
    }
    if (tool.description) {
      const doc = tool.description.replace(/\s+/g, " ").trim().slice(0, 200);
      lines.push(`  /** ${doc} */`);
    }
    const { text } = jsonSchemaToTypeScript(tool.inputSchema, { indent: "  " });
    const prop = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tool.name)
      ? tool.name
      : JSON.stringify(tool.name);
    lines.push(`  ${prop}(input: ${text}): Promise<unknown>`);
  }

  if (untyped.length > 0) {
    lines.push(
      `  // Also callable as tools.<name>(input); describeTool(name) returns each one's input schema: ${untyped.join(", ")}`,
    );
  }
  if (lines.length === 0) return "";
  return `interface Tools {\n${lines.join("\n")}\n}`;
}

function inlineType(text: string): string {
  let out = "";
  let sep = "";
  for (const line of text.split("\n").map((l) => l.trim())) {
    out += (line.startsWith("}") ? "" : sep) + line;
    sep = line.startsWith("/**") ? " " : line.endsWith("{") ? "" : ", ";
  }
  return out;
}

/**
 * Default keyword-based `searchTools` and `describeTool` implementation over
 * the session's registered tools.
 */
export function createToolDiscovery(getTools: () => ToolDefinition[]): ToolDiscoveryProvider {
  return {
    async searchTools(query: string, max = 8): Promise<ToolSearchEntry[]> {
      const limit = Number.isInteger(max) && max > 0 ? Math.min(max, 25) : 8;
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter(Boolean);
      const scored = getTools()
        .map((tool) => {
          const hayName = tool.name.toLowerCase();
          const hayDesc = tool.description.toLowerCase();
          let score = 0;
          for (const term of terms) {
            if (hayName === term) score += 10;
            else if (hayName.includes(term)) score += 4;
            if (hayDesc.includes(term)) score += 2;
          }
          return { tool, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      return scored.map(({ tool }) => {
        const about =
          tool.description.length <= 160
            ? tool.description.trim()
            : `${tool.description.trim().slice(0, 160)}…`;
        const schema = tool.inputSchema ?? { type: "object", properties: {} };
        const { text, isWhole } = jsonSchemaToTypeScript(schema, {
          docChars: 80,
          maxChars: MAX_INLINE_INPUT_CHARS,
        });
        const compact = inlineType(text);
        const input = isWhole
          ? compact
          : `${compact}\n// Part of this is left out. describeTool(${JSON.stringify(tool.name)}) returns the whole input schema.`;
        const output = tool.outputSchema
          ? inlineType(
              jsonSchemaToTypeScript(tool.outputSchema, { docChars: 60, maxChars: 900 }).text,
            )
          : undefined;
        return {
          name: tool.name,
          about,
          input,
          ...(output !== undefined ? { output } : {}),
        };
      });
    },

    async describeTool(name: string): Promise<ToolDescribeEntry | { error: string }> {
      const tool = getTools().find((t) => t.name === name);
      if (!tool) {
        return { error: `no tool named ${name}` };
      }
      const output = tool.outputSchema
        ? jsonSchemaToTypeScript(tool.outputSchema, { docChars: 200, maxChars: 4000 }).text
        : undefined;
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        ...(output !== undefined ? { output } : {}),
      };
    },
  };
}
