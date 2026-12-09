import { memo, useEffect, useRef, useState } from "react";
import { isPastedName, pastedLabel } from "../../lib/attachments.ts";
import type { Message, Turn } from "@tide/contracts";
import { steerFallbackReason } from "@tide/client";
import { formatDuration } from "../../lib/activity.ts";
import { formatBytes } from "../../lib/images.ts";
import { formatTokens } from "../../lib/glassBox.ts";
import { useUi } from "../../state/ui.ts";
import { useHydratedBody } from "../../state/itemBodies.ts";
import { openFileTab } from "../../state/workbench.ts";
import { cite } from "../../lib/cite.ts";
import { plainPreview, shortStamp } from "../../lib/chatFormat.ts";
import { Markdown } from "./Markdown.tsx";
import { MarkdownThreadContext } from "./MarkdownLink.tsx";
import { TAIL_WORDS, advanceScan, emptyScan, endsInOpenFence, splitStreamingTail, type StreamScan } from "./streamBlocks.ts";
import { Button } from "../ui/Button.tsx";
import { Popover } from "../ui/Popover.tsx";
import { Pill } from "../ui/Pill.tsx";
import { Icon } from "../ui/Icon.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { observeVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { LiveLabel } from "./LiveLabel.tsx";
import { Chevron } from "./Chevron.tsx";
import styles from "./MessageItem.module.css";
import { STEER_FALLBACK_NOTE } from "./steerFallback.ts";

/**
 * Extended thinking, folded away. It opens itself while the model is still
 * thinking and nothing else is on screen, then gets out of the way once the
 * answer starts — unless the reader has said otherwise.
 */
function Reasoning({
  messageId,
  threadId,
  text,
  compacted,
  auto,
}: {
  messageId: string;
  threadId: string;
  text: string;
  compacted?: boolean | undefined;
  auto: boolean;
}) {
  const [override, setOverride] = useState<boolean | undefined>(undefined);
  const open = override ?? auto;
  const hydrated = useHydratedBody("reasoning", messageId, threadId, compacted, open);
  return (
    <div className={styles.reasoning}>
      <button
        type="button"
        className={styles.reasoningToggle}
        aria-expanded={open}
        onClick={() => setOverride(!open)}
      >
        <Chevron open={open} />
        {auto ? <LiveLabel text="Thinking…" /> : "Thinking"}
      </button>
      {open ? (
        <pre className={styles.reasoningBody}>
          {hydrated.loading ? `${text}\n\nLoading full reasoning…` : text}
          {hydrated.error === undefined ? null : `\n\n(${hydrated.error})`}
        </pre>
      ) : null}
    </div>
  );
}

/** `in 1,200 · out 340 · cache read 8,000 · cache write 512` */
function usageTitle(usage: NonNullable<Turn["usage"]>): string {
  const parts = [`in ${usage.inputTokens.toLocaleString("en-US")}`, `out ${usage.outputTokens.toLocaleString("en-US")}`];
  if (usage.cacheReadTokens !== undefined) parts.push(`cache read ${usage.cacheReadTokens.toLocaleString("en-US")}`);
  if (usage.cacheWriteTokens !== undefined) parts.push(`cache write ${usage.cacheWriteTokens.toLocaleString("en-US")}`);
  return parts.join(" · ");
}

/** What the turn cost, once it settled: duration, tokens, money, or why it stopped. */
function TurnMeta({ turn }: { turn: Turn }) {
  const started = turn.startedAt ?? turn.requestedAt;
  const duration = turn.settledAt === undefined ? undefined : Math.max(0, turn.settledAt - started);
  const usage = turn.usage;
  const cache = (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0);
  // a stop by the user is told by the `Run interrupted` divider under the turn
  const failed = turn.status === "error" || (turn.status === "interrupted" && turn.error !== undefined && turn.error !== "");
  return (
    <div className={styles.meta} data-tone={failed ? "error" : "muted"}>
      {duration === undefined ? null : <span>{formatDuration(duration)}</span>}
      {usage === undefined ? null : (
        <span title={usageTitle(usage)}>
          ↑{formatTokens(usage.inputTokens)} ↓{formatTokens(usage.outputTokens)}
          {cache > 0 ? ` ⟳${formatTokens(cache)}` : ""}
        </span>
      )}
      {usage?.costUsd === undefined ? null : <span>${usage.costUsd.toFixed(4)}</span>}
      {failed ? <span className={styles.metaError}>{turn.error ?? turn.status}</span> : null}
    </div>
  );
}

