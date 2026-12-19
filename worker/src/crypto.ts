/// <reference types="@cloudflare/workers-types" />

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Random URL-safe token (32 bytes gives 43 characters). */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function encryptionKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Encrypt with AES-256-GCM: iv.tag.ciphertext, all base64. */
export async function encrypt(secret: string, plain: string): Promise<string> {
  const key = await encryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plain)));
  const body = sealed.slice(0, sealed.length - 16);
  const tag = sealed.slice(sealed.length - 16);
  return [iv, tag, body].map((part) => btoa(String.fromCharCode(...part))).join(".");
}

export async function decrypt(secret: string, sealed: string): Promise<string> {
  const [iv, tag, body] = sealed.split(".");
  if (!iv || !tag || !body) throw new Error("crypto: malformed ciphertext");
  const key = await encryptionKey(secret);
  const data = new Uint8Array([
    ...Uint8Array.from(atob(body), (char) => char.charCodeAt(0)),
    ...Uint8Array.from(atob(tag), (char) => char.charCodeAt(0)),
  ]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Uint8Array.from(atob(iv), (char) => char.charCodeAt(0)) },
    key,
    data,
  );
  return decoder.decode(plain);
}
