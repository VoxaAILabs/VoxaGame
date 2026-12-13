import { parse, type Expression, type Node } from "acorn";
import { simple } from "acorn-walk";
import { classicTimings, type ClassicScriptScope, type Execution } from "./zip-classic-timing.js";
export type ZipScriptMode = "classic" | "module" | "deferred-module" | "unknown";

function stringValue(node: Expression | undefined) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0]?.value.cooked;
}

/** Source positions distinguish module-relative literals from document-relative asset strings. */
export function visitModuleReferences(
  js: string, filename: string, visit: (ref: string, start: number, isImport: boolean, execution?: Execution) => void,
  mode: ZipScriptMode = "unknown",
  scope?: ClassicScriptScope,
): void {
  if (!/\b(?:import|export)\b/.test(js)) return;
  let program;
  try {
    program = parse(js, { ecmaVersion: "latest", sourceType: mode === "classic" ? "script" : "module", allowReturnOutsideFunction: mode === "unknown" });
  } catch (moduleError) {
    if (mode !== "unknown") throw new Error(`Cannot verify ${mode} script in ${filename}: ${String(moduleError)}`, { cause: moduleError });
    // Classic-script vendor bundles may use non-strict syntax and still contain dynamic import().
    try {
      program = parse(js, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
    } catch {
      throw new Error(`Cannot verify module dependencies in ${filename}: ${String(moduleError)}`, { cause: moduleError });
    }
  }
  const timings = mode === "classic" && scope
    ? classicTimings(scope, filename, js) : undefined;
  const literal = (node: Expression | undefined, isImport: boolean, dynamic = false) => {
    if (!node) return;
    const value = stringValue(node);
    if (typeof value !== "string") return;
    const execution = !dynamic ? undefined : mode === "deferred-module" ? "ready"
      : timings?.get(node.start);
    visit(value, node.start, isImport, execution);
  };
  const isMetaUrl = (node: Node | undefined): boolean => {
    if (node?.type !== "MemberExpression") return false;
    const member = node as Extract<Expression, { type: "MemberExpression" }>;
    return !member.computed && member.property.type === "Identifier" && member.property.name === "url" &&
      member.object.type === "MetaProperty" && member.object.meta.name === "import" &&
      member.object.property.name === "meta";
  };
  simple(program, {
    ImportDeclaration: node => literal(node.source, true),
    ExportAllDeclaration: node => literal(node.source, true),
    ExportNamedDeclaration: node => literal(node.source ?? undefined, true),
    ImportExpression: node => literal(node.source, true, true),
    NewExpression(node) {
      if (node.callee.type !== "Identifier" || node.callee.name !== "URL" || !isMetaUrl(node.arguments[1])) return;
      const argument = node.arguments[0];
      if (argument?.type !== "SpreadElement") literal(argument, false);
    },
  });
}
