import { createCipheriv, createECDH, ECDH, hkdfSync, randomBytes } from "node:crypto";
import type { WebPushSubscription } from "@tide/contracts";

const CURVE = "prime256v1";
const RECORD_SIZE = 4096;
const HEADER_SIZE = 86;
const TAG_SIZE = 16;

function decode(value: string, size: number): Buffer {
  const data = Buffer.from(value, "base64url");
  if (data.length !== size || data.toString("base64url") !== value.replace(/=+$/, "") || !/^[\w-]+={0,2}$/.test(value)) {
    throw new Error("invalid Web Push key encoding");
  }
  return data;
}

export function decodeSubscriberKeys(keys: WebPushSubscription["keys"]): { publicKey: Buffer; auth: Buffer } {
  const publicKey = decode(keys.p256dh, 65);
  const auth = decode(keys.auth, 16);
  if (publicKey[0] !== 4) throw new Error("invalid uncompressed Web Push public key");
  // convertKey also checks that the point is on the curve.
  ECDH.convertKey(publicKey, CURVE);
  return { publicKey, auth };
}

/** RFC 8291 uses a single RFC 8188 record terminated by 0x02. */
export function encryptWebPush(plaintext: Uint8Array, keys: WebPushSubscription["keys"]): Buffer {
  if (plaintext.byteLength > RECORD_SIZE - HEADER_SIZE - TAG_SIZE - 1) throw new Error("Web Push payload is too large");
  const { publicKey, auth } = decodeSubscriberKeys(keys);
  const salt = randomBytes(16);
  const sender = createECDH(CURVE);
  const senderKey = sender.generateKeys();
  const secret = sender.computeSecret(publicKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, senderKey]);
  const ikm = Buffer.from(hkdfSync("sha256", secret, auth, info, 32));
  const key = hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12);

  const header = Buffer.alloc(HEADER_SIZE);
  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = senderKey.length;
  senderKey.copy(header, 21);
  const cipher = createCipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
  return Buffer.concat([header, cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}
