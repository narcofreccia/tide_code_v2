import { useId } from "react";
import type { ProviderKind } from "@tide/contracts";
import { PROVIDER_LABELS } from "../../lib/vocab.ts";
import styles from "./ProviderLogo.module.css";

/**
 * Harness brand marks, drawn on a 24×24 grid in the brand accent (`--brand-<kind>`,
 * calibrated per theme in tokens.css). `mono` draws in currentColor for quiet contexts
 * (rail rows). An ACP agent may carry its registry icon (`iconUrl`), shown instead.
 */
export interface ProviderLogoProps {
  provider: ProviderKind;
  /** px */
  size?: number;
  iconUrl?: string | undefined;
  /** currentColor instead of the brand accent */
  mono?: boolean;
  /** when set the mark is meaningful on its own: `role="img"` + `aria-label` */
  label?: string | undefined;
  className?: string | undefined;
}

const TONE: Record<ProviderKind, string> = {
  claude: styles.claude ?? "",
  codex: styles.codex ?? "",
  antigravity: styles.antigravity ?? "",
  opencode: styles.opencode ?? "",
  pi: styles.pi ?? "",
  acp: styles.acp ?? "",
};

/** Class that colours text in a harness's brand accent (model names in a handoff, …). */
export function brandToneClass(provider: ProviderKind): string {
  return `${styles.tone ?? ""} ${TONE[provider]}`;
}

/** Twelve rays, long and short alternating: the warm starburst. */
const RAYS = Array.from({ length: 12 }, (_, i) => i * 30);

function ClaudeMark() {
  return (
    <g fill="currentColor">
      {RAYS.map((deg, i) => (
        <rect key={deg} x="10.9" y={i % 2 === 0 ? 1.6 : 3.6} width="2.2" height={i % 2 === 0 ? 9.4 : 7.4} rx="1.1" transform={`rotate(${deg} 12 12)`} />
      ))}
    </g>
  );
}

/** Six interlaced rounded links: the knot. */
function CodexMark() {
  return (
    <g fill="none" stroke="currentColor" strokeWidth="1.6">
      {[0, 60, 120, 180, 240, 300].map((deg) => (
        <rect key={deg} x="9" y="2.6" width="6" height="11" rx="3" transform={`rotate(${deg} 12 12)`} />
      ))}
    </g>
  );
}

/** A ribbon arch rising into an `A`, in a violet → blue sweep. */
function AntigravityMark({ mono }: { mono: boolean }) {
  const id = useId();
  return (
    <>
      {mono ? null : (
        <defs>
          <linearGradient id={id} x1="0" y1="1" x2="1" y2="0">
            <stop offset="0" className={styles.stopFrom} />
            <stop offset="1" className={styles.stopTo} />
          </linearGradient>
        </defs>
      )}
      <path
        d="M3 20.5c2.6 0 4.2-3.4 5.4-7.6C9.7 8.4 10.6 3.5 12 3.5s2.3 4.9 3.6 9.4c1.2 4.2 2.8 7.6 5.4 7.6"
        fill="none"
        stroke={mono ? "currentColor" : `url(#${id})`}
        strokeWidth="3"
        strokeLinecap="round"
      />
    </>
  );
}

function OpenCodeMark() {
  return (
    <g fill="currentColor">
      <path d="M5 2.5h14a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 20V4A1.5 1.5 0 0 1 5 2.5zm2 3.5v12h10V6z" fillRule="evenodd" />
      <rect x="9" y="11" width="6" height="5" rx="0.6" />
    </g>
  );
}

function PiMark() {
  return <path d="M4 7.5h16M9 7.5V19M15 7.5v9a2.5 2.5 0 0 0 2.5 2.5H19" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />;
}

function AcpMark() {
  return (
    <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4z" />
      <circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none" />
    </g>
  );
}

function mark(provider: ProviderKind, mono: boolean) {
  switch (provider) {
    case "claude":
      return <ClaudeMark />;
    case "codex":
      return <CodexMark />;
    case "antigravity":
      return <AntigravityMark mono={mono} />;
    case "opencode":
      return <OpenCodeMark />;
    case "pi":
      return <PiMark />;
    case "acp":
      return <AcpMark />;
  }
}

export function ProviderLogo({ provider, size = 16, iconUrl, mono = false, label, className }: ProviderLogoProps) {
  const a11y = label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label };
  const cls = `${styles.logo} ${mono ? "" : TONE[provider]} ${className ?? ""}`;
  if (iconUrl !== undefined && iconUrl !== "") {
    return <img className={`${cls} ${styles.img}`} src={iconUrl} width={size} height={size} alt={label ?? ""} title={label ?? PROVIDER_LABELS[provider]} />;
  }
  return (
    <svg className={cls} width={size} height={size} viewBox="0 0 24 24" focusable="false" data-provider={provider} {...a11y}>
      {mark(provider, mono)}
    </svg>
  );
}
