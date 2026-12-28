import { expect, it } from "vitest";
import { sha256Hex } from "./pkce.js";

it("hashes only the supplied view and captures its bytes before returning", async () => {
  const expected = await sha256Hex("abc");
  for (const buffer of [new ArrayBuffer(5), new SharedArrayBuffer(5)]) {
    const data = new Uint8Array(buffer);
    data.set([255, 97, 98, 99, 255]);
    const pending = sha256Hex(data.subarray(1, 4));
    data.fill(0);
    expect(await pending).toBe(expected);
  }
});