const SETTLED: Turn["status"][] = ["completed", "error", "interrupted"];

/** ⋯ on a settled turn's user message: fork or roll back from this point. */
function TurnMenu({ turn }: { turn: Turn }) {
  const open = (kind: "fork" | "rollback"): void =>
    useUi.getState().setThreadDialog({ kind, threadId: turn.threadId, turnId: turn.id });
  return (
    <span className={styles.turnMenu}>
      <Popover label="⋯" title="Turn actions" ariaLabel="Turn actions" variant="quiet" align="end">
        {(close) => (
          <div className={styles.menuItems}>
            <Button variant="quiet" onClick={() => (close(), open("fork"))}>
              Fork from here…
            </Button>
            <Button variant="quiet" onClick={() => (close(), open("rollback"))}>
              Rollback to before this turn…
            </Button>
          </div>
        )}
      </Popover>
    </span>
  );
}

export { splitStreamingTail } from "./streamBlocks.ts";

/** One tail word. Whether it fades is fixed at mount: a word already on screen never blinks. */
function TailWord({ text, seen }: { text: string; seen: boolean }) {
  const [still] = useState(seen);
  return (
    <span className={styles.word} data-seen={still ? "" : undefined}>
      {text}
    </span>
  );
}

/**
 * The held-out words, keyed by their offset in the reply so a growing word keeps
 * its span and only new words mount. `shown` is how much of the reply was on
 * screen before this render: words inside it (back in the tail after a stretch
 * with syntax) appear without the fade.
 */
function StreamTail({ tail, offset, shown }: { tail: string; offset: number; shown: number }) {
  const words = [...tail.matchAll(/\s+\S*/g)];
  return (
    <span className={styles.tail} data-stream-tail="">
      {words.map((m) => {
        const at = offset + (m.index ?? 0);
        return <TailWord key={at} text={m[0]} seen={at + m[0].length <= shown} />;
      })}
    </span>
  );
}

type MessageAttachment = NonNullable<Message["attachments"]>[number];

/**
 * Images are metadata pills; an inline image the server also saved (`inline` + `path`) opens
 * that copy. R11 files live in the worktree and open in the workbench.
 */
function Attachments({ message }: { message: Message }) {
  const list = message.attachments ?? [];
  if (list.length === 0) return null;
  const open = (a: MessageAttachment): void => {
    if (a.path !== undefined) openFileTab(message.threadId, a.path);
  };
  return (
    <span className={styles.attachments}>
      {list.map((attachment, i) =>
        attachment.path === undefined ? (
          <Pill key={`${attachment.mediaType}-${i}`}>
            <Icon name="image" size={12} /> {attachment.mediaType} · {formatBytes(attachment.bytes)}
          </Pill>
        ) : attachment.inline === true ? (
          <button
            key={attachment.path}
            type="button"
            className={styles.fileChip}
            title={`Open ${attachment.path}`}
            onClick={() => open(attachment)}
          >
            <Icon name="image" size={12} /> {attachment.mediaType} · {formatBytes(attachment.bytes)}
          </button>
        ) : (
          <button
            key={attachment.path}
            type="button"
            className={styles.fileChip}
            title={`Open ${attachment.path}`}
            onClick={() => open(attachment)}
          >
            <Icon name="file" size={12} />{" "}
            {isPastedName(attachment.name ?? "", attachment.mediaType)
              ? pastedLabel(attachment.lines)
              : `${attachment.name ?? attachment.path.slice(attachment.path.lastIndexOf("/") + 1)} · ${formatBytes(attachment.bytes)}`}
          </button>
        ),
      )}
    </span>
  );
}

