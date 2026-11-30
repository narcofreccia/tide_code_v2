import { afterEach, describe, expect, it, vi } from "vitest";
import { setRpcCaller } from "../state/model.ts";
import { disableWebPush, enableWebPush, isWebPushSupported, sendTestWebPush, urlBase64ToUint8Array } from "./webPush.ts";

describe("web push helpers", () => {
  afterEach(() => {
    setRpcCaller(undefined);
    vi.restoreAllMocks();
  });

  it("decodes base64url VAPID keys", () => {
    expect([...urlBase64ToUint8Array("AQID-_8")]).toEqual([1, 2, 3, 251, 255]);
  });

  it("detects browser support", () => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
    Object.defineProperty(window, "PushManager", { configurable: true, value: {} });
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn() });
    expect(isWebPushSupported()).toBe(true);
  });

  it("enables, disables, and sends a test notification through RPC", async () => {
    const subscription = {
      endpoint: "https://push.example/sub/1",
      toJSON: () => ({ keys: { p256dh: "public-key", auth: "auth-key" } }),
      unsubscribe: vi.fn().mockResolvedValue(true),
    } as unknown as PushSubscription;
    const getSubscription = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(subscription);
    const registration = { pushManager: { getSubscription, subscribe: vi.fn().mockResolvedValue(subscription) } };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: vi.fn().mockResolvedValue(registration), getRegistration: vi.fn().mockResolvedValue(registration) },
    });
    Object.defineProperty(window, "PushManager", { configurable: true, value: {} });
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn() });
    const caller = vi.fn(async (method: string) => {
      if (method === "push.vapidKey") return { publicKey: "AQID", enabled: true, subscriptions: 0 };
      if (method === "push.subscribe") return { ok: true, count: 1 };
      if (method === "push.unsubscribe") return { ok: true, count: 0 };
      return { sent: 1, failed: 0 };
    });
    setRpcCaller(caller as never);

    await expect(enableWebPush("Laptop")).resolves.toEqual({ endpoint: subscription.endpoint, count: 1 });
    expect(caller).toHaveBeenNthCalledWith(2, "push.subscribe", {
      subscription: { endpoint: subscription.endpoint, keys: { p256dh: "public-key", auth: "auth-key" } }, label: "Laptop",
    });
    await expect(disableWebPush()).resolves.toEqual({ ok: true, count: 0 });
    expect(subscription.unsubscribe).toHaveBeenCalledOnce();
    await expect(sendTestWebPush()).resolves.toEqual({ sent: 1, failed: 0 });
  });
});
