import { useEffect, useState } from "react";
import { envOpt } from "../components/fleet/envView.ts";
import { envOfThread } from "./environments.ts";
import { call, storeForThread, useModel } from "./model.ts";

export type CompactBodyKind = "reasoning" | "handoff" | "plan";

const inflight = new Map<string, Promise<string>>();

/**
 * Fetches the full body of a snapshot-compacted reasoning, handoff, or plan item once,
 * writes it back into the owning store (or `useModel` in test harnesses), and deduplicates
 * concurrent requests.
 */
export async function hydrateItemBody(kind: CompactBodyKind, id: string, threadId: string): Promise<string> {
  const key = `${kind}:${id}`;
  const existing = inflight.get(key);
  if (existing !== undefined) return existing;
  const run = (async () => {
    const envId = envOfThread(threadId);
    const { text } = await call("thread.itemBody", { kind, id }, envOpt(envId));
    const store = storeForThread(threadId);
    if (store?.hydrateItemBody) {
      store.hydrateItemBody(kind, id, text);
    } else {
      useModel.setState((s) => {
        const m = s.model;
        if (kind === "reasoning") {
          const prev = m.messages[id];
          if (!prev) return s;
          const next = { ...prev, reasoning: text };
          delete next.reasoningCompacted;
          return { model: { ...m, messages: { ...m.messages, [id]: next } } };
        }
        if (kind === "handoff") {
          const prev = m.handoffs[id];
          if (!prev) return s;
          const next = { ...prev, text };
          delete next.textCompacted;
          return { model: { ...m, handoffs: { ...m.handoffs, [id]: next } } };
        }
        const prev = m.plans[id];
        if (!prev) return s;
        const next = { ...prev, markdown: text };
        delete next.markdownCompacted;
        return { model: { ...m, plans: { ...m.plans, [id]: next } } };
      });
    }
    return text;
  })().finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

/** Triggers on-demand hydration when an item is expanded while still compacted. */
export function useHydratedBody(
  kind: CompactBodyKind,
  id: string,
  threadId: string,
  compacted: boolean | undefined,
  open: boolean,
): { loading: boolean; error: string | undefined; retry: () => void } {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open || compacted !== true) return;
    let alive = true;
    setLoading(true);
    setError(undefined);
    void hydrateItemBody(kind, id, threadId)
      .then(() => {
        if (alive) setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "Could not load full text");
      });
    return () => {
      alive = false;
    };
  }, [kind, id, threadId, compacted, open, attempt]);

  return { loading, error, retry: () => setAttempt((n) => n + 1) };
}
