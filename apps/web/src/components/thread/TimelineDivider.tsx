import type { ReactNode } from "react";
import { Icon, type IconName } from "../ui/Icon.tsx";
import styles from "./TimelineDivider.module.css";

export interface TimelineDividerProps {
  icon: IconName;
  label: ReactNode;
  /** muted text after a `·`, or any node (provider marks, model names) */
  detail?: ReactNode;
  tone?: "neutral" | "danger";
  /** makes the centre a button (a handoff opens its drawer) */
  onClick?: (() => void) | undefined;
  expanded?: boolean | undefined;
  /** drawn under the rule while `expanded` */
  children?: ReactNode;
  testId?: string;
}

/**
 * A system moment in the stream (context handoff, run interrupted): a centred label on a
 * hairline that fades out to both sides. Quiet by design — it marks a seam, not content.
 */
export function TimelineDivider({ icon, label, detail, tone = "neutral", onClick, expanded, children, testId }: TimelineDividerProps) {
  const centre = (
    <>
      <Icon name={icon} size={14} className={styles.icon} />
      <span className={styles.label}>{label}</span>
      {detail === undefined || detail === null ? null : <span className={styles.detail}>{detail}</span>}
    </>
  );
  return (
    <li className={styles.divider} data-tone={tone} data-testid={testId}>
      <div className={styles.rule}>
        {onClick === undefined ? (
          <span className={styles.centre}>{centre}</span>
        ) : (
          <button type="button" className={`${styles.centre} ${styles.button}`} aria-expanded={expanded} onClick={onClick}>
            {centre}
          </button>
        )}
      </div>
      {expanded === true && children !== undefined ? <div className={styles.drawer}>{children}</div> : null}
    </li>
  );
}
