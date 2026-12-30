import { parse, type AnyNode, type Program } from "acorn";
import { ancestor } from "acorn-walk";
import { MOBILE_ANTI_ZOOM_GUARD_JS, type PlatformIssue, type PublishTarget } from "@pressmake/protocol";

export type MiniTarget = Exclude<PublishTarget, "taptap-h5">;
export interface Policy {
  target: MiniTarget;
  domains: readonly string[];
}

export function problem(code: string, relativePath: string, fixKey = "platform.exportWebInstead"): PlatformIssue {
  return { code, relativePath, severity: "error", blocks: ["export", "preview", "upload", "submit"], fixKey };
}

// URL.origin drops explicit default ports. Retain the authority as supplied.
function origin(value: string, target: MiniTarget): string | undefined {
  const parts = /^(https|wss):\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?(?:[/?#]|$)/i.exec(value);
  if (!parts || /[\s\\\x00-\x1f]/.test(value)) return;
  const [, scheme, host, port] = parts;
  if (port && (target === "douyin-minigame" || Number(port) < 1 || Number(port) > 65535)) return;
  const domain = host!.toLowerCase();
  if (
    !/\.[a-z]{2,}$/.test(domain) ||
    domain.endsWith(".localhost") ||
    domain.length > 253 ||
    domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return;
  return scheme!.toLowerCase() + "://" + domain + (port ? ":" + port : "");
}

export function validDomain(value: string, target: MiniTarget) {
  return origin(value, target) === value.toLowerCase();
}

export function approvedUrl(value: string, policy: Policy) {
  const actual = origin(value, policy.target);
  return !!actual && policy.domains.some((d) => d.toLowerCase() === actual);
}

export function sourcePolicy(value: string, policy: Policy) {
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(value)) return true;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value.trim())) return approvedUrl(value, policy);
  return !/[\x00-\x1f\\]/.test(value);
}

type Bindings = Map<string, AnyNode>;
function literal(node: AnyNode | undefined, names: Bindings, depth = 0): string | undefined {
  if (!node || depth > 10) return;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "Identifier") return literal(names.get(node.name), names, depth + 1);
  if (node.type === "TemplateLiteral") {
    let result = node.quasis[0]?.value.cooked ?? "";
    for (const [i, expression] of node.expressions.entries()) {
      const part = literal(expression, names, depth + 1);
      if (part === undefined || result.length + part.length > 8192) return;
      result += part + (node.quasis[i + 1]?.value.cooked ?? "");
    }
    return result;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const a = literal(node.left, names, depth + 1);
    const b = literal(node.right, names, depth + 1);
    if (a !== undefined && b !== undefined && a.length + b.length < 8192) return a + b;
  }
}

function nameOf(node: AnyNode, names: Bindings, depth = 0): string {
  if (depth > 10) return "";
  switch (node.type) {
    case "ChainExpression":
      return nameOf(node.expression, names, depth + 1);
    case "SequenceExpression":
      return nameOf(node.expressions.at(-1)!, names, depth + 1);
    case "Identifier": {
      const alias = names.get(node.name);
      return alias && alias !== node ? nameOf(alias, names, depth + 1) || node.name : node.name;
    }
    case "MemberExpression":
      return !node.computed && node.property.type === "Identifier"
        ? node.property.name
        : (literal(node.property, names) ?? "");
    default:
      return "";
  }
}

// Both engine builders prepend the same optional browser rotation prompt.
// MiniGame orientation is native. Recognize only that exact inert markup,
// while still scanning every instruction in the guard and the game.
function orientationMarkup() {
  let result: string | undefined;
  ancestor(parse(MOBILE_ANTI_ZOOM_GUARD_JS, { ecmaVersion: "latest" }), {
    AssignmentExpression(node) {
      if (node.left.type === "MemberExpression" && nameOf(node.left, new Map()) === "innerHTML") {
        result = literal(node.right, new Map());
      }
    },
  });
  return result;
}

