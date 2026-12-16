import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/python";

// A bare .load/.open read may refer to modeling data. Never expose an I/O
// function through an import, a known receiver, or a direct method call.
const IO_ROOTS = [
  "bpy", "numpy", "np", "json", "pickle", "_pickle", "marshal",
  "builtins", "__builtins__", "io", "_io", "os", "pathlib",
];
const UNSAFE_LOADS = ["pickle", "_pickle", "marshal", "numpy", "np"];
type Scope = { names: Map<string, string>; outsideClass?: Map<string, string> };
type Violation = "FORBIDDEN_EXEC_OR_EVAL" | "WORKSHOP_FORBIDDEN_BUILTIN" | "WORKSHOP_FORBIDDEN_ATTR";

function children(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Comment") result.push(child);
  }
  return result;
}

function unwrap(node: SyntaxNode): SyntaxNode {
  while (node.name === "ParenthesizedExpression") {
    const inner = children(node)[1];
    if (!inner) break;
    node = inner;
  }
  return node;
}

function isCallee(node: SyntaxNode): boolean {
  while (node.parent?.name === "ParenthesizedExpression") node = node.parent;
  return node.parent?.name === "CallExpression" && node.parent.firstChild?.from === node.from;
}

/** Mirrors _pm_verify_bindings below. Walk in evaluation order, including defaults,
 * first comprehension iterables and RHS expressions before target binding. */
