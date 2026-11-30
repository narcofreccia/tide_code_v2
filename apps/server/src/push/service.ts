import { join } from "node:path";
import { WebPushSubscription } from "@tide/contracts";
import { Check } from "typebox/value";
import { decodeSubscriberKeys, encryptWebPush } from "./encrypt.ts";
import { readPushJson, writePushJson } from "./storage.ts";
import { buildVapidAuthHeader, loadVapidKeys, type VapidKeys } from "./vapid.ts";

interface SubscriptionMeta {
  label?: string;
}

interface StoredSubscription extends WebPushSubscription, SubscriptionMeta {}

interface PushServiceOptions {
  dataDir: string;
  subject?: string;
  fetch?: typeof fetch;
}

interface DeliveryOptions {
  endpoint?: string;
  signal?: AbortSignal;
}

const MAX_SUBSCRIPTIONS = 64;
const DEFAULT_SUBJECT = "https://github.com/narcofreccia/tide_code_v2";

export class PushSubscriptionError extends Error {
  readonly code: "invalid-params" | "conflict";

  constructor(code: PushSubscriptionError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export class PushService {
  #keys: VapidKeys;
  #path: string | undefined;
  #subscriptions = new Map<string, StoredSubscription>();
  #subject: string;
  #fetch: typeof fetch;
  #testTransport: boolean;

  constructor(options: PushServiceOptions) {
    this.#keys = loadVapidKeys(options.dataDir);
    this.#subject = options.subject ?? DEFAULT_SUBJECT;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#testTransport = options.fetch !== undefined;
    if (options.dataDir !== ":memory:") {
      this.#path = join(options.dataDir, "push-subscriptions.json");
      const stored = readPushJson(this.#path);
      if (stored !== undefined) {
        if (!Array.isArray(stored) || stored.length > MAX_SUBSCRIPTIONS) throw new Error("invalid stored Web Push subscriptions");
        for (const sub of stored) {
          this.#validate(sub);
          this.#subscriptions.set(sub.endpoint, sub);
        }
      }
    }
  }

  publicKey(): string {
    return this.#keys.publicKey;
  }

  count(): number {
    return this.#subscriptions.size;
  }

  subscribe(sub: WebPushSubscription, meta?: SubscriptionMeta): void {
    this.#validate(sub);
    if (!this.#subscriptions.has(sub.endpoint) && this.count() >= MAX_SUBSCRIPTIONS) {
      throw new PushSubscriptionError("conflict", "Web Push subscription limit reached");
    }
    const next = new Map(this.#subscriptions);
    next.set(sub.endpoint, {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      ...(meta?.label !== undefined ? { label: meta.label } : {}),
    });
    this.#save(next);
  }

  unsubscribe(endpoint: string): void {
    if (!this.#subscriptions.has(endpoint)) return;
    const next = new Map(this.#subscriptions);
    next.delete(endpoint);
    this.#save(next);
  }

  async sendToAll(payload: object, opts: DeliveryOptions = {}): Promise<{ sent: number; failed: number }> {
    const plaintext = Buffer.from(JSON.stringify(payload));
    const targets = [...this.#subscriptions.values()].filter((sub) => opts.endpoint === undefined || sub.endpoint === opts.endpoint);
    const results = await Promise.allSettled(targets.map(async (sub) => {
      const timeout = AbortSignal.timeout(10_000);
      const response = await this.#fetch(sub.endpoint, {
        method: "POST",
        redirect: "error",
        signal: opts.signal === undefined ? timeout : AbortSignal.any([opts.signal, timeout]),
        headers: {
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "60",
          Urgency: "high",
          Authorization: buildVapidAuthHeader(sub.endpoint, this.#subject, this.#keys),
        },
        body: Uint8Array.from(encryptWebPush(plaintext, sub.keys)),
      });
      if ((response.status === 404 || response.status === 410) && this.#subscriptions.get(sub.endpoint) === sub) {
        this.unsubscribe(sub.endpoint);
      }
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    }));
    const sent = results.filter((r) => r.status === "fulfilled" && r.value).length;
    return { sent, failed: results.length - sent };
  }

  sendTest(endpoint?: string): Promise<{ sent: number; failed: number }> {
    return this.sendToAll({ title: "Tide", body: "Web Push is working.", kind: "test", url: "/" }, endpoint === undefined ? {} : { endpoint });
  }

  #validate(sub: unknown): asserts sub is WebPushSubscription {
    if (!Check(WebPushSubscription, sub)) throw new PushSubscriptionError("invalid-params", "invalid Web Push subscription");
    const endpoint = URL.parse(sub.endpoint);
    if (endpoint === null || endpoint.username || endpoint.password || sub.endpoint.includes("#") ||
      (endpoint.protocol !== "https:" && !(this.#testTransport && endpoint.protocol === "http:"))) {
      throw new PushSubscriptionError("invalid-params", "Web Push endpoint must be an HTTPS URL");
    }
    try {
      decodeSubscriberKeys(sub.keys);
    } catch {
      throw new PushSubscriptionError("invalid-params", "invalid Web Push subscription keys");
    }
  }

  #save(next: Map<string, StoredSubscription>): void {
    if (this.#path !== undefined) writePushJson(this.#path, [...next.values()]);
    this.#subscriptions = next;
  }
}
