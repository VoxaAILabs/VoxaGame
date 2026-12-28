import { randomBytes } from "node:crypto";
import { canonicalJson } from "@pressmake/protocol";
import {
  acceptsPlayMessage, VOXA_PLAY_VERSION, VoxaPlayEnvelopeSchema, type VoxaPlayEnvelope,
} from "@pressmake/protocol/play";
import type { BrowserContext, Page } from "playwright-core";
import { ProbeFailure, requireProbe, Unverifiable, type ProbeInput } from "./policy.js";

export interface Faults {
  pageErrors: number;
  missingAssets: number;
  blockedRequests: number;
}

// The host is intercepted locally. It never shares an origin with a game file.
export async function prepareContext(context: BrowserContext, parent: string, entry: string, faults: Faults) {
  const origin = new URL(entry).origin;
  const host = parent + "/";
  let loaded = false;
  context.on("page", page => {
    page.on("console", message => {
      if (message.type() === "error") faults.pageErrors++;
    });
    page.on("pageerror", () => faults.pageErrors++);
    page.on("crash", () => faults.pageErrors++);
  });
  context.on("requestfailed", () => faults.missingAssets++);
  context.on("response", response => {
    if (response.status() >= 400) faults.missingAssets++;
  });
  await context.routeWebSocket("**/*", socket => {
    faults.blockedRequests++;
    return socket.close();
  });
  await context.route("**/*", async route => {
    const request = route.request();
    const url = request.url();
    if (url === host && request.isNavigationRequest() && !request.frame().parentFrame()) {
      return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-src " + origin },
        body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
          + '<style>body{margin:0;background:black}iframe{display:block;width:100vw;height:100vh;border:0}</style><body>',
      });
    }
    if (new URL(url).origin === origin && ["GET", "HEAD"].includes(request.method())) {
      if (!request.isNavigationRequest()) return route.continue();
      if (url === entry && !loaded && request.frame().parentFrame() === request.frame().page().mainFrame()) {
        loaded = true;
        // Keep the sealed entry byte-for-byte. Change only the embedding policy
        // of the standalone playtest server, never inject desktop mute guards.
        const response = await route.fetch({ maxRedirects: 0 });
        const headers = response.headers();
        headers["content-security-policy"] = headers["content-security-policy"]!
          .replace("frame-ancestors 'none'", "frame-ancestors " + parent)
          .replace("form-action 'self'", "form-action 'none'")
          + "; frame-src 'none'; sandbox allow-scripts allow-same-origin";
        headers["permissions-policy"] = "camera=(), microphone=(), geolocation=(), usb=()";
        return route.fulfill({ response, headers });
      }
    }
    faults.blockedRequests++;
    return route.abort("blockedbyclient");
  });
}

type MessageType = VoxaPlayEnvelope["type"];
type Message<K extends MessageType> = Extract<VoxaPlayEnvelope, { type: K }>;

// Playwright evaluate calls do not inherit the page's action timeout. Keep a
// wall-clock deadline outside the page even if a game blocks the event loop.
export async function withDeadline<T>(operation: Promise<T>, timeout: number, code: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(code === "TIMEOUT_HELLO" ? new Unverifiable(code) : new ProbeFailure(code)), timeout);
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Software rendering can block the renderer thread for seconds per RAF.
// Bound wall time independently of the game's declared simulation budget.
export function renderTimeout(input: ProbeInput) {
  return input.softwareRendering ? 60_000 : input.declarations.lifecycle.timeoutMs;
}

// Only startup and the first interactive render get cold-start headroom.
// Control acknowledgements have at most 5 s of extra scheduling margin.
export function protocolTimeout(input: ProbeInput, type: MessageType) {
  const declared = input.declarations.lifecycle.timeoutMs;
  // A cold game can load its assets before it creates the message port.
  // Cross-site GPU work can also block the first frame after HELLO.
  if (type === "HELLO") return 60_000;
  switch (type) {
    case "READY": case "FIRST_FRAME": case "INPUT_READY":
    case "START": case "STARTED":
      return Math.max(declared, 30_000);
    default:
      return input.softwareRendering ? Math.min(60_000, declared + Math.min(declared, 5_000)) : declared;
  }
}

