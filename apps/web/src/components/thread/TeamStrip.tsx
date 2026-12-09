import { selectTeamStages, type TeamStageStatus } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { worktreeNote } from "../../lib/teamActions.ts";
import { PROVIDER_LABELS, threadHarnessLabel } from "../../lib/vocab.ts";
import { useProvidersSnapshot } from "../../state/providers.ts";
import { useModel } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import { Icon } from "../ui/Icon.tsx";
import styles from "./TeamStrip.module.css";

const STATUS_WORDS: Record<TeamStageStatus, string> = {
  pending: "not started",
  running: "running",
  "needs-you": "needs you",
  done: "done",
  error: "error",
};

const STATUS_GLYPHS: Record<TeamStageStatus, string> = {
  pending: "○",
  running: "●",
  "needs-you": "◐",
  done: "✓",
  error: "✕",
};

/** The pipeline of a team run: one chip per stage, stage 1 being the lead itself. */
export function TeamStrip({ thread }: { thread: Thread }) {
  useModel((s) => s.model.threads);
  const stages = selectTeamStages(useModel.getState().model, thread.id);
  const selectThread = useUi((s) => s.selectThread);
  const providers = useProvidersSnapshot();
  if (thread.team === undefined || stages.length === 0) return null;
  const all = thread.team.stages;
  return (
    <nav className={styles.strip} aria-label={`Team ${thread.team.name}`}>
      <span className={styles.name}>{thread.team.name}</span>
      {stages.map(({ stage, thread: stageThread, status }, i) => {
        // the stage names a kind; the thread it ran in knows the account
        const harness = stageThread?.providerId === undefined ? PROVIDER_LABELS[stage.provider] : threadHarnessLabel(providers, stageThread);
        return (
        <span key={stage.key} className={styles.item}>
          {i > 0 ? <Icon name="chevronRight" size={12} className={`${styles.arrow}`} /> : null}
          <button
            type="button"
            className={styles.chip}
            data-status={status}
            disabled={stageThread === undefined}
            title={`${stage.role} · ${STATUS_WORDS[status]} · ${worktreeNote(all, i)}`}
            aria-label={`${stage.role}, ${harness}, ${STATUS_WORDS[status]}`}
            onClick={() => stageThread && selectThread(stageThread.id)}
          >
            <span aria-hidden="true">{STATUS_GLYPHS[status]}</span>
            {stage.role} · {harness}
          </button>
        </span>
        );
      })}
    </nav>
  );
}
