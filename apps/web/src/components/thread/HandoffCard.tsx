import { memo, useState } from "react";
import type { Handoff, ProviderKind, ProviderStatusDto, Turn } from "@tide/contracts";
import { useHydratedBody } from "../../state/itemBodies.ts";
import { useProviders } from "../../state/providers.ts";
import { PROVIDER_LABELS } from "../../lib/vocab.ts";
import { Icon } from "../ui/Icon.tsx";
import { Pill } from "../ui/Pill.tsx";
import { ProviderLogo, brandToneClass } from "../ui/ProviderLogo.tsx";
import { TimelineDivider } from "./TimelineDivider.tsx";
import styles from "./HandoffCard.module.css";
import { plural } from "../../lib/format.ts";

/** `covers 6 turns, 2 omitted`, or once the judge refined it `12 items, 9 kept by judge (jev 0.87), 3 dropped` */
export function handoffCoverage(handoff: Handoff): string {
  const j = handoff.judge;
  if (j !== undefined) return `${j.kept + j.dropped} items, ${j.kept} kept by judge (${j.source} ${j.confidence.toFixed(2)}), ${j.dropped} dropped`;
  const n = handoff.coveredTurnIds.length;
  const m = handoff.omittedTurnIds.length;
  return `covers ${plural(n, "turn")}, ${m} omitted`;
}

/**
 * What to call one side of a handoff: the harness's own label for the model ("Fable 5.2"),
 * the raw model id when the harness does not list it, else the harness name.
 */
export function handoffSideName(providers: readonly ProviderStatusDto[], kind: ProviderKind, model: string | undefined): string {
  if (model === undefined || model === "") return PROVIDER_LABELS[kind];
  for (const p of providers) {
    if (p.kind !== kind) continue;
    const listed = p.models.find((m) => m.id === model);
    if (listed !== undefined) return listed.label;
  }
  return model;
}

function Side({ kind, name }: { kind: ProviderKind; name: string }) {
  return (
    <span className={styles.side}>
      <ProviderLogo provider={kind} size={14} />
      <span className={brandToneClass(kind)}>{name}</span>
    </span>
  );
}

/**
 * The seam where a thread changed harness or model, or was forked: a centred divider
 * `⇄ Context handoff  [mark] Fable 5.2 → [mark] 4 Neon`. It opens to the history the next
 * harness was given (hydrated in full on open when the snapshot was compacted).
 */
export const HandoffCard = memo(function HandoffCard({ handoff, delivery }: { handoff: Handoff; delivery: Turn["handoffDelivery"] }) {
  const [open, setOpen] = useState(false);
  const providers = useProviders();
  const hydrated = useHydratedBody("handoff", handoff.id, handoff.threadId, handoff.textCompacted, open);
  const from = handoff.fromProvider;
  const fromName = from === undefined ? undefined : handoffSideName(providers, from, handoff.fromModel);
  const toName = handoffSideName(providers, handoff.toProvider, handoff.toModel);
  const mode = handoff.mode === "summary" ? "summary brief" : "verbatim";
  return (
    <TimelineDivider
      icon="arrowsSwap"
      label="Context handoff"
      testId="handoff"
      expanded={open}
      onClick={() => setOpen(!open)}
      detail={
        <span className={styles.route} aria-label={fromName === undefined ? `to ${toName}` : `${fromName} to ${toName}`}>
          {from === undefined || fromName === undefined ? null : (
            <>
              <Side kind={from} name={fromName} />
              <Icon name="arrowRight" size={12} className={styles.arrow} />
            </>
          )}
          <Side kind={handoff.toProvider} name={toName} />
        </span>
      }
    >
      <div className={styles.facts}>
        <Pill tone={handoff.mode === "summary" ? "accent" : "idle"}>{mode}</Pill>
        <Pill>{handoff.strategy}</Pill>
        {delivery === undefined ? null : <Pill tone="accent">{delivery}</Pill>}
        <span className={styles.meta}>{handoffCoverage(handoff)}</span>
        {handoff.summaryModel === undefined ? null : <span className={styles.meta}>brief by {handoff.summaryModel}</span>}
      </div>
      <pre className={styles.text}>
        {hydrated.loading ? `${handoff.text}\n\nLoading full handoff…` : handoff.text}
        {hydrated.error === undefined ? null : `\n\n(${hydrated.error})`}
      </pre>
    </TimelineDivider>
  );
});