export function checkBlenderScriptBindings(
  source: string, workshop: boolean, forbiddenAttrs: readonly string[],
  reject: (offset: number, violation: Violation) => void,
): void {
  const normalized = source.normalize("NFKC");
  if (!normalized.includes("compile") && !normalized.includes("getattr") &&
    !(workshop && ["open", "load", "save"].some((s) => normalized.includes(s)))) return;
  const name = (node: SyntaxNode) => source.slice(node.from, node.to).normalize("NFKC");
  const nested = (scope: Scope): Scope => ({ names: new Map(scope.outsideClass ?? scope.names) });
  const block = (scope: Scope): Scope => ({ ...scope, names: new Map(scope.names) });
  const origin = (node: SyntaxNode, scope: Scope): string => {
    node = unwrap(node);
    if (node.name === "MemberExpression" && node.firstChild) {
      const root = origin(node.firstChild, scope);
      return root === "re" ? "" : root;
    }
    if (node.name !== "VariableName") return "";
    const id = name(node);
    return scope.names.get(id) ?? (IO_ROOTS.includes(id) ? id : "");
  };

  // Only copy policy-relevant bindings into child scopes, even for large scripts.
  function remember(scope: Scope, id: string, root: string) {
    if (root || id === "open" || IO_ROOTS.includes(id)) scope.names.set(id, root);
    else scope.names.delete(id);
  }

  function bind(node: SyntaxNode, scope: Scope, value = "") {
    if (node.name === "VariableName") {
      remember(scope, name(node), value);
    } else if (["TupleExpression", "ArrayExpression", "ParenthesizedExpression"].includes(node.name)) {
      for (const part of children(node)) bind(part, scope, value);
    } else {
      visit(node, scope);
    }
  }

  function imports(parts: SyntaxNode[], scope: Scope) {
    const from = parts[0]?.name === "from" && parts[1] ? name(parts[1]) : "";
    let i = parts.findIndex((n) => n.name === "import") + 1;
    while (i < parts.length) {
      const part = parts[i++]!;
      if (part.name !== "VariableName") continue;
      const symbol = name(part);
      const plainRe = !from && symbol === "re" && parts[i]?.name !== ".";
      while (parts[i]?.name === ".") i += 2;
      let id = symbol;
      if (parts[i]?.name === "as" && parts[i + 1]) {
        id = name(parts[i + 1]!);
        i += 2;
      }
      if (from && symbol === "compile" && from !== "re") reject(part.from, "FORBIDDEN_EXEC_OR_EVAL");
      const root = from || symbol;
      remember(scope, id, plainRe ? "re" : IO_ROOTS.includes(root) ? root : "");
    }
  }

  function attribute(prop: SyntaxNode, root: string, called: boolean, direct: boolean) {
    const attr = name(prop);
    if (attr === "compile" && !(direct && root === "re" && called)) reject(prop.from, "FORBIDDEN_EXEC_OR_EVAL");
    if (workshop && (
      ((attr === "open" || attr === "load") && (called || IO_ROOTS.includes(root))) ||
      (attr === "loads" && UNSAFE_LOADS.includes(root)) ||
      (forbiddenAttrs.includes(attr) && (attr !== "save" || called))
    )) reject(prop.from, "WORKSHOP_FORBIDDEN_ATTR");
  }

  function visit(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const at = (kind: string) => parts.findIndex((n) => n.name === kind);
    if (node.name === "ImportStatement") return imports(parts, scope);
    if (node.name === "VariableName") {
      const id = name(node);
      if (id === "compile") reject(node.from, "FORBIDDEN_EXEC_OR_EVAL");
      if (workshop && ((id === "open" && !scope.names.has(id)) || id === "getattr")) {
        reject(node.from, "WORKSHOP_FORBIDDEN_BUILTIN");
      }
      return;
    }
    if (!workshop && node.name === "CallExpression" && parts[0] && parts[1] && name(unwrap(parts[0])) === "getattr") {
      const receiver = children(parts[1])[1];
      if (receiver && origin(receiver, scope) === "builtins") reject(node.from, "FORBIDDEN_EXEC_OR_EVAL");
    }
    if (node.name === "MemberExpression" && parts[0] && parts[2]?.name === "PropertyName") {
      const base = unwrap(parts[0]);
      attribute(parts[2], origin(base, scope), isCallee(node), base.name === "VariableName");
    }
    if (node.name === "Decorator" && parts[1]) {
      // Lezer encodes a decorator as a dotted name instead of a MemberExpression.
      visit(parts[1], scope);
      for (const part of parts.slice(2)) {
        if (part.name === "VariableName") {
          attribute(part, origin(parts[1], scope), part.nextSibling?.name !== ".", part === parts[3]);
        } else visit(part, scope);
      }
      return;
    }
    if (node.name === "AssignStatement") {
      const last = parts.findLastIndex((p) => p.name === "AssignOp");
      const rhs = parts.slice(last + 1);
      if (last !== -1) for (const part of rhs) visit(part, scope);
      const root = rhs.length === 1 ? origin(rhs[0]!, scope) : "";
      for (const part of last === -1 ? parts : parts.slice(0, last)) {
        if (last === -1 && part.name === "VariableName") continue; // annotation without a value
        bind(part, scope, root);
      }
      return;
    }
    if (node.name === "FunctionDefinition" || node.name === "LambdaExpression" || node.name === "ClassDefinition") {
      const inner = nested(scope);
      if (node.name === "ClassDefinition") inner.outsideClass = scope.outsideClass ?? scope.names;
      for (const part of parts) {
        if (part.name === "ParamList") {
          for (const param of children(part)) {
            if (param.name === "VariableName" && param.prevSibling?.name !== "AssignOp") bind(param, inner);
            else visit(param, scope);
          }
        } else if (part.name === "Body" || (node.name === "LambdaExpression" && part === parts.at(-1))) {
          visit(part, inner);
        } else if (part.name !== "VariableName") visit(part, scope);
      }
      const declared = node.getChild("VariableName");
      if (declared && node.name !== "LambdaExpression") bind(declared, scope);
      return;
    }
    if (node.name === "ScopeStatement" && parts[0]?.name === "global") {
      for (const part of parts.slice(1)) scope.names.delete(name(part));
      return;
    }
    if (node.name === "IfStatement") {
      const branches: Scope[] = [];
      for (const part of parts) {
        if (part.name !== "Body") visit(part, scope);
        else {
          const branch = block(scope);
          visit(part, branch);
          branches.push(branch);
        }
      }
      if (at("else") >= 0 && branches.every((b) => b.names.has("open"))) remember(scope, "open", "");
      return;
    }
    if (node.name === "ForStatement") {
      const inner = block(scope);
      for (const part of parts.slice(at("in") + 1, at("Body"))) visit(part, scope);
      for (const target of parts.slice(at("for") + 1, at("in"))) bind(target, inner);
      for (const body of parts.slice(at("Body"))) visit(body, body === parts[at("Body")] ? inner : block(scope));
      return;
    }
    if (node.name.endsWith("ComprehensionExpression") || (node.name === "ArgList" && at("for") > 0)) {
      const inner = nested(scope);
      const first = at("for");
      for (let i = first; i >= 0 && i < parts.length; i++) {
        if (parts[i]?.name !== "for") {
          visit(parts[i]!, inner);
          continue;
        }
        const end = parts.findIndex((p, j) => j > i && p.name === "in");
        if (end < 0 || !parts[end + 1]) break;
        visit(parts[end + 1]!, i === first ? scope : inner);
        for (const target of parts.slice(i + 1, end)) bind(target, inner);
        i = end + 1;
      }
      for (const part of parts.slice(0, first)) visit(part, inner);
      return;
    }
    for (const part of parts) {
      if (workshop && node.name === "TryStatement" && part.prevSibling?.name === "as" && name(part) === "open") {
        // Exception targets are implicitly deleted on leaving the handler.
        reject(part.from, "WORKSHOP_FORBIDDEN_BUILTIN");
      }
      if (node.name === "ArgList" && part.name === "VariableName" && part.nextSibling?.name === "AssignOp"
        && name(part.nextSibling) === "=") continue;
      if (node.name === "DeleteStatement" && part.name === "VariableName") scope.names.delete(name(part));
      visit(part, part.name === "Body" ? block(scope) : scope);
    }
  }
  visit(parser.parse(source).topNode, { names: new Map() });
}

