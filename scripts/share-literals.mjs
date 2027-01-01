import { parse } from "@babel/parser";
import { walk } from "estree-walker";

function moduleAst(code) {
  return parse(code, { sourceType: "module", plugins: ["estree"] }).program;
}

// Input is esbuild's compact ESM, before the CLI's final identifier minification.
// Share primitive strings, never values read from objects. Computed access keeps
// the receiver, optional chain, evaluation order and the exact public property name.
export function shareLiterals(code) {
  const ast = moduleAst(code);
  const identifiers = new Set();
  const candidates = new Map();
  function record(value, start, end, computed) {
    // Budget two bytes for the minified name, plus brackets for a key.
    const saving = Buffer.byteLength(code.slice(start, end)) - (computed ? 4 : 2);
    if (saving <= 0) return;
    const uses = candidates.get(value) ?? [];
    uses.push({ start, end, computed, saving });
    candidates.set(value, uses);
  }

  walk(ast, {
    enter(node, parent) {
      if (node.type === "Identifier") identifiers.add(node.name);
      if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
        // Leave ?. in place. Only consume a plain dot immediately before the key.
        const { name, start, end } = node.property;
        if (node.optional || code[start - 1] === ".") record(name, start - (node.optional ? 0 : 1), end, true);
      }
      if (node.type === "Property" && !node.computed && !node.method && !node.shorthand && node.kind === "init") {
        const { key } = node;
        const name = key.type === "Identifier" ? key.name : key.value;
        // A noncomputed __proto__ initializer sets the prototype, not an own property.
        if (typeof name === "string" && name !== "__proto__") record(name, key.start, key.end, true);
      }
      if (node.type !== "Literal" || typeof node.value !== "string") return;
      // Skip directives, module syntax, class members and static keys (handled above).
      if (parent.type === "ExpressionStatement" || parent.type.startsWith("Import") ||
          parent.type.startsWith("Export") || (parent.key === node && !parent.computed)) return;
      record(node.value, node.start, node.end, false);
    },
  });
  if (identifiers.has("eval")) return code;

  const names = [], values = [], edits = [];
  let slot = 0;
  for (const [value, uses] of candidates) {
    const literal = JSON.stringify(value);
    if (uses.length < 2 || uses.reduce((sum, use) => sum + use.saving, 0) <= Buffer.byteLength(literal) + 4) continue;
    let name;
    do { name = `__paymentLiteral${slot++}`; } while (identifiers.has(name));
    names.push(name);
    values.push(literal);
    // Separate the identifier from adjacent tokens such as return"..." or "..."in.
    for (const use of uses) edits.push({ ...use, text: use.computed ? `[${name}]` : ` ${name} ` });
  }
  if (!names.length) return code;

  let cursor = ast.interpreter?.end ?? 0;
  for (const statement of ast.body) {
    if (statement.directive === undefined) break;
    cursor = statement.end;
  }
  // Destructuring keeps the final minifier from inlining the literals again.
  let result = code.slice(0, cursor) + `\n;const [${names}]=[${values}];`;
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    if (start < cursor) throw new Error("Overlapping literal edits");
    result += code.slice(cursor, start) + text;
    cursor = end;
  }
  result += code.slice(cursor);
  moduleAst(result);
  return result;
}
