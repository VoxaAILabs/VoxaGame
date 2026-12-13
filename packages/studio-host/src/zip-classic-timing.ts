import { parse, type AnyNode, type Node, type Pattern, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";

export type Execution = number | "ready";
type Script = { file: string; source: string | Buffer; execution: Execution; module?: boolean };
export type ClassicScriptScope = {
  scripts: Script[];
  // Location is the defining URL, script text (multiple inline scripts) and
  // literal offset. Identical code at two different URLs need not share a map.
  facts?: Map<string, Map<string, Map<number, Execution>>>;
};

type Fn = Extract<AnyNode, { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }>;
type Origin = Fn | Extract<AnyNode, { type: "ObjectExpression" | "ArrayExpression" | "ClassDeclaration" |
  "ClassExpression" | "Literal" | "CallExpression" }> |
  "window" | "document" | "undefined" | "unknown" | "local";
type Values = Set<Origin>;
type Bindings = Map<string, Values>;
const values = (...items: Origin[]) => new Set(items);
function nullish(value: Origin) {
  return value === "undefined" || (typeof value !== "string" && value.type === "Literal" && value.value === null);
}
function onlyNullish(refs: Values) {
  return refs.size > 0 && Array.from(refs).every(nullish);
}
function mayUseDefault(refs: Values) {
  return !refs.size || refs.has("undefined") || refs.has("unknown");
}
function merge(target: Values, incoming: Values) {
  const size = target.size;
  for (const item of incoming) target.add(item);
  return target.size !== size;
}
function binding(scope: Bindings, name: string) {
  if (!scope.has(name)) scope.set(name, values());
  return scope.get(name)!;
}
function callable(node: AnyNode | Origin): node is Fn {
  return typeof node !== "string" && (node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression");
}

function names(pattern: Pattern, declare: (name: string) => void) {
  switch (pattern.type) {
    case "Identifier": declare(pattern.name); break;
    case "RestElement": names(pattern.argument, declare); break;
    case "AssignmentPattern": names(pattern.left, declare); break;
    case "ArrayPattern": for (const item of pattern.elements) if (item) names(item, declare); break;
    case "ObjectPattern": for (const p of pattern.properties) names(p.type === "Property" ? p.value : p.argument, declare); break;
  }
}

// Index bindings before building any edges. Classic programs share the global
// environment, but only var and function declarations are Window properties.
// A parameter initializer is outside the body (including its hoisted vars).
function index(scripts: Script[]) {
  const globals: Bindings = new Map(), lexical: Bindings = new Map();
  const scopes = new Map<Node, Bindings>();
  const parents = new Map<Node, AnyNode>();
  const effects = new Map<Node, AnyNode[]>();
  const defaults = new Map<Node, Node>();
  const programs = new Map<Program, Script>();
  const sources = new Map<Node, Script>();
  const declarations = new Map<Fn, Values>();
  const env = (n: Node) => {
    if (!scopes.has(n)) scopes.set(n, new Map());
    return scopes.get(n)!;
  };
  const lookup = (n: AnyNode, name: string): Values | undefined => {
    for (let scope: AnyNode | undefined = n; scope; scope = parents.get(scope)) {
      const found = scopes.get(scope)?.get(name);
      if (found) return found;
    }
    return lexical.get(name) ?? globals.get(name);
  };
  for (const script of scripts) {
    const program = parse(script.source.toString(), { ecmaVersion: "latest", sourceType: script.module ? "module" : "script" });
    programs.set(program, script);
    if (!script.module) scopes.set(program, lexical);
    fullAncestor(program, (node, _, ancestors) => {
      const parent = ancestors.at(-2);
      if (!parent) return;
      parents.set(node, parent);
      const owner = ancestors.findLast(callable) ?? program;
      if (callable(node)) {
        sources.set(node, script);
        for (const p of node.params) names(p, name => binding(env(node), name));
        if (node.id) {
          const target = node.type === "FunctionExpression" ? env(node) :
            parent === program && !script.module ? globals : env(parent);
          const refs = binding(target, node.id.name);
          refs.add(node);
          declarations.set(node, refs);
        }
      } else if (node.type === "VariableDeclaration") {
        const block = ancestors.findLast(a => callable(a) || a.type === "StaticBlock");
        const home = node.kind !== "var" ? parent : !block ? program : callable(block) ? block.body : block;
        const target = home === program && !script.module && node.kind === "var" ? globals : env(home);
        for (const item of node.declarations) names(item.id, name => {
          const param = node.kind === "var" && block && callable(block) && env(block).get(name);
          if (param) target.set(name, param);
          else binding(target, name);
        });
      } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        if (node.id) binding(env(node.type === "ClassDeclaration" ? parent : node), node.id.name).add(node);
      } else if (node.type === "CatchClause" && node.param) {
        names(node.param, name => binding(env(node), name).add("unknown"));
      }
      if (node.type === "CallExpression" || node.type === "NewExpression" || node.type === "AssignmentExpression" ||
          node.type === "ObjectExpression" || node.type === "ArrayExpression" ||
          node.type === "VariableDeclarator" || node.type === "ImportExpression" || node.type === "ReturnStatement") {
        if (!effects.has(owner)) effects.set(owner, []);
        effects.get(owner)!.push(node);
        const initializer = ancestors.findLast(a => a.type === "AssignmentPattern");
        if (initializer) defaults.set(node, initializer);
        if (node.type === "ImportExpression") sources.set(node, script);
      }
    });
  }
  return { programs, sources, lookup, effects, parents, globals, declarations, defaults };
}

// Static data flow only. A function declaration creates a value, never a
// call. Follow syntactic call edges from scripts in parser/defer order.
// Branches are joined; no author expressions are run or evaluated as code.
function analyze(scripts: Script[]) {
  const { programs, sources, lookup, effects, parents, globals, declarations, defaults } = index(scripts);
  const facts: NonNullable<ClassicScriptScope["facts"]> = new Map();
  const members = new Map<Origin, Bindings>([["window", globals]]);
  const receivers = new Map<Fn, Values>();
  const results = new Map<Node, Values>();
  const bound = new Map<Node, { targets: Values; receiver: Values; args: Values[] }>();
  const listeners = new Map<Node, { event: string; target: Origin; callbacks: Values }>();
  // This is a finite graph. Revisit an edge only if a binding gained an
  // origin or the call moved to another map, including back edges in cycles.
  let version = 0;
  function add(target: Values, incoming: Values) {
    if (merge(target, incoming)) version++;
  }
  const windowKeys = new Set(["window", "globalThis", "self", "top", "parent", "frames"]);
  const memberTable = (origin: Origin) => {
    if (!members.has(origin)) members.set(origin, new Map());
    return members.get(origin)!;
  };
  const keyOf = (key: AnyNode, computed: boolean): string | undefined => {
    if (!computed && key.type === "Identifier") return key.name;
    if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return String(key.value);
    if (key.type === "TemplateLiteral" && !key.expressions.length) return key.quasis[0]?.value.cooked ?? undefined;
    if (key.type === "Identifier") {
      const refs = lookup(key, key.name);
      const [only] = refs?.size === 1 ? refs : [];
      if (only && typeof only !== "string" && only.type === "Literal" && typeof only.value === "string") return only.value;
    }
  };
  function property(objects: Values, key: string | undefined) {
    const out = values();
    for (const obj of objects) {
      const table = members.get(obj);
      if (key && table?.has(key)) merge(out, table.get(key)!);
      else if (!key && table) for (const refs of table.values()) merge(out, refs);
      if (obj === "window" || obj === "unknown") {
        if (!key || windowKeys.has(key) || (obj === "unknown" && key === "defaultView")) out.add("window");
        if (!key || key === "document") out.add("document");
        // An opaque receiver may be a Window. Only project the requested
        // property, never move unrelated globals back to parser time.
        if (obj === "unknown" && key && globals.has(key)) merge(out, globals.get(key)!);
      } else if (obj === "document" && (!key || key === "defaultView")) out.add("window");
      if (typeof obj !== "string" && (obj.type === "ClassDeclaration" || obj.type === "ClassExpression")) {
        for (const p of obj.body.body) {
          if (p.type === "MethodDefinition" && (!key || keyOf(p.key, p.computed) === key)) out.add(p.value);
        }
      }
    }
    return out.size ? out : values("unknown");
  }
  function read(node: AnyNode): Values {
    switch (node.type) {
      case "Identifier": {
        const found = lookup(node, node.name);
        if (found) return found;
        if (node.name === "undefined") return values("undefined");
        return values(windowKeys.has(node.name) ? "window" : node.name === "document" ? "document" : "unknown");
      }
      case "ThisExpression": {
        for (let n = parents.get(node); n; n = parents.get(n)) {
          if (callable(n) && n.type !== "ArrowFunctionExpression") return receivers.get(n) ?? values("unknown");
          if (n.type === "StaticBlock" || n.type === "PropertyDefinition") return values("local");
          if (n.type === "Program" && n.sourceType === "module") return values("local");
        }
        return values("window");
      }
      case "MemberExpression": {
        const objects = read(node.object);
        if (node.optional && onlyNullish(objects)) return values("undefined");
        return property(objects, keyOf(node.property, node.computed));
      }
      case "ChainExpression": return read(node.expression);
      case "AssignmentExpression": return read(node.right);
      case "ConditionalExpression": return new Set([...read(node.consequent), ...read(node.alternate)]);
      case "LogicalExpression": return new Set([...read(node.left), ...read(node.right)]);
      case "SequenceExpression": return read(node.expressions.at(-1)!);
      case "CallExpression": case "NewExpression": return results.get(node) ?? values("unknown");
      case "Literal": case "ObjectExpression": case "ArrayExpression": case "FunctionExpression": case "ArrowFunctionExpression":
      case "ClassExpression": return values(node);
      default: return values("unknown");
    }
  }
  function assign(pattern: Pattern, incoming: Values) {
    switch (pattern.type) {
      case "Identifier": add(lookup(pattern, pattern.name) ?? binding(globals, pattern.name), incoming); break;
      case "AssignmentPattern": {
        const refs = new Set(incoming);
        if (mayUseDefault(refs)) {
          refs.delete("undefined");
          merge(refs, read(pattern.right));
        }
        assign(pattern.left, refs);
        break;
      }
      case "ObjectPattern":
        for (const p of pattern.properties) {
          if (p.type === "RestElement") assign(p.argument, incoming);
          else assign(p.value, property(incoming, keyOf(p.key, p.computed)));
        }
        break;
      case "MemberExpression": {
        const key = keyOf(pattern.property, pattern.computed);
        if (key) for (const obj of read(pattern.object)) add(binding(memberTable(obj), key), incoming);
        break;
      }
      case "RestElement": assign(pattern.argument, incoming); break;
      case "ArrayPattern":
        for (const [i, p] of pattern.elements.entries()) if (p) assign(p, property(incoming, String(i)));
        break;
    }
  }

  // An import already resolved in an earlier script keeps its first URL
  // when a later import map is installed. Store this per literal, not by name.
  function mark(node: Extract<AnyNode, { type: "ImportExpression" }>, execution: Execution) {
    const { file, source } = sources.get(node)!;
    const text = source.toString();
    if (!facts.has(file)) facts.set(file, new Map());
    const scripts = facts.get(file)!;
    if (!scripts.has(text)) scripts.set(text, new Map());
    const sites = scripts.get(text)!;
    const prior = sites.get(node.source.start);
    if (prior === undefined || (execution !== "ready" && (prior === "ready" || execution < prior))) {
      sites.set(node.source.start, execution);
    }
  }
  const active = new Set<Fn>();
  const visited = new Map<Fn, { version: number; phase: Execution; output: Values }>();
  function isStrict(fn: Fn) {
    for (let n: AnyNode | undefined = fn; n; n = parents.get(n)) {
      if (n.type === "ClassBody" || (n.type === "Program" && n.sourceType === "module")) return true;
      const body = n.type === "Program" ? n.body : callable(n) && n.body.type === "BlockStatement" ? n.body.body : [];
      for (const stmt of body) {
        if (stmt.type !== "ExpressionStatement" || !stmt.directive) break;
        if (stmt.directive === "use strict") return true;
      }
    }
    return false;
  }
  function callReceiver(fn: Fn, receiver: Values): Values {
    // The callee's strictness governs both bare calls and explicit thisArgs.
    const refs = receiver.size ? receiver : values("undefined");
    if (!Array.from(refs).some(nullish) || isStrict(fn)) return refs;
    return new Set(Array.from(refs, ref => nullish(ref) ? "window" : ref));
  }
  function applyArguments(targets: Values, lists: Values | undefined): Values[] {
    if (!lists || onlyNullish(lists)) return [];
    // Read the indexed bindings recorded during evaluation, including arrays
    // reached through aliases. An opaque list can supply any formal parameter.
    let count = 0;
    for (const target of targets) if (callable(target)) count = Math.max(count, target.params.length);
    return Array.from({ length: count }, (_, i) => {
      const refs = values();
      for (const list of lists) {
        const element = members.get(list)?.get(String(i));
        if (element?.size) merge(refs, element);
        else if (nullish(list) || (typeof list !== "string" && list.type === "ArrayExpression")) refs.add("undefined");
        else refs.add("unknown");
      }
      return refs.size ? refs : values("unknown");
    });
  }
  function invoke(targets: Values, receiver: Values, args: Values[], execution: Execution): Values {
    const returns = values();
    for (const fn of targets) {
      if (typeof fn !== "string" && fn.type === "CallExpression") {
        const edge = bound.get(fn);
        if (edge) merge(returns, invoke(edge.targets, edge.receiver, [...edge.args, ...args], execution));
        continue;
      }
      if (!callable(fn)) continue;
      if (!receivers.has(fn)) receivers.set(fn, values());
      add(receivers.get(fn)!, callReceiver(fn, receiver));
      const skipped = new Set<Node>();
      for (const [i, p] of fn.params.entries()) {
        const arg = args[i] ?? values();
        if (p.type === "AssignmentPattern" && !mayUseDefault(arg)) skipped.add(p);
        assign(p, arg);
      }
      // A redeclaration makes the original binding ambiguous. Preserve its
      // definition-time requirement instead of borrowing a later map.
      const phase = (declarations.get(fn)?.size ?? 0) > 1 ? sources.get(fn)!.execution : execution;
      const prior = visited.get(fn);
      if (!active.has(fn) && (prior?.version !== version || prior.phase !== phase)) {
        active.add(fn);
        const output = trace(fn, phase, skipped);
        visited.set(fn, { version, phase, output });
        active.delete(fn);
        merge(returns, output);
      } else if (prior) merge(returns, prior.output);
    }
    return returns;
  }
  function trace(owner: Program | Fn, execution: Execution, skipped?: Set<Node>) {
    const returns = values();
    for (const op of effects.get(owner) ?? []) {
      const initializer = defaults.get(op);
      if (initializer && skipped?.has(initializer)) continue;
      if (op.type === "ImportExpression") mark(op, execution);
      if (op.type === "ArrayExpression") {
        const table = memberTable(op);
        for (const [i, item] of op.elements.entries()) if (item) add(binding(table, String(i)), read(item));
      }
      if (op.type === "ObjectExpression") {
        const table = memberTable(op);
        for (const p of op.properties) {
          if (p.type === "SpreadElement") {
            for (const obj of read(p.argument)) {
              for (const [key, refs] of members.get(obj) ?? []) add(binding(table, key), refs);
            }
          } else {
            const key = keyOf(p.key, p.computed);
            if (key) add(binding(table, key), read(p.value));
          }
        }
      }
      if (op.type === "VariableDeclarator" && op.init) assign(op.id, read(op.init));
      if (op.type === "AssignmentExpression") assign(op.left, read(op.right));
      if (op.type === "ReturnStatement" && op.argument) merge(returns, read(op.argument));
      if (op.type !== "CallExpression" && op.type !== "NewExpression") continue;
      const call = op.callee;
      const args = op.arguments.map(a => read(a));
      const receiver = call.type === "MemberExpression" ? read(call.object) : values();
      const method = call.type === "MemberExpression" ? keyOf(call.property, call.computed)
        : call.type === "Identifier" ? call.name : undefined;
      const targets = read(call);
      if ((op.type === "CallExpression" && op.optional && onlyNullish(targets)) ||
          (call.type === "MemberExpression" && call.optional && onlyNullish(receiver))) {
        results.set(op, values("undefined"));
        continue;
      }
      if (op.type === "NewExpression") {
        const instances = values();
        for (const target of targets) {
          if (typeof target !== "string" && (target.type === "ClassDeclaration" || target.type === "ClassExpression")) {
            instances.add(target);
            invoke(property(values(target), "constructor"), values(target), args, execution);
          } else {
            instances.add("local");
            invoke(values(target), values("local"), args, execution);
          }
        }
        results.set(op, instances);
        continue;
      }
      if (method === "bind" && Array.from(receiver).some(callable)) {
        // Binding creates a callable value. Only its use can start the body.
        bound.set(op, { targets: new Set([...receiver].filter(callable)), receiver: args[0] ?? values(), args: args.slice(1) });
        results.set(op, values(op));
        continue;
      }
      if ((method === "call" || method === "apply") && Array.from(receiver).some(callable)) {
        const rest = method === "call" ? args.slice(1) : applyArguments(receiver, args[1]);
        results.set(op, invoke(receiver, args[0] ?? values(), rest, execution));
        continue;
      }
      if (!Array.from(targets).some(callable)) {
        const event = op.arguments[0];
        const target = receiver.has("window") || (call.type === "Identifier" && !lookup(call, call.name))
          ? "window" : receiver.has("document") ? "document" : undefined;
        if (method === "addEventListener" && target && args[1] && event?.type === "Literal" &&
            (event.value === "DOMContentLoaded" || (event.value === "load" && target === "window"))) {
          listeners.set(op, { event: event.value, callbacks: args[1], target });
          continue;
        }
        if (method === "dispatchEvent") {
          const type = event?.type === "NewExpression" ? event.arguments[0] : undefined;
          for (const listener of listeners.values()) {
            if (type?.type !== "Literal" || type.value === listener.event) {
              invoke(listener.callbacks, values(listener.target), [], execution);
            }
          }
        }
        // An unknown callback consumer may invoke a passed function now.
        for (const arg of args) invoke(arg, values("unknown"), [], execution);
      }
      const result = invoke(targets, receiver, args, execution);
      results.set(op, result.size ? result : values("unknown"));
    }
    if (owner.type === "ArrowFunctionExpression" && owner.expression) merge(returns, read(owner.body));
    return returns;
  }
  for (const [node, script] of programs) trace(node, script.execution);
  for (const listener of listeners.values()) invoke(listener.callbacks, values(listener.target), [], "ready");
  return facts;
}

export function classicTimings(scope: ClassicScriptScope, file: string, text: string) {
  return (scope.facts ??= analyze(scope.scripts)).get(file)?.get(text);
}
