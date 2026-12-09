import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SCROLL_TO_EVENT } from "./useStreamScroll.ts";
import styles from "./StreamMinimap.module.css";

interface TurnMark {
  /** the prompt row's `data-row-key` (its message id) */
  key: string;
  snippet: string;
}

/** a turn counts as "being read" once its start is above this share of the viewport */
const READ_LINE = 0.35;
/** past this distance from the end the stream offers "Scroll to end" */
export const AWAY_PX = 480;

function collect(root: HTMLElement): TurnMark[] {
  return [...root.querySelectorAll<HTMLElement>("[data-turn-start][data-row-key]")].map((el) => ({
    key: el.dataset.rowKey ?? "",
    snippet: el.dataset.turnSnippet ?? "",
  }));
}

const same = (a: readonly TurnMark[], b: readonly TurnMark[]): boolean =>
  a.length === b.length && a.every((m, i) => m.key === b[i]?.key && m.snippet === b[i]?.snippet);

/** Index of the last turn whose start has scrolled above the read line. */
function activeTurn(root: HTMLElement): number {
  const line = root.getBoundingClientRect().top + root.clientHeight * READ_LINE;
  const starts = root.querySelectorAll<HTMLElement>("[data-turn-start][data-row-key]");
  let active = starts.length > 0 ? 0 : -1;
  starts.forEach((el, i) => {
    if (el.getBoundingClientRect().top <= line) active = i;
  });
  return active;
}

/** Calls `fn` on the scroller's scroll events, at most once a frame, and once now. */
function useOnScroll(scroller: RefObject<HTMLElement | null>, fn: (root: HTMLElement) => void, deps: readonly unknown[]): void {
  useEffect(() => {
    const root = scroller.current;
    if (root === null) return;
    let queued = false;
    const run = (): void => {
      queued = false;
      fn(root);
    };
    const onScroll = (): void => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(run);
    };
    fn(root);
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [scroller, ...deps]);
}

/** A state setter that skips the update (and the commit) when the value did not change. */
function useChangedState<T>(initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState(initial);
  const current = useRef(initial);
  const set = useRef((next: T): void => {
    if (Object.is(current.current, next)) return;
    current.current = next;
    setValue(next);
  }).current;
  return [value, set];
}

/** True while the reader is more than {@link AWAY_PX} above the end of the stream. */
export function useAwayFromEnd(scroller: RefObject<HTMLElement | null>, signature: unknown): boolean {
  const [away, setAway] = useChangedState(false);
  useOnScroll(scroller, (root) => setAway(root.scrollHeight - root.scrollTop - root.clientHeight > AWAY_PX), [signature]);
  return away;
}

/**
 * The left-gutter turn map: one tick per prompt in the loaded window, the turn being read
 * lit, its prompt on hover; a click jumps there through the stream's own scroll-to (so
 * follow-the-end lets go cleanly). Read from the DOM, so it sees exactly the rows shown.
 */
export function StreamMinimap({ scroller, threadId, signature }: { scroller: RefObject<HTMLElement | null>; threadId: string; signature: unknown }) {
  const [marks, setMarks] = useState<TurnMark[]>([]);
  const shown = useRef<TurnMark[]>(marks);
  const [active, setActive] = useChangedState(-1);
  // a delta changes the rows but rarely the prompts: only a new or dropped turn re-renders the map
  useLayoutEffect(() => {
    const root = scroller.current;
    if (root === null) return;
    const next = collect(root);
    if (same(shown.current, next)) return;
    shown.current = next;
    setMarks(next);
  }, [scroller, signature]);
  useOnScroll(scroller, (root) => setActive(activeTurn(root)), [marks]);

  if (marks.length < 2) return null;
  return (
    <nav className={styles.minimap} aria-label="Turns">
      {marks.map((m, i) => (
        <button
          key={m.key}
          type="button"
          className={styles.tick}
          data-active={i === active ? "" : undefined}
          aria-current={i === active ? "location" : undefined}
          aria-label={`Turn ${i + 1}${m.snippet === "" ? "" : `: ${m.snippet}`}`}
          onClick={() => window.dispatchEvent(new CustomEvent(SCROLL_TO_EVENT, { detail: { threadId, rowKey: m.key } }))}
        >
          <span className={styles.bar} />
          {/* drawn from attributes: the prompt text exists once in the DOM, in its own row */}
          <span className={styles.tip} aria-hidden="true" data-num={i + 1} data-tip={m.snippet === "" ? "(no text)" : m.snippet} />
        </button>
      ))}
    </nav>
  );
}