export async function mount(page: Page, input: ProbeInput, parent: string, entry: string, waitForAssets = true) {
  const origin = new URL(entry).origin;
  const identity = {
    releaseId: input.releaseId, artifactDigest: input.artifactDigest,
    mountId: randomBytes(18).toString("hex"), generation: 1,
  };
  // Each control and action mount gets a separate single-use challenge.
  // The job challenge is never visible to the artifact.
  const challenge = randomBytes(32).toString("base64url");
  const config = { identity, challenge, contractVersion: VOXA_PLAY_VERSION, muted: true, inputOwner: false };
  page.setDefaultTimeout(renderTimeout(input));
  const time = Date.UTC(2026, 0, 1);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 1000);
  await page.goto(parent + "/");
  // A new frame replays the wall time between clock.install and pauseAt.
  // Normalize both the RAF phase and Date before any game code can run.
  const ticks = await page.evaluate(() => performance.now());
  await page.clock.runFor(Math.ceil((ticks + 1) / 64) * 64 - ticks);
  await page.clock.setSystemTime(time + 1000);
  const bridge = await page.evaluateHandle(({ origin, src }) => {
    const frame = document.createElement("iframe");
    frame.sandbox.add("allow-scripts", "allow-same-origin");
    const queue: unknown[] = [];
    let port: MessagePort | undefined;
    let invalid = false;
    window.addEventListener("message", event => {
      if (event.source !== frame.contentWindow || event.origin !== origin) return;
      if (port || queue.length || event.ports.length) invalid = true;
      else queue.push(event.data);
    });
    frame.src = src;
    document.body.append(frame);
    return {
      read() {
        if (invalid) return { invalid: true };
        return queue.length ? { value: queue.shift() } : null;
      },
      send(message: VoxaPlayEnvelope) {
        if (port) return port.postMessage(message);
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = event => {
          if (queue.length >= 16 || event.ports.length) invalid = true;
          else queue.push(event.data);
        };
        port.onmessageerror = () => { invalid = true; };
        frame.contentWindow!.postMessage(message, origin, [channel.port2]);
      },
      close() {
        port?.close();
        frame.remove();
      },
    };
  }, { origin, src: entry + "#voxaPlay=" + encodeURIComponent(JSON.stringify({ ...config, parentOrigin: parent })) });

  let incoming = 0;
  let outgoing = 0;
  async function send<K extends MessageType>(type: K, payload: Message<K>["payload"], requestId = "req" + (outgoing + 1)) {
    const command = VoxaPlayEnvelopeSchema.parse({
      ...identity, version: VOXA_PLAY_VERSION, seq: ++outgoing, requestId, type, payload,
    });
    await withDeadline(bridge.evaluate((host, value) => host.send(value), command), protocolTimeout(input, type), "TIMEOUT_" + type);
    return requestId;
  }

  function receive<K extends MessageType>(type: K, requestId?: string): Promise<Message<K>> {
    return withDeadline(read(type, requestId), protocolTimeout(input, type), "TIMEOUT_" + type);
  }
  async function read<K extends MessageType>(type: K, requestId?: string): Promise<Message<K>> {
    let polls = 0;
    let advanced = 0;
    for (;;) {
      const next = await bridge.evaluate(host => host.read());
      if (next) {
        requireProbe("value" in next && acceptsPlayMessage(next.value, identity, incoming), "INVALID_ENVELOPE");
        const event = VoxaPlayEnvelopeSchema.parse(next.value);
        requireProbe(event.type === type && (!requestId || event.requestId === requestId), "UNEXPECTED_MESSAGE");
        incoming = event.seq;
        return event as Message<K>;
      }
      // Most port responses are asynchronous but need no simulation time.
      // A fast poll loop must not spend the entire cold-start wall budget in
      // simulated time. Keep listening for real I/O once advances are capped.
      if (++polls > (type === "HELLO" ? 40 : 2) && advanced + 16 <= input.declarations.lifecycle.timeoutMs) {
        advanced += 16;
        await page.clock.runFor(16);
      }
      await page.waitForTimeout(8);
    }
  }

  const hello = await receive("HELLO");
  requireProbe(hello.payload.challenge === challenge
    && canonicalJson(hello.payload.declarations) === canonicalJson(input.declarations), "INVALID_HELLO");
  // Settle outstanding assets with the simulation clock still at the start.
  // No-input and input visits must render the same number of title frames.
  if (input.policy !== "publish_boot" && waitForAssets) {
    const frame = page.mainFrame().childFrames()[0];
    await frame?.waitForLoadState("networkidle", { timeout: protocolTimeout(input, "HELLO") });
  }
  await send("READY", { challenge }, hello.requestId);
  await page.clock.runFor(64);
  const first = await receive("FIRST_FRAME");
  await receive("INPUT_READY");
  const child = page.mainFrame().childFrames()[0];
  requireProbe(child && new URL(child.url()).origin === origin, "MISSING_IFRAME");
  return {
    child, send, receive, reported: first.payload,
    async close() {
      requireProbe(await bridge.evaluate(host => host.read()) === null, "UNEXPECTED_MESSAGE");
      await bridge.evaluate(host => host.close());
      await bridge.dispose();
    },
  };
}

export type Mount = Awaited<ReturnType<typeof mount>>;
