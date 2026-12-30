export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const paths = {
  inspect: "M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3M8 8l10 4-4 1.5L12 18Z",
  cube: "m12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5",
  close: "M6 6l12 12M6 18 18 6",
  reset: "M4 10a8 8 0 1 1 1 7M4 4v6h6",
  send: "M12 20V4m-7 7 7-7 7 7",
  play: "m6 4 13 8-13 8Z",
  stop: "M6 6h12v12H6Z",
  jump: "M6 18 18 6M6 6h12v12",
  sound: "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
  restyle: "M10 4c1 6 2 7 8 8-6 1-7 2-8 8-1-6-2-7-8-8 6-1 7-2 8-8Zm9-2v6m-3-3h6",
};

export function icon(name: keyof typeof paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

export function button(label: string, symbol?: keyof typeof paths, iconOnly = false) {
  const node = element("button", "oi-action");
  node.type = "button";
  if (symbol) node.append(icon(symbol));
  if (iconOnly) {
    node.title = label;
    node.setAttribute("aria-label", label);
  } else {
    node.append(label);
  }
  return node;
}
