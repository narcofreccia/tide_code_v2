import { PushSubscriptionError, type PushService } from "../push/service.ts";
import { RpcException, type RpcRouter } from "./router.ts";

export function registerPushHandlers(router: RpcRouter, push?: PushService): void {
  const service = (): PushService => {
    if (push === undefined) throw new RpcException("conflict", "Web Push is unavailable");
    return push;
  };

  router.register("push.vapidKey", async () => ({
    publicKey: push?.publicKey() ?? "",
    enabled: push !== undefined,
    subscriptions: push?.count() ?? 0,
  }));

  router.register("push.subscribe", async ({ subscription, label }) => {
    const active = service();
    try {
      active.subscribe(subscription, label === undefined ? undefined : { label });
    } catch (err) {
      if (err instanceof PushSubscriptionError) throw new RpcException(err.code, err.message);
      throw err;
    }
    return { ok: true, count: active.count() };
  });

  router.register("push.unsubscribe", async ({ endpoint }) => {
    const active = service();
    active.unsubscribe(endpoint);
    return { ok: true, count: active.count() };
  });

  router.register("push.test", ({ endpoint }) => service().sendTest(endpoint));
}