/** A prompt past this folds to a one-line pill until opened. */
export const LONG_PROMPT_LINES = 6;
export const LONG_PROMPT_CHARS = 420;

export function isLongPrompt(text: string): boolean {
  return text.length > LONG_PROMPT_CHARS || text.split("\n").length > LONG_PROMPT_LINES;
}

/** `[chat] First line  rest of the prompt… ⌄`: a long prompt, folded. */
function FoldedPrompt({ text, tags, onOpen }: { text: string; tags: React.ReactNode; onOpen: () => void }) {
  const lines = text.trim().split("\n");
  const head = plainPreview(lines[0] ?? "", 80);
  const rest = plainPreview(lines.slice(1).join(" "), 200);
  return (
    <button type="button" className={styles.folded} aria-expanded={false} title="Show the whole prompt" onClick={onOpen}>
      <Icon name="chat" size={14} className={styles.foldedIcon} />
      {tags}
      <span className={styles.foldedHead}>{head}</span>
      {rest === "" ? null : <span className={styles.foldedRest}>{rest}</span>}
      <Icon name="chevronDown" size={14} className={styles.foldedIcon} />
    </button>
  );
}

/** Copy · Fork from this turn · Quote, then the reply's time: the strip under a reply. */
function ReplyActions({ message, turn, citeLabel }: { message: Message; turn: Turn | undefined; citeLabel: string | undefined }) {
  const forkable = turn !== undefined && SETTLED.includes(turn.status) && turn.rolledBack !== true;
  return (
    <span className={styles.actions}>
      <CopyButton text={message.text} label="Copy reply" />
      {forkable ? (
        <Button
          variant="quiet"
          aria-label="Fork from this turn"
          title="Fork from this turn…"
          onClick={() => useUi.getState().setThreadDialog({ kind: "fork", threadId: turn.threadId, turnId: turn.id })}
        >
          <Icon name="fork" size={12} />
        </Button>
      ) : null}
      <Button variant="quiet" aria-label="Quote" title="Quote this reply in the composer" onClick={() => cite(message.text, citeLabel)}>
        <Icon name="reply" size={12} />
      </Button>
      <span className={styles.stamp}>{shortStamp(message.createdAt)}</span>
    </span>
  );
}

export interface MessageItemProps {
  message: Message;
  /** the turn this message belongs to, when the model knows it */
  turn?: Turn | undefined;
  /** last assistant message of a settled turn — the one that carries the footer */
  showMeta?: boolean | undefined;
  /** the turn waited behind an earlier one; its prompt keeps the tag after it ran */
  wasQueued?: boolean | undefined;
  /** R11: where a citation of this message says it came from, e.g. `turn 3 of "Fix auth"` */
  citeLabel?: string | undefined;
}

