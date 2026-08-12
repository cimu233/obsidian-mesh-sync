import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DiscoveryPacket, SyncMessage } from "./types";

const KEY_SALT = "cimu-lan-sync-v1";

export function deriveKey(syncKey: string): Buffer {
  if (syncKey.trim().length < 12) throw new Error("Sync key must contain at least 12 characters");
  return scryptSync(syncKey, KEY_SALT, 32);
}

export function deriveVaultId(key: Buffer, vaultName: string): string {
  return createHmac("sha256", key).update(`vault:${vaultName}`).digest("hex").slice(0, 24);
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export class EncryptedCodec {
  constructor(private readonly key: Buffer) {}

  encode(message: SyncMessage): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final()]);
    const envelope = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64")
    };
    return Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8");
  }

  decode(line: Buffer): SyncMessage {
    const envelope = JSON.parse(line.toString("utf8")) as { iv: string; tag: string; data: string };
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, "base64")),
      decipher.final()
    ]);
    return JSON.parse(plaintext.toString("utf8")) as SyncMessage;
  }
}

function discoveryBody(packet: Omit<DiscoveryPacket, "signature">): string {
  return [packet.type, packet.protocol, packet.deviceId, packet.deviceName, packet.vaultId, packet.tcpPort, packet.sentAt].join("|");
}

export function signDiscovery(packet: Omit<DiscoveryPacket, "signature">, key: Buffer): DiscoveryPacket {
  return { ...packet, signature: createHmac("sha256", key).update(discoveryBody(packet)).digest("base64url") };
}

export function verifyDiscovery(packet: DiscoveryPacket, key: Buffer): boolean {
  const { signature, ...body } = packet;
  const expected = createHmac("sha256", key).update(discoveryBody(body)).digest();
  const actual = Buffer.from(signature, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
