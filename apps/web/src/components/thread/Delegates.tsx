import { selectDelegates } from "@tide/client";
import type { Thread } from "@tide/contracts";
import { useShallow } from "zustand/react/shallow";
import { useModel } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Popover } from "../ui/Popover.tsx";
import { StatusGlyph } from "../ui/StatusGlyph.tsx";
import { ProviderLogo } from "../ui/ProviderLogo.tsx";
import { PROVIDER_LABELS } from "../../lib/vocab.ts";
import styles from "./ThreadHeader.module.css";

/** "n delegated": the threads this one spawned, with a jump into each. */
export function DelegatesPopover({ threadId }: { threadId: string }) {
  // the delegate threads themselves (stable objects): a delta anywhere renders nothing here
  const delegates = useModel(useShallow((s) => selectDelegates(s.model, threadId)));
  const selectThread = useUi((s) => s.selectThread);
  if (delegates.length === 0) return null;
  return (
    <Popover variant="quiet" label={
        <>
          <Icon name="branch" size={12} />
          {delegates.length} delegated
        </>
      } title="Threads this one delegated">
      {(close) => (
        <ul className={styles.delegates}>
          {delegates.map((d: Thread) => (
            <li key={d.id}>
              <Button
                variant="quiet"
                className={styles.delegateRow}
                onClick={() => {
                  close();
                  selectThread(d.id);
                }}
              >
                <StatusGlyph status={d.status} {...(d.attention ? { attention: d.attention } : {})} />
                <span className={styles.delegateTitle}>{d.title}</span>
                <span className={styles.stat}>
                  <ProviderLogo provider={d.provider} size={12} />
                  {PROVIDER_LABELS[d.provider]}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  );
}

/** The other end of the link: where a delegate came from. */
export function DelegatedBy({ parentThreadId }: { parentThreadId: string }) {
  const parent = useModel((s) => s.model.threads[parentThreadId]);
  const selectThread = useUi((s) => s.selectThread);
  return (
    <button type="button" className={styles.delegatedBy} onClick={() => selectThread(parentThreadId)}>
      delegated by {parent?.title ?? parentThreadId}
    </button>
  );
}
