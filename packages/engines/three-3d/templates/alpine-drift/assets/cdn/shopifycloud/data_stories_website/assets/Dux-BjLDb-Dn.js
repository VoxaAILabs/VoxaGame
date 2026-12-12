// OURS, under the name of the simulation's analytics module (tools/serve.py and the bundles serve
// overlay/assets before the third-party build). Theirs loads a Google Tag Manager pixel and posts
// page events to its owner's servers; none of that belongs in this game, so the module the
// application imports is this one instead: the same two exports, a component that renders nothing.
function SiteDux() { return null; }
const namespace = Object.freeze({ SiteDux });
export { SiteDux as n, namespace as t };
