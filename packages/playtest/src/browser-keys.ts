const keyNumbers: Record<string, number> = {
  Space: 32, Escape: 27, Tab: 9, Backspace: 8, Delete: 46,
  Enter: 13,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
};
const keyNames: Record<string, string> = {
  Space: " ",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  ControlLeft: "Control",
  ControlRight: "Control",
  AltLeft: "Alt",
  AltRight: "Alt",
};
const keyModifierBits: Record<string, number> = {
  AltLeft: 1,
  AltRight: 1,
  ControlLeft: 2,
  ControlRight: 2,
  ShiftLeft: 8,
  ShiftRight: 8,
};
const keyLocations: Record<string, number> = {
  ShiftLeft: 1,
  ShiftRight: 2,
  ControlLeft: 1,
  ControlRight: 2,
  AltLeft: 1,
  AltRight: 2,
};
export function browserKeyEvent(code: string, modifiers = 0) {
  const char = code.replace(/^(Key|Digit)/, "");
  const location = Object.hasOwn(keyLocations, code) ? keyLocations[code] : undefined;
  return {
    code,
    key: Object.hasOwn(keyNames, code) ? keyNames[code]! : (modifiers & 8 ? char : char.length === 1 ? char.toLowerCase() : char),
    windowsVirtualKeyCode: Object.hasOwn(keyNumbers, code) ? keyNumbers[code]! : char.length === 1 ? char.toUpperCase().charCodeAt(0) : 0,
    ...(location !== undefined ? { location } : {}),
    modifiers,
  };
}

function modifier(code: string): number {
  return Object.hasOwn(keyModifierBits, code) ? keyModifierBits[code]! : 0;
}

/** Register before sending. A rejected dispatch may already have reached the renderer. */
export class HeldControls {
  private readonly held = new Set<string>();
  constructor(private readonly send: (code: string, down: boolean, modifiers: number) => Promise<void>) {}

  get codes() { return [...this.held]; }

  async press(codes: string[], signal?: AbortSignal) {
    for (const code of [...new Set(codes)].sort((a, b) => Number(!!modifier(b)) - Number(!!modifier(a)))) {
      signal?.throwIfAborted();
      this.held.add(code);
      await this.send(code, true, this.bits());
    }
  }

  private bits() {
    return this.codes.reduce((bits, code) => bits | modifier(code), 0);
  }

  async release(codes = this.codes) {
    let failure: unknown;
    for (const code of this.codes.reverse()) {
      if (!codes.includes(code) || !this.held.delete(code)) continue;
      try {
        await this.send(code, false, this.bits());
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
  }
}