export function scanScript(source: string, file: string, policy: Policy, runtime = false) {
  const issues = new Map<string, PlatformIssue>();
  const block = (code: string) => issues.set(code, problem(code, file));
  let tree: Program;
  try {
    tree = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  } catch {
    block("INVALID_SCRIPT");
    return { issues: [...issues.values()] };
  }
  const names: Bindings = new Map();
  const bind = (key: AnyNode, value: AnyNode) => {
    if (
      key.type === "Identifier" &&
      [
        "Identifier",
        "MemberExpression",
        "Literal",
        "BinaryExpression",
        "SequenceExpression",
        "TemplateLiteral",
        "ChainExpression",
      ].includes(value.type)
    )
      names.set(key.name, value);
    if (key.type === "ObjectPattern")
      for (const field of key.properties) {
        if (field.type === "Property" && field.value.type === "Identifier") names.set(field.value.name, field.key);
      }
  };
  const network = (arg: AnyNode | undefined) => {
    const value = literal(arg, names);
    if (value !== undefined && !sourcePolicy(value, policy)) block("UNAPPROVED_URL");
    if (value === undefined && arg?.type === "TemplateLiteral") {
      const prefix = arg.quasis[0]?.value.cooked;
      if (prefix && !sourcePolicy(prefix, policy)) block("UNAPPROVED_URL");
    }
  };
  const call = (node: Extract<AnyNode, { type: "CallExpression" | "NewExpression" }>) => {
    let fn = nameOf(node.callee, names);
    let args = node.arguments;
    if (node.callee.type === "MemberExpression" && ["call", "apply", "bind"].includes(fn)) {
      const method = fn;
      fn = nameOf(node.callee.object, names);
      args = args.slice(1);
      if (method === "apply" && args[0]?.type === "ArrayExpression") args = args[0].elements.filter((a) => a !== null);
    }
    if (
      ["eval", "Function", "AsyncFunction", "GeneratorFunction", "importScripts", "execScript"].includes(fn) ||
      (fn === "constructor" &&
        node.callee.type === "MemberExpression" &&
        node.callee.object.type !== "ThisExpression" &&
        args[0] &&
        literal(args[0], names) !== undefined)
    )
      block("DYNAMIC_CODE");
    if (
      /^set(?:Timeout|Interval)$/.test(fn) &&
      args[0] &&
      (literal(args[0], names) !== undefined ||
        args[0].type === "TemplateLiteral" ||
        (args[0].type === "BinaryExpression" && args[0].operator === "+"))
    )
      block("STRING_TIMER");
    if (["Worker", "SharedWorker"].includes(fn)) block("WEB_WORKER");
    if (["WebGPURenderer", "requestAdapter"].includes(fn)) block("WEBGPU");
    if (["SharedArrayBuffer", "Atomics", "WebAssembly"].includes(fn)) block("ISOLATION_REQUIRED");
    if (!runtime && ["require", "requirePlugin", "requireMiniProgram"].includes(fn)) block("UNSEALED_MODULE");
    if (
      !runtime &&
      [
        "WebSocket",
        "EventSource",
        "sendBeacon",
        "RTCPeerConnection",
        "WebTransport",
        "downloadFile",
        "uploadFile",
        "connectSocket",
      ].includes(fn)
    )
      block("NATIVE_NETWORK");
    if (["fetch", "WebSocket", "EventSource", "Request", "Audio", "URL", "sendBeacon"].includes(fn)) network(args[0]);
    if (fn === "open") {
      network(args[0]);
      network(args[1]);
    }
    if (fn === "setAttribute" && /^(src|href)$/i.test(literal(args[0], names) ?? "")) network(args[1]);
    if (fn === "request" || fn === "downloadFile" || fn === "uploadFile" || fn === "connectSocket") {
      const options = args[0];
      if (options?.type === "ObjectExpression") {
        for (const field of options.properties)
          if (
            field.type === "Property" &&
            ((field.key.type === "Identifier" && field.key.name === "url") || literal(field.key, names) === "url")
          )
            network(field.value);
      }
    }
    if (
      fn === "createElement" &&
      /^(button|input|iframe|form|select|textarea|script|object)$/i.test(literal(args[0], names) ?? "")
    ) {
      block("DOM_UI");
    }
    if (fn === "getContext" && literal(args[0], names) === "webgpu") block("WEBGPU");
  };
  ancestor(tree, {
    VariableDeclarator(node) {
      if (node.init) bind(node.id, node.init);
    },
    AssignmentExpression(node) {
      bind(node.left, node.right);
      if (node.left.type !== "MemberExpression") return;
      const key = nameOf(node.left, names);
      if (["src", "href", "location"].includes(key)) network(node.right);
      if (key === "innerHTML" || key === "outerHTML") {
        const markup = literal(node.right, names);
        if (markup && /<(?:button|input|form|script|iframe)\b/i.test(markup) && markup !== orientationMarkup())
          block("DOM_UI");
      }
    },
    Identifier(node, _state, ancestors) {
      const parent = ancestors.at(-2);
      if (
        node.name === "eval" ||
        (node.name === "Function" &&
          parent?.type !== "MemberExpression" &&
          parent?.type !== "BinaryExpression" &&
          parent?.type !== "UnaryExpression")
      )
        block("DYNAMIC_CODE");
    },
    MemberExpression(node) {
      const key = nameOf(node, names);
      if (
        key === "eval" ||
        key === "Function" ||
        (key === "constructor" &&
          (nameOf(node.object, names) === "constructor" ||
            ["FunctionExpression", "ArrowFunctionExpression"].includes(node.object.type)))
      ) {
        block("DYNAMIC_CODE");
      }
      if (
        !runtime &&
        (["wx", "tt", "GameGlobal", "WebAssembly"].includes(nameOf(node.object, names)) ||
          (["wx", "tt", "GameGlobal"].includes(key) &&
            ["window", "globalThis", "self"].includes(nameOf(node.object, names))))
      )
        block("NATIVE_API");
      if (
        node.object.type === "Identifier" &&
        ["globalThis", "self"].includes(node.object.name) &&
        node.computed &&
        !key &&
        !runtime
      )
        block("DYNAMIC_GLOBAL");
    },
    ImportExpression(node) {
      if (
        node.source.type !== "Literal" &&
        !(node.source.type === "TemplateLiteral" && !node.source.expressions.length)
      ) {
        block("DYNAMIC_IMPORT");
      }
    },
    CallExpression: call,
    NewExpression: call,
  });
  return { tree, issues: [...issues.values()] };
}
