import { describe, expect, it } from "vitest";
import { deriveKey, EncryptedCodec, signDiscovery, verifyDiscovery } from "../src/crypto";
import { PROTOCOL_VERSION, type DiscoveryPacket } from "../src/types";
import { deriveWebKey, WebEncryptedCodec } from "../src/webCrypto";

describe("encrypted protocol", () => {
  it("round-trips an encrypted message", () => {
    const codec = new EncryptedCodec(deriveKey("a sufficiently long shared key"));
    const encoded = codec.encode({ type: "ping", at: 123 });
    expect(encoded.toString("utf8").includes('"at":123')).toBe(false);
    expect(codec.decode(encoded.subarray(0, -1))).toEqual({ type: "ping", at: 123 });
  });

  it("rejects a modified frame", () => {
    const codec = new EncryptedCodec(deriveKey("a sufficiently long shared key"));
    const envelope = JSON.parse(codec.encode({ type: "ping", at: 123 }).toString("utf8"));
    envelope.data = `${envelope.data.slice(0, -2)}AA`;
    expect(() => codec.decode(Buffer.from(JSON.stringify(envelope)))).toThrow();
  });

  it("authenticates discovery packets", () => {
    const key = deriveKey("a sufficiently long shared key");
    const signed = signDiscovery({
      type: "cimu-lan-sync-discovery",
      protocol: PROTOCOL_VERSION,
      deviceId: "device-a",
      deviceName: "Mac",
      vaultId: "vault",
      tcpPort: 42178,
      sentAt: Date.now()
    }, key);
    expect(verifyDiscovery(signed, key)).toBe(true);
    const changed: DiscoveryPacket = { ...signed, tcpPort: 42179 };
    expect(verifyDiscovery(changed, key)).toBe(false);
  });
});

describe("mobile encrypted protocol", () => {
  it("round-trips in Web Crypto and rejects tampering", async () => {
    const codec = new WebEncryptedCodec(await deriveWebKey("a sufficiently long shared key"));
    const encoded = await codec.encode({ type: "ping", at: 456 });
    expect(encoded.includes('"at":456')).toBe(false);
    expect(await codec.decode(encoded)).toEqual({ type: "ping", at: 456 });
    const envelope = JSON.parse(encoded) as { iv: string; data: string };
    envelope.data = `${envelope.data.slice(0, -4)}AAAA`;
    await expect(codec.decode(JSON.stringify(envelope))).rejects.toThrow();
  });
});
