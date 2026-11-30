import { call } from "../state/model.ts";

export function isWebPushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const decoded = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  return registration ? registration.pushManager.getSubscription() : null;
}

export async function enableWebPush(label?: string): Promise<{ endpoint: string; count: number }> {
  if (!isWebPushSupported()) throw new Error("Web Push is not supported in this browser");
  const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission was not granted");

  const { publicKey } = await call("push.vapidKey", {});
  const registration = await navigator.serviceWorker.register("/sw.js", { type: "module" });
  const subscription = await registration.pushManager.getSubscription()
    ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!p256dh || !auth) throw new Error("Browser returned an incomplete push subscription");
  const result = await call("push.subscribe", {
    subscription: { endpoint: subscription.endpoint, keys: { p256dh, auth } },
    ...(label ? { label } : {}),
  });
  return { endpoint: subscription.endpoint, count: result.count };
}

export async function disableWebPush(): Promise<{ ok: boolean; count: number }> {
  const subscription = await getCurrentPushSubscription();
  if (!subscription) return { ok: true, count: 0 };
  const result = await call("push.unsubscribe", { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
  return result;
}

export function sendTestWebPush(): Promise<{ sent: number; failed: number }> {
  return call("push.test", {});
}
