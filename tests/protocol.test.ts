import { describe, expect, it } from "vitest";
import { LineFrameDecoder } from "../src/protocol";

describe("line frame decoder", () => {
  it("handles fragmented and combined frames", () => {
    const decoder = new LineFrameDecoder();
    expect(decoder.push(Buffer.from("fir"))).toEqual([]);
    expect(decoder.push(Buffer.from("st\nsecond\n"))).toEqual([
      new TextEncoder().encode("first"),
      new TextEncoder().encode("second")
    ]);
  });

  it("limits untrusted frame size", () => {
    const decoder = new LineFrameDecoder(4);
    expect(() => decoder.push(Buffer.from("12345"))).toThrow("too large");
  });
});
