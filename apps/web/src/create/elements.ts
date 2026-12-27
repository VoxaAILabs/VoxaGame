export function node<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls = "", text = "") {
  const el = doc.createElement(tag);
  if (cls) el.setAttribute("class", cls);
  if (text) el.textContent = text;
  return el;
}
export function button(doc: Document, label: string, run: () => void, cls = "vs-btn", test?: string) {
  const el = node(doc, "button", cls, label);
  el.type = "button";
  if (test) el.setAttribute("data-testid", test);
  el.addEventListener("click", run);
  return el;
}
