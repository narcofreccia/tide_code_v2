import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { readPushJson, writePushJson } from "./storage.ts";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

function encodePublicKey(key: KeyObject): string {
  const { x, y, crv } = key.export({ format: "jwk" });
  if (crv !== "P-256" || x === undefined || y === undefined) throw new Error("invalid VAPID signing key");
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
}

export function loadVapidKeys(dataDir: string): VapidKeys {
  const path = dataDir === ":memory:" ? undefined : join(dataDir, "vapid.json");
  const stored = path === undefined ? undefined : readPushJson(path);
  if (stored !== undefined) {
    const keys = stored as Partial<VapidKeys> | null;
    if (typeof keys?.privateKey !== "string" || keys.publicKey !== encodePublicKey(createPublicKey(keys.privateKey))) {
      throw new Error("invalid stored VAPID keys");
    }
    return { publicKey: keys.publicKey, privateKey: keys.privateKey };
  }

  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keys = {
    publicKey: encodePublicKey(pair.publicKey),
    privateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  if (path !== undefined) writePushJson(path, keys);
  return keys;
}

export function buildVapidAuthHeader(endpoint: string, subject: string, keys: VapidKeys, nowSec = Math.floor(Date.now() / 1000)): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ typ: "JWT", alg: "ES256" });
  const claims = encode({ aud: new URL(endpoint).origin, exp: nowSec + 12 * 3600, sub: subject });
  const input = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(input), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${input}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}
