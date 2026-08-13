import { describe, expect, it } from "vitest";
import { createPairingUrl, parsePairingData } from "../src/pairing";

describe("QR pairing payload", () => {
  it("round-trips the vault, host, port, and key into safe receive mode", () => {
    const url = new URL(createPairingUrl({
      vault: "SecondBrain",
      host: "192.168.6.221",
      port: 42179,
      key: "shared pairing key 1234",
      mode: "receive-only",
      baseline: "desktop"
    }));
    const data = Object.fromEntries(url.searchParams.entries());
    expect(parsePairingData({ action: "mesh-sync-pair", ...data })).toEqual({
      vault: "SecondBrain",
      host: "192.168.6.221",
      port: 42179,
      key: "shared pairing key 1234",
      mode: "receive-only",
      baseline: "desktop"
    });
  });

  it("rejects public addresses and malformed payloads", () => {
    expect(() => parsePairingData({ action: "mesh-sync-pair", version: "1", vault: "SecondBrain", host: "8.8.8.8", port: "42179", key: "shared pairing key 1234" })).toThrow(/private LAN address/);
  });
});
