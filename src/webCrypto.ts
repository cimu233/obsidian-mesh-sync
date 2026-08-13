import type { SyncMessage } from "./types";

const KEY_SALT = new TextEncoder().encode("obsidian-mesh-sync-websocket-v1");

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function arrayBufferToBase64(value: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(value));
}

export async function sha256Bytes(value: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const input = value instanceof Uint8Array ? value : new Uint8Array(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function deriveWebKey(syncKey: string): Promise<CryptoKey> {
  if (syncKey.trim().length < 12) throw new Error("Sync key must contain at least 12 characters");
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(syncKey),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: KEY_SALT, iterations: 120_000 },
    material,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
}

export async function deriveWebVaultId(key: CryptoKey, vaultName: string): Promise<string> {
  const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  const vault = new TextEncoder().encode(`vault:${vaultName}`);
  const input = new Uint8Array(rawKey.length + vault.length);
  input.set(rawKey);
  input.set(vault, rawKey.length);
  return (await sha256Bytes(input)).slice(0, 24);
}

export async function signText(key: CryptoKey, value: string): Promise<string> {
  const rawKey = await crypto.subtle.exportKey("raw", key);
  const hmacKey = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return arrayBufferToBase64(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(value)));
}

export async function verifyText(key: CryptoKey, value: string, signature: string): Promise<boolean> {
  const rawKey = await crypto.subtle.exportKey("raw", key);
  const hmacKey = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", hmacKey, base64ToBytes(signature), new TextEncoder().encode(value));
}

interface WebEnvelope {
  iv: string;
  data: string;
}

export class WebEncryptedCodec {
  constructor(private readonly key: CryptoKey) {}

  async encode(message: SyncMessage): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(message));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.key, plaintext);
    return JSON.stringify({ iv: bytesToBase64(iv), data: arrayBufferToBase64(ciphertext) });
  }

  async decode(frame: string): Promise<SyncMessage> {
    const envelope = JSON.parse(frame) as WebEnvelope;
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
      this.key,
      base64ToBytes(envelope.data)
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as SyncMessage;
  }
}
