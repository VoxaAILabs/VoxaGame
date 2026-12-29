import { decodeStandardPngRgba } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { encodeProceduralPng } from "./environment-asset-compiler.js";

it("rejects truncated RGB pixels before encoding any uninitialized bytes", () => {
  expect(() => encodeProceduralPng(1, 1, Uint8Array.of(10, 20))).toThrow(RangeError);
});

it("rejects excess bytes, unsupported channels and invalid dimensions", () => {
  const rgb = Uint8Array.of(10, 20, 30);
  expect(() => encodeProceduralPng(1, 1, new Uint8Array(4))).toThrow(RangeError);
  for (const channels of [0, 1, 2, 5, 3.5]) {
    expect(() => encodeProceduralPng(1, 1, rgb, channels as 3)).toThrow(/channels/i);
  }
  for (const bad of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => encodeProceduralPng(bad, 1, rgb)).toThrow(/dimensions/i);
    expect(() => encodeProceduralPng(1, bad, rgb)).toThrow(/dimensions/i);
  }
  expect(() => encodeProceduralPng(1, 1, new Uint16Array(2) as unknown as Uint8Array, 4)).toThrow(TypeError);
});

it("counts row filters in the byte limit and rejects unsafe products before allocation", () => {
  const empty = new Uint8Array();
  expect(() => encodeProceduralPng(4096, 4096, empty, 4)).toThrow(/limit/i);
  expect(() => encodeProceduralPng(Number.MAX_SAFE_INTEGER, 2, empty)).toThrow(/limit/i);
});

it.each([3, 4] as const)("preserves exact bytes in a %i-channel pixel view", (channels) => {
  const source = Uint8Array.from({ length: channels * 6 + 2 }, (_, i) => i * 17);
  const pixels = source.subarray(1, -1);
  const encoded = encodeProceduralPng(3, 2, pixels, channels);
  expect(decodeStandardPngRgba(Buffer.from(encoded))).toEqual({ width: 3, height: 2, channels, pixels });
  expect(encodeProceduralPng(3, 2, pixels, channels)).toEqual(encoded);
});
