import { cacheName, isStaleCache, strategyFor } from "./policy.ts";

declare const __BUILD_ID__: string;

/** Minimal worker-scope surface: the app tsconfig carries DOM, not WebWorker, types. */
interface FetchEventLike extends Event {
  request: Request;
  respondWith(response: Promise<Response>): void;
}
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface PushEventLike extends ExtendableEventLike {
  data?: { json(): unknown; text(): string };
}
interface NotificationClickEventLike extends ExtendableEventLike {
  notification: { close(): void; data?: { url?: string; threadId?: string } };
}
interface WindowClientLike {
  url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}
interface WorkerScope {
  location: Location;
  skipWaiting(): Promise<void>;
  registration: { showNotification(title: string, options?: NotificationOptions & { data?: unknown }): Promise<void> };
  clients: {
    claim(): Promise<void>;
    matchAll(opts?: { type?: string; includeUncontrolled?: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(type: "install" | "activate", fn: (e: ExtendableEventLike) => void): void;
  addEventListener(type: "fetch", fn: (e: FetchEventLike) => void): void;
  addEventListener(type: "push", fn: (e: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", fn: (e: NotificationClickEventLike) => void): void;
}

const scope = self as unknown as WorkerScope;
const CACHE = cacheName(__BUILD_ID__);

scope.addEventListener("install", (event) => {
  // activate immediately; the page toasts "new version, reload" on controllerchange
  event.waitUntil(scope.skipWaiting());
});

scope.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => isStaleCache(n, CACHE)).map((n) => caches.delete(n))))
      .then(() => scope.clients.claim()),
  );
});

async function store(request: Request, response: Response): Promise<void> {
  if (!response.ok) return;
  const cache = await caches.open(CACHE);
  await cache.put(request, response);
}

scope.addEventListener("fetch", (event) => {
  const { request } = event;
  const kind = strategyFor(new URL(request.url), request.method, scope.location.origin);
  if (kind === "bypass") return;
  if (kind === "cache-first") {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ??
          fetch(request).then((res) => {
            void store(request, res.clone());
            return res;
          }),
      ),
    );
    return;
  }
  event.respondWith(
    fetch(request)
      .then((res) => {
        void store(request.mode === "navigate" ? new Request("/") : request, res.clone());
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(request.mode === "navigate" ? "/" : request);
        return hit ?? Response.error();
      }),
  );
});

scope.addEventListener("push", (event) => {
  let payload: { title?: string; body?: string; tag?: string; url?: string; threadId?: string } = {};
  if (event.data) {
    try {
      payload = (event.data.json() as typeof payload) ?? {};
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title = payload.title || "Tide Code";
  event.waitUntil(
    scope.registration.showNotification(title, {
      body: payload.body || "A thread needs your attention.",
      ...(payload.tag !== undefined ? { tag: payload.tag } : {}),
      data: { url: payload.url || "/", threadId: payload.threadId },
    }),
  );
});

scope.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    scope.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (new URL(client.url).origin === scope.location.origin) {
          return client.focus().then(() => client.navigate?.(url));
        }
      }
      return scope.clients.openWindow(url);
    }),
  );
});
