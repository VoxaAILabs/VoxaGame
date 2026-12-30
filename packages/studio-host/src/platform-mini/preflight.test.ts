import { expect, it } from "vitest";
import { approvedUrl, scanScript, validDomain, type Policy } from "./preflight.js";

const wx: Policy = { target: "wechat-minigame", domains: ["https://assets.example:8443", "https://port.example:443"] };
const tt: Policy = { target: "douyin-minigame", domains: ["https://assets.example"] };
function codes(js: string, policy = wx) {
  return scanScript(js, "assets/main.js", policy).issues.map((i) => i.code);
}

it.each([
  'eval("bad")',
  "(0,eval)(code)",
  "const run = eval; run(code)",
  'window["ev"+"al"](source)',
  "const g=globalThis;g.eval.call(null,code)",
  'new Function("return 42")',
  'Function("code")()',
  "const F=window.Function;new F(text)",
  "const {Function:f}=globalThis;f(source)",
  '(()=>{}).constructor("code")()',
  '({}).constructor.constructor("code")()',
  "Reflect.construct(Function, [code])",
  "const F=(()=>{}).constructor; F(script)",
  "fetch(url).then(r=>r.text()).then(eval)",
  'importScripts("./remote.js")',
])("rejects dynamic execution in %s", (source) => {
  expect(codes(source)).toContain("DYNAMIC_CODE");
});
it.each([
  'setTimeout("evil()",1)',
  'window.setInterval("a"+"()",20)',
  'const s="evil";setInterval(s,0)',
  'const t=window["set"+"Timeout"]; t("code",1)',
  'setTimeout.call(null,"source",10)',
  'setInterval.apply(null,["source",10])',
  "setTimeout(`run(${x})`,1)",
])("rejects string timers in %s", (source) => expect(codes(source)).toContain("STRING_TIMER"));

it("blocks remote code and native API paths before and after lowering", () => {
  expect(codes('wx.request({url:"https://evil.example"})')).toContain("UNAPPROVED_URL");
  expect(codes('tt["downloadFile"]({url:"https://evil.example"})')).toContain("NATIVE_API");
  expect(codes('script.setAttribute("src","https://evil.example")')).toContain("UNAPPROVED_URL");
  expect(codes('const host = "evil.example";fetch(`https://${host}/a`)')).toContain("UNAPPROVED_URL");
  expect(scanScript('require("./bridge.js");(0,eval)(source)', "game.js", wx, true).issues).toMatchObject([
    { code: "DYNAMIC_CODE" },
  ]);
});

it("does not scan prose, comments, regexes or function callbacks as code", () => {
  expect(
    codes(
      [
        '// eval("bad"); import(foo); fetch("https://evil.example")',
        '/* new Function("bad") */',
        'const prose = "setTimeout(code) eval() new Function() http://localhost:80";',
        "const sample = /eval\\(/; setInterval(()=>console.log(prose),10);",
        'context.fillText("https://unlisted.example",0,0);',
      ].join("\n"),
    ),
  ).toEqual([]);
});
it.each([
  "http://assets.example:8443/a",
  "https://assets.example/a",
  "https://assets.example:443/a",
  "https://evil.example/a",
  "//evil.example/a",
  "https://user:pass@assets.example:8443/data",
  "https://127.0.0.1/",
  "https://localhost/",
  "https://[::1]/",
  "file:///secret",
  "javascript:run()",
])("blocks %s at network sinks", (value) => {
  const arg = JSON.stringify(value);
  for (const code of ["fetch(" + arg + ")", "img.src=" + arg, 'xhr.open("GET",' + arg + ")"]) {
    expect(codes(code)).toContain("UNAPPROVED_URL");
  }
});
it("folds static network aliases and distinguishes explicit ports", () => {
  expect(codes('const api=fetch; const base="https://evil.";api(base+"example/x")')).toContain("UNAPPROVED_URL");
  expect(codes('fetch("https://assets.example:8443/image")')).toEqual([]);
  expect(approvedUrl("https://port.example/image", wx)).toBe(false);
  expect(approvedUrl("https://port.example:443/image", wx)).toBe(true);
  expect(approvedUrl("https://assets.example/image", tt)).toBe(true);
  expect(approvedUrl("https://assets.example:443/image", tt)).toBe(false);
  expect(validDomain("https://assets.example:443", tt.target)).toBe(false);
  for (const bad of [
    "https://localhost",
    "https://a.localhost",
    "https://192.168.0.1",
    "https://2130706433",
    "http://a.example",
    "https://a.example:99999",
    "https://a.example/path",
    "https://user@a.example",
  ]) {
    expect(validDomain(bad, wx.target)).toBe(false);
  }
});