/** User turns stay plain text; assistant prose renders as markdown. */
export const MessageItem = memo(function MessageItem({ message, turn, showMeta, wasQueued, citeLabel }: MessageItemProps) {
  const isUser = message.role === "user";
  const queued = isUser && message.steer !== true && (turn?.status === "queued" || wasQueued === true);
  // only while it still waits: once it ran, the note has nothing left to explain
  const fallbackReason = queued && turn?.status === "queued" ? steerFallbackReason(turn) : undefined;
  const streaming = message.streaming === true;
  const rolledBack = turn?.rolledBack === true;
  // fence parity, kept across deltas so a token does not recount the whole reply
  const scan = useRef<StreamScan | undefined>(undefined);
  let split: { prefix: string; tail: string } | undefined;
  if (streaming && !isUser) {
    scan.current = advanceScan(scan.current ?? emptyScan(), message.text);
    split = splitStreamingTail(message.text, TAIL_WORDS, endsInOpenFence(scan.current, message.text));
  } else scan.current = undefined;
  // how much of the reply the last render put on screen (for StreamTail)
  const shown = useRef(0);
  useEffect(() => {
    shown.current = message.text.length;
  }, [message.text]);
  const menuTurn =
    isUser && turn && SETTLED.includes(turn.status) && message.steer !== true && !rolledBack ? turn : undefined;
  const long = isUser && isLongPrompt(message.text);
  const [unfolded, setUnfolded] = useState(false);
  const tags = (
    <>
      {queued ? (
        <span className={styles.queued} title="Sent while an earlier turn was running">
          <Pill tone="idle">queued</Pill>
          {fallbackReason !== undefined ? (
            <span className={styles.fallback} title={fallbackReason}>
              {STEER_FALLBACK_NOTE}
            </span>
          ) : null}
        </span>
      ) : null}
      {message.steer === true ? (
        <span className={styles.tag}>
          <Pill tone="accent">steer</Pill>
        </span>
      ) : null}
      {rolledBack && isUser ? (
        <span className={styles.tag}>
          <Pill tone="interrupted">rolled back</Pill>
        </span>
      ) : null}
    </>
  );
  const replyDone = !isUser && !streaming && message.text.trim() !== "";
  return (
    <li
      data-row-key={message.id}
      className={`${isUser ? styles.user : styles.assistant} ${rolledBack ? styles.rolledBack : ""}`}
      {...(rolledBack ? { "data-rolled-back": "true" } : {})}
      {...(!isUser ? { "data-cite-label": citeLabel ?? "" } : {})}
      {...(isUser && message.steer !== true ? { "data-turn-start": "", "data-turn-snippet": plainPreview(message.text, 120) } : {})}
    >
      {isUser ? (
        <div className={styles.who}>
          <span className={styles.userTools}>
            {long && unfolded ? (
              <Button variant="quiet" aria-label="Fold prompt" title="Fold this prompt" onClick={() => setUnfolded(false)}>
                <Icon name="chevronDown" size={12} className={styles.foldUp} />
              </Button>
            ) : null}
            {message.text.trim() === "" ? null : <CopyButton text={message.text} label="Copy message" />}
            {menuTurn ? <TurnMenu turn={menuTurn} /> : null}
          </span>
          <span>You</span>
        </div>
      ) : null}
      {long && !unfolded ? (
        <FoldedPrompt text={message.text} tags={tags} onOpen={() => setUnfolded(true)} />
      ) : (
      <div className={styles.body} data-role={message.role}>
        {tags}
        {message.reasoning ? (
          <Reasoning
            messageId={message.id}
            threadId={message.threadId}
            text={message.reasoning}
            compacted={message.reasoningCompacted}
            auto={streaming && message.text === ""}
          />
        ) : null}
        {isUser ? (
          message.text
        ) : (
          <>
            <div
              className={styles.markdown}
              data-streaming={streaming ? "" : undefined}
              data-tail={split === undefined ? undefined : ""}
            >
              <MarkdownThreadContext.Provider value={message.threadId}>
                <Markdown text={split?.prefix ?? message.text} streaming={streaming} />
              </MarkdownThreadContext.Provider>
            </div>
            {split === undefined ? null : <StreamTail tail={split.tail} offset={split.prefix.length} shown={shown.current} />}
          </>
        )}
        {long ? null : <Attachments message={message} />}
        {streaming ? <span ref={observeVisibleAnimation} className={styles.caret} aria-label="streaming" /> : null}
      </div>
      )}
      {long ? <Attachments message={message} /> : null}
      {replyDone || (showMeta === true && turn) ? (
        <div className={styles.footer} data-pinned={showMeta === true ? "" : undefined}>
          {replyDone ? <ReplyActions message={message} turn={turn} citeLabel={citeLabel} /> : null}
          {showMeta === true && turn ? <TurnMeta turn={turn} /> : null}
        </div>
      ) : null}
    </li>
  );
});
