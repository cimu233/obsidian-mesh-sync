import { describe, expect, it } from "vitest";
import { deriveWebKey, signText, verifyText, WebEncryptedCodec } from "../src/webCrypto";

describe("cross-platform encrypted protocol", () => {
  it("round-trips in Web Crypto and rejects tampering", async () => {
    const codec = new WebEncryptedCodec(await deriveWebKey("a sufficiently long shared key"));
    const encoded = await codec.encode({ type: "ping", at: 456 });
    expect(encoded.includes('"at":456')).toBe(false);
    expect(await codec.decode(encoded)).toEqual({ type: "ping", at: 456 });
    const envelope = JSON.parse(encoded) as { iv: string; data: string };
    envelope.data = `${envelope.data.slice(0, -4)}AAAA`;
    await expect(codec.decode(JSON.stringify(envelope))).rejects.toThrow();
  });

  it("authenticates discovery text", async () => {
    const key = await deriveWebKey("a sufficiently long shared key");
    const signature = await signText(key, "discovery-body");
    expect(await verifyText(key, "discovery-body", signature)).toBe(true);
    expect(await verifyText(key, "changed-body", signature)).toBe(false);
  });
});
