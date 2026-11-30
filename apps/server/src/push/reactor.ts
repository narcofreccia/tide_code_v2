import type { EventRecord } from "@tide/contracts";
import type { Engine } from "../orchestration/engine.ts";
import type { PushService } from "./service.ts";

interface PushReactorOptions {
  engine: Pick<Engine, "getModel" | "subscribe">;
  push: Pick<PushService, "sendToAll">;
  log?: (message: string) => void;
}

interface Notice {
  threadId: string;
  title: string;
  kind: "approval" | "user-input" | "plan" | "error" | "limited";
}

export class PushReactor {
  #options: PushReactorOptions;
  #seenActivities = new Set<string>();
  #unsubscribe: () => void;
  #abort = new AbortController();

  constructor(options: PushReactorOptions) {
    this.#options = options;
    for (const activity of Object.values(options.engine.getModel().activities)) {
      if (activity.kind === "approval" || activity.kind === "user-input") this.#seenActivities.add(activity.id);
    }
    this.#unsubscribe = options.engine.subscribe(({ event }) => {
      const notice = this.#notice(event);
      if (notice !== undefined) void this.#send(notice);
    });
  }

  close(): void {
    this.#unsubscribe();
    this.#abort.abort();
    this.#seenActivities.clear();
  }

  #notice(event: EventRecord["event"]): Notice | undefined {
    switch (event.type) {
      case "activity.upserted": {
        const a = event.activity;
        if (a.kind !== "approval" && a.kind !== "user-input") return;
        if (this.#seenActivities.has(a.id)) return;
        this.#seenActivities.add(a.id);
        if (a.status !== "pending") return;
        return { threadId: a.threadId, kind: a.kind, title: a.kind === "approval" ? "Approval requested" : "Question from Tide" };
      }
      case "plan.proposed":
        return { threadId: event.plan.threadId, kind: "plan", title: "Plan ready for review" };
      case "turn.settled":
        if (event.status !== "error") return;
        return { threadId: event.threadId, kind: "error", title: "Turn failed" };
      case "thread.limited":
        return { threadId: event.threadId, kind: "limited", title: "Thread reached a usage limit" };
    }
  }

  async #send(notice: Notice): Promise<void> {
    const { threadId } = notice;
    const thread = this.#options.engine.getModel().threads[threadId];
    if (thread === undefined) return;
    try {
      await this.#options.push.sendToAll({
        ...notice,
        body: thread.title.slice(0, 160),
        projectId: thread.projectId,
        url: `/#/thread/${threadId}`,
      }, { signal: this.#abort.signal });
    } catch {
      this.#options.log?.("[push] notification delivery failed");
    }
  }
}