export const PYTHON_BINDING_GUARD = `
import re as _pm_re
_PM_IO_ROOTS = set(${JSON.stringify(IO_ROOTS)})
_PM_UNSAFE_LOADS = set(${JSON.stringify(UNSAFE_LOADS)})

def _pm_verify_bindings(tree, workshop):
    def origin(node, names):
        direct = isinstance(node, _pm_ast.Name)
        while isinstance(node, (_pm_ast.Attribute, _pm_ast.Subscript)):
            node = node.value
        if isinstance(node, _pm_ast.Name):
            root = names.get(node.id, node.id if node.id in _PM_IO_ROOTS else "")
            return "" if not direct and root == "re" else root
        return ""

    def remember(names, key, root=""):
        if root or key == "open" or key in _PM_IO_ROOTS:
            names[key] = root
        else:
            names.pop(key, None)

    def bind(target, names, outer, root=""):
        if isinstance(target, _pm_ast.Name):
            remember(names, target.id, root)
        elif isinstance(target, (_pm_ast.Tuple, _pm_ast.List)):
            for item in target.elts:
                bind(item, names, outer, root)
        elif isinstance(target, _pm_ast.Starred):
            bind(target.value, names, outer, root)
        else:
            visit(target, names, outer)

    def visit(node, names, outer=None, callee=False):
        # Class bodies have local names, but are not enclosing scopes of methods
        # or comprehensions. Defaults and the first iterable still run there.
        enclosing = names if outer is None else outer
        if isinstance(node, (_pm_ast.Import, _pm_ast.ImportFrom)):
            module = node.module if isinstance(node, _pm_ast.ImportFrom) else None
            for alias in node.names:
                if module and alias.name == "compile" and module != "re":
                    raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{node.lineno}")
                root = (module or alias.name).split(".")[0]
                key = alias.asname or (alias.name if module else root)
                remember(names, key, "re" if not module and alias.name == "re" else root if root in _PM_IO_ROOTS else "")
            return
        if isinstance(node, _pm_ast.Global):
            for key in node.names:
                names.pop(key, None)
            return
        if workshop and isinstance(node, _pm_ast.ExceptHandler) and node.name == "open":
            raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_NAME:open at <sandboxed-script>:{node.lineno}")
        if (not workshop and isinstance(node, _pm_ast.Call) and isinstance(node.func, _pm_ast.Name)
                and node.func.id == "getattr" and node.args and origin(node.args[0], names) == "builtins"):
            raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{node.lineno}")
        if isinstance(node, _pm_ast.AugAssign) and isinstance(node.target, _pm_ast.Name):
            if workshop and node.target.id == "open" and "open" not in names:
                raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_NAME:open at <sandboxed-script>:{node.lineno}")
            if node.target.id == "compile":
                raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{node.lineno}")
        if isinstance(node, _pm_ast.Name):
            if isinstance(node.ctx, _pm_ast.Del):
                names.pop(node.id, None)
            if node.id == "compile" and not isinstance(node.ctx, _pm_ast.Store):
                raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{node.lineno}")
            if workshop and node.id == "open" and node.id not in names and not isinstance(node.ctx, _pm_ast.Store):
                raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_NAME:open at <sandboxed-script>:{node.lineno}")
            return
        if isinstance(node, _pm_ast.Attribute):
            root = origin(node.value, names)
            if node.attr == "compile" and not (isinstance(node.value, _pm_ast.Name) and root == "re" and callee):
                raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{node.lineno}")
            if workshop and ((node.attr in ("open", "load") and (callee or root in _PM_IO_ROOTS)) or
                             (node.attr == "loads" and root in _PM_UNSAFE_LOADS)):
                raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_ATTR:{node.attr} at <sandboxed-script>:{node.lineno}")
        if isinstance(node, (_pm_ast.Assign, _pm_ast.AnnAssign)):
            if node.value is not None:
                visit(node.value, names, outer)
                root = origin(node.value, names)
                for target in node.targets if isinstance(node, _pm_ast.Assign) else [node.target]:
                    bind(target, names, outer, root)
            elif not isinstance(node.target, _pm_ast.Name):
                visit(node.target, names, outer)
            if isinstance(node, _pm_ast.AnnAssign):
                visit(node.annotation, names, outer)
            return
        if isinstance(node, (_pm_ast.FunctionDef, _pm_ast.AsyncFunctionDef, _pm_ast.ClassDef, _pm_ast.Lambda)):
            inner = enclosing.copy()
            for field, value in _pm_ast.iter_fields(node):
                if field != "body":
                    for item in value if isinstance(value, list) else [value]:
                        if isinstance(item, _pm_ast.AST):
                            visit(item, names, outer, field == "decorator_list")
            is_class = isinstance(node, _pm_ast.ClassDef)
            if not is_class:
                for arg in _pm_ast.iter_child_nodes(node.args):
                    if isinstance(arg, _pm_ast.arg):
                        remember(inner, arg.arg)
            for stmt in node.body if isinstance(node.body, list) else [node.body]:
                visit(stmt, inner, enclosing if is_class else None)
            if not isinstance(node, _pm_ast.Lambda):
                remember(names, node.name)
            return
        if isinstance(node, _pm_ast.If):
            visit(node.test, names, outer)
            yes, no = names.copy(), names.copy()
            for stmt in node.body:
                visit(stmt, yes, outer)
            for stmt in node.orelse:
                visit(stmt, no, outer)
            if "open" in yes and "open" in no:
                remember(names, "open")
            return
        if isinstance(node, (_pm_ast.For, _pm_ast.AsyncFor)):
            visit(node.iter, names, outer)
            inner = names.copy()
            bind(node.target, inner, outer)
            for stmt in node.body:
                visit(stmt, inner, outer)
            other = names.copy()
            for stmt in node.orelse:
                visit(stmt, other, outer)
            return
        if isinstance(node, (_pm_ast.ListComp, _pm_ast.SetComp, _pm_ast.DictComp, _pm_ast.GeneratorExp)):
            inner = enclosing.copy()
            for i, gen in enumerate(node.generators):
                if i == 0:
                    visit(gen.iter, names, outer)
                else:
                    visit(gen.iter, inner)
                bind(gen.target, inner, None)
                for cond in gen.ifs:
                    visit(cond, inner)
            for expr in [node.key, node.value] if isinstance(node, _pm_ast.DictComp) else [node.elt]:
                visit(expr, inner)
            return
        for field, value in _pm_ast.iter_fields(node):
            # A possibly skipped suite cannot establish a binding after it.
            local = names.copy() if field in ("body", "orelse", "finalbody") else names
            for child in value if isinstance(value, list) else [value]:
                if isinstance(child, _pm_ast.AST):
                    visit(child, local, outer, isinstance(node, _pm_ast.Call) and field == "func")
    visit(tree, {})

# Static receiver tracking cannot tell what a function argument resolves to at
# runtime. Guard values before an alias, container or callback can use them.
def _pm_guard_attribute(value, attr, line, _regex_compile=_pm_re.compile):
    if attr == "compile":
        if value is not _regex_compile:
            raise PermissionError(f"AST_FORBIDDEN_CALL:compile at <sandboxed-script>:{line}")
    elif callable(value):
        raise PermissionError(f"AST_FORBIDDEN_WORKSHOP_ATTR:{attr} at <sandboxed-script>:{line}")
    return value

def _pm_compile_guarded(tree, namespace, workshop):
    # This key is not a Python identifier and cannot be shadowed by a source binding.
    guard = "<pm-attribute-guard>"
    namespace[guard] = _pm_guard_attribute
    class Guard(_pm_ast.NodeTransformer):
        def visit_Attribute(self, node):
            self.generic_visit(node)
            if isinstance(node.ctx, _pm_ast.Load) and (
                    node.attr == "compile" or (workshop and node.attr in ("open", "load"))):
                call = _pm_ast.Call(func=_pm_ast.Name(id=guard, ctx=_pm_ast.Load()),
                    args=[node, _pm_ast.Constant(node.attr), _pm_ast.Constant(node.lineno)], keywords=[])
                return _pm_ast.copy_location(call, node)
            return node
    return compile(_pm_ast.fix_missing_locations(Guard().visit(tree)), "<sandboxed-script>", "exec")
`;
