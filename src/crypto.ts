import type { Buffer as NodeBuffer } from "node:buffer";
import type { DiscoveryPacket, SyncMessage } from "./types";

declare const require: NodeJS.Require;
const { Buffer: DesktopBuffer } = require("node:buffer") as typeof import("node:buffer");
const { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } = require("node:crypto") as typeof import("node:crypto");

const KEY_SALT = "cimu-lan-sync-v1";

export function deriveKey(syncKey: string): NodeBuffer {
  if (syncKey.trim().length < 12) throw new Error("Sync key must contain at least 12 characters");
  return scryptSync(syncKey, KEY_SALT, 32);
}

export function deriveVaultId(key: NodeBuffer, vaultName: string): string {
  return createHmac("sha256", key).update(`vault:${vaultName}`).digest("hex").slice(0, 24);
}

export function sha256(data: NodeBuffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export class EncryptedCodec {
  constructor(private readonly key: NodeBuffer) {}

  encode(message: SyncMessage): NodeBuffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = DesktopBuffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final()]);
    const envelope = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64")
    };
    return DesktopBuffer.from(`${JSON.stringify(envelope)}\n`, "utf8");
  }

  decode(line: Uint8Array): SyncMessage {
    const envelope = JSON.parse(DesktopBuffer.from(line).toString("utf8")) as { iv: string; tag: string; data: string };
    const decipher = createDecipheriv("aes-256-gcm", this.key, DesktopBuffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(DesktopBuffer.from(envelope.tag, "base64"));
    const plaintext = DesktopBuffer.concat([
      decipher.update(DesktopBuffer.from(envelope.data, "base64")),
      decipher.final()
    ]);
    return JSON.parse(plaintext.toString("utf8")) as SyncMessage;
  }
}

function discoveryBody(packet: Omit<DiscoveryPacket, "signature">): string {
  return [packet.type, packet.protocol, packet.deviceId, packet.deviceName, packet.vaultId, packet.tcpPort, packet.sentAt].join("|");
}

export function signDiscovery(packet: Omit<DiscoveryPacket, "signature">, key: NodeBuffer): DiscoveryPacket {
  return { ...packet, signature: createHmac("sha256", key).update(discoveryBody(packet)).digest("base64url") };
}

export function verifyDiscovery(packet: DiscoveryPacket, key: NodeBuffer): boolean {
  const { signature, ...body } = packet;
  const expected = createHmac("sha256", key).update(discoveryBody(body)).digest();
  const actual = DesktopBuffer.from(signature, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
