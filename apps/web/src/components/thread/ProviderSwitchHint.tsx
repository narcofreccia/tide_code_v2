import { memo } from "react";
import { selectThreadTurns } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { updateThread } from "../../lib/threadActions.ts";
import { useModel } from "../../state/model.ts";
import { useThreadHarnessLabel } from "../../state/providers.ts";
import { Button } from "../ui/Button.tsx";
import styles from "./Composer.module.css";

/**
 * Shown once the thread has turns and either:
 * 1. a context handoff is pending (cross-provider swap or heavy same-provider model swap), or
 * 2. the model changed on the same provider while keeping the live session — offering a one-click
 *    "Hand off to fresh session" override so the user never has to pay an unwanted cold-cache re-read.
 */
export const ProviderSwitchHint = memo(function ProviderSwitchHint({ thread }: { thread: Thread }) {
  const pendingHandoff = useModel((s) =>
    thread.pendingHandoffId === undefined ? undefined : s.model.handoffs[thread.pendingHandoffId],
  );
  const lastTurn = useModel((s) => {
    const turns = selectThreadTurns(s.model, thread.id);
    return turns[turns.length - 1];
  });
  const label = useThreadHarnessLabel(thread);

  if (!lastTurn) return null;

  const providerSwitched = lastTurn.provider !== undefined && lastTurn.provider !== thread.provider;
  if (pendingHandoff !== undefined || providerSwitched) {
    const modeNote =
      pendingHandoff?.mode === "summary"
        ? `Compact handoff brief ready for ${label} (fresh session)`
        : `History will be handed over to ${label} as a compact handoff`;
    return <p className={styles.switchHint}>{modeNote}</p>;
  }

  const modelSwitched =
    thread.status !== "running" &&
    lastTurn.model !== undefined &&
    thread.model !== undefined &&
    thread.model !== "" &&
    lastTurn.model !== thread.model;
  if (!modelSwitched) return null;

  return (
    <p className={styles.switchHint}>
      Switched model on live session ({lastTurn.model} → {thread.model}).{" "}
      <Button
        variant="link"
        onClick={() => updateThread(thread.id, { handoffMode: "handoff" })}
      >
        Hand off to fresh session instead
      </Button>
    </p>
  );
});
