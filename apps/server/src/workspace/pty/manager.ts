import { basename } from "node:path";
import { newId, type PtyChunk } from "@tide/contracts";
import { RpcException } from "../../rpc/router.ts";
import { createBunBackend, isBunRuntime } from "./bunBackend.ts";
import { createNodePtyBackend } from "./nodePtyBackend.ts";
import { childPids, type TreeSignal } from "./killTree.ts";
import type { PtyBackend, PtyExit, PtyHandle, PtyInfo } from "./types.ts";

/** Per-terminal replay buffer handed to every new attach. */
export const SCROLLBACK_BYTES = 512 * 1024;
/** Live output coalescing window (ms) and size cap (chars) before fanning out to WS listeners. */
export const PTY_COALESCE_MS = 16;
export const PTY_COALESCE_MAX_CHARS = 16 * 1024;
/** A dead terminal stays listable this long so the UI can show its exit. */
export const REAP_AFTER_MS = 5 * 60_000;
/** A spec's `command` is typed once the shell printed something, or after this long. */
export const COMMAND_DELAY_MS = 300;
/** Per-step wait of the SIGINT → SIGTERM → SIGKILL escalation. */
export const STOP_GRACE_MS = 3000;
export const MAX_COMMAND_LENGTH = 4096;
export const STOP_POLL_MS = 250;

/** OSC 0 / OSC 2 window-title sequence, terminated by BEL or ST. */
const OSC_TITLE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

export interface PtyManagerOptions {
  /** injected in tests; production picks Bun's terminal under Bun, else node-pty */
  backend?: PtyBackend | (() => Promise<PtyBackend>);
  scrollbackBytes?: number;
  reapAfterMs?: number;
  log?: (msg: string, data?: unknown) => void;
  /** one-shot timer; returns its canceller (tests drive the command delay) */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** the stop escalation's wait */
  sleep?: (ms: number) => Promise<void>;
  commandDelayMs?: number;
  /** how often `stop` checks whether the shell's children are gone */
  stopPollMs?: number;
  /** a shell's live child pids (default: a `ps` walk) */
  children?: (pid: number) => Promise<number[]>;
}

/** A terminal to open. `ownerId` is a thread id, or `run:<projectId>` for run-stack services. */
export interface PtyCreateSpec {
  ownerId: string;
  cwd: string;
  cols: number;
  rows: number;
  shell?: string;
  /** merged last: the caller wins over `process.env` and the TERM/TIDE_* defaults */
  env?: Record<string, string>;
  /** typed into the shell (leading space: zsh HIST_IGNORE_SPACE keeps it out of history) */
  command?: string;
  /** shown in `pty.list` (the run-stack service name) */
  label?: string;
}

interface ScrollbackChunk {
  seq: number;
  data: string;
  bytes: number;
}

interface Entry {
  id: string;
  ownerId: string;
  label: string | undefined;
  handle: PtyHandle;
  exited: Promise<void>;
  scrollback: ScrollbackChunk[];
  scrollbackBytes: number;
  /** monotonic chunk sequence number; increments on each output chunk */
  seq: number;
  /** seq immediately preceding `scrollback[0]` (0 while nothing has been evicted) */
  baseSeq: number;
  /** trailing unpaired UTF-16 high surrogate held until the next chunk arrives */
  pendingSurrogate: string;
  listeners: Set<(chunk: PtyChunk) => void>;
  title: string | undefined;
  fallbackTitle: string;
  alive: boolean;
  exit: PtyExit | undefined;
  reaper: ReturnType<typeof setTimeout> | undefined;
}

const realSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};
const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * Picks the pty implementation for this runtime. Under Bun (the compiled desktop sidecar)
 * the native node-pty module is not embeddable, so `Bun.spawn({ terminal })` is used
 * instead; everything above this line is identical for both.
 */
export function selectPtyBackend(): Promise<PtyBackend> {
  if (isBunRuntime()) return Promise.resolve(createBunBackend());
  return createNodePtyBackend();
}

const defaultShell = (): string => {
  if (process.platform === "win32") return "powershell.exe";
  const fromEnv = process.env["SHELL"];
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : "/bin/zsh";
};

/** Owns every terminal in the server process; one instance per app. */
export class PtyManager {
  #backend: () => Promise<PtyBackend>;
  #scrollbackBytes: number;
  #reapAfterMs: number;
  #log: (msg: string, data?: unknown) => void;
  #schedule: (fn: () => void, ms: number) => () => void;
  #sleep: (ms: number) => Promise<void>;
  #commandDelayMs: number;
  #stopPollMs: number;
  #children: (pid: number) => Promise<number[]>;
  #ptys = new Map<string, Entry>();
  #announced = false;

  constructor(options: PtyManagerOptions = {}) {
    const backend = options.backend;
    this.#backend =
      backend === undefined ? selectPtyBackend : typeof backend === "function" ? backend : () => Promise.resolve(backend);
    this.#scrollbackBytes = options.scrollbackBytes ?? SCROLLBACK_BYTES;
    this.#reapAfterMs = options.reapAfterMs ?? REAP_AFTER_MS;
    this.#log = options.log ?? (() => undefined);
    this.#schedule = options.schedule ?? realSchedule;
    this.#sleep = options.sleep ?? realSleep;
    this.#commandDelayMs = options.commandDelayMs ?? COMMAND_DELAY_MS;
    this.#stopPollMs = Math.max(1, options.stopPollMs ?? STOP_POLL_MS);
    this.#children = options.children ?? childPids;
  }

  create(spec: PtyCreateSpec): Promise<string>;
  /** thread terminals, positional form kept for existing callers */
  create(threadId: string, cwd: string, cols: number, rows: number, shell?: string): Promise<string>;
  async create(first: string | PtyCreateSpec, cwdArg?: string, colsArg?: number, rowsArg?: number, shellArg?: string): Promise<string> {
    const spec: PtyCreateSpec =
      typeof first === "string"
        ? { ownerId: first, cwd: cwdArg ?? "", cols: colsArg ?? 80, rows: rowsArg ?? 24, ...(shellArg !== undefined ? { shell: shellArg } : {}) }
        : first;
    const { ownerId, cwd, cols, rows, shell } = spec;
    if (spec.command !== undefined && spec.command.length > MAX_COMMAND_LENGTH) {
      throw new RpcException("invalid-params", `command longer than ${MAX_COMMAND_LENGTH} characters`);
    }
    let backend: PtyBackend;
    try {
      backend = await this.#backend();
    } catch (err) {
      this.#log("[pty] no terminal backend available", err);
      throw new RpcException("unavailable", "terminal support not built");
    }
    if (!this.#announced) {
      this.#announced = true;
      this.#log(`[pty] backend: ${backend.name}`);
    }
    const file = shell !== undefined && shell !== "" ? shell : defaultShell();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    env["TERM"] = "xterm-256color";
    env["COLORTERM"] = "truecolor";
    env["TIDE_PTY_OWNER"] = ownerId;
    if (ownerId.startsWith("run:")) env["TIDE_RUN_PROJECT_ID"] = ownerId.slice(4);
    else env["TIDE_THREAD_ID"] = ownerId;
    Object.assign(env, spec.env ?? {});

    const id = newId();
    let handle: PtyHandle;
    try {
      handle = backend.spawn({
        file,
        cwd,
        cols: Math.max(1, Math.floor(cols)),
        rows: Math.max(1, Math.floor(rows)),
        env,
      });
    } catch (err) {
      this.#log(`[pty] ${backend.name} spawn failed`, err);
      throw new RpcException("unavailable", "terminal support not built");
    }

    let markExited: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    const entry: Entry = {
      id,
      ownerId,
      label: spec.label,
      handle,
      exited,
      scrollback: [],
      scrollbackBytes: 0,
      seq: 0,
      baseSeq: 0,
      pendingSurrogate: "",
      listeners: new Set(),
      title: undefined,
      fallbackTitle: basename(file),
      alive: true,
      exit: undefined,
      reaper: undefined,
    };
    this.#ptys.set(id, entry);

    const typeCommand = this.#commandTyper(entry, spec.command);
    handle.onData((data) => {
      this.#readTitle(entry, data);
      this.#emitData(entry, data, false);
      typeCommand();
    });
    handle.onExit((exit) => {
      if (!entry.alive) return;
      if (entry.pendingSurrogate !== "") this.#emitData(entry, "", true);
      entry.alive = false;
      entry.exit = exit;
      const chunk: PtyChunk = { kind: "exit", ...exit };
      for (const listener of [...entry.listeners]) listener(chunk);
      entry.listeners.clear();
      typeCommand.cancel();
      markExited();
      entry.reaper = setTimeout(() => this.#ptys.delete(id), this.#reapAfterMs);
      entry.reaper.unref?.();
    });
    return id;
  }

  /**
   * Replays the scrollback as one chunk (or only chunks newer than `afterSeq` when still in the
   * ring buffer), then streams live output. Set `coalesceMs` > 0 (e.g. for WS clients) to batch
   * rapid live output frames without delaying internal listeners like `RunSupervisor`.
   */
  attach(
    ptyId: string,
    emit: (chunk: PtyChunk) => void,
    options?: {
      afterSeq?: number | undefined;
      coalesceMs?: number | undefined;
      coalesceSchedule?: ((fn: () => void, ms: number) => () => void) | undefined;
    },
  ): () => void {
    const entry = this.#require(ptyId);
    const afterSeq = options?.afterSeq;
    const incremental = afterSeq !== undefined && afterSeq >= entry.baseSeq && afterSeq <= entry.seq;
    const replay = incremental
      ? entry.scrollback
          .filter((c) => c.seq > afterSeq)
          .map((c) => c.data)
          .join("")
      : entry.scrollback.map((c) => c.data).join("");
    const reset = afterSeq !== undefined && !incremental;
    if (replay !== "" || reset) {
      emit({ kind: "data", data: replay, seq: entry.seq, ...(reset ? { reset: true } : {}) });
    }
    if (!entry.alive) {
      emit({ kind: "exit", ...(entry.exit ?? {}) });
      return () => undefined;
    }
    const coalesceMs = options?.coalesceMs ?? 0;
    if (coalesceMs <= 0) {
      entry.listeners.add(emit);
      return () => {
        entry.listeners.delete(emit);
      };
    }
    const schedule = options?.coalesceSchedule ?? realSchedule;
    let parts: string[] = [];
    let chars = 0;
    let lastSeq: number | undefined;
    let cancelTimer: (() => void) | undefined;
    const flush = (): void => {
      cancelTimer?.();
      cancelTimer = undefined;
      if (parts.length === 0) return;
      const data = parts.length === 1 ? parts[0]! : parts.join("");
      const seq = lastSeq;
      parts = [];
      chars = 0;
      emit({ kind: "data", data, ...(seq !== undefined ? { seq } : {}) });
    };
    const listener = (chunk: PtyChunk): void => {
      if (chunk.kind !== "data" || chunk.reset === true) {
        flush();
        emit(chunk);
        return;
      }
      parts.push(chunk.data);
      chars += chunk.data.length;
      if (chunk.seq !== undefined) lastSeq = chunk.seq;
      if (chars >= PTY_COALESCE_MAX_CHARS) {
        flush();
        return;
      }
      cancelTimer ??= schedule(flush, coalesceMs);
    };
    entry.listeners.add(listener);
    return () => {
      cancelTimer?.();
      cancelTimer = undefined;
      parts = [];
      chars = 0;
      entry.listeners.delete(listener);
    };
  }

  write(ptyId: string, data: string): void {
    const entry = this.#require(ptyId);
    if (!entry.alive) throw new RpcException("conflict", `terminal ${ptyId} has exited`);
    entry.handle.write(data);
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const entry = this.#require(ptyId);
    if (!entry.alive) return;
    entry.handle.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)));
  }

  kill(ptyId: string): void {
    const entry = this.#require(ptyId);
    if (!entry.alive) return;
    try {
      entry.handle.kill();
    } catch (err) {
      this.#log("[pty] kill failed", err);
    }
  }

  list(ownerId: string): PtyInfo[] {
    const out: PtyInfo[] = [];
    for (const entry of this.#ptys.values()) {
      if (entry.ownerId !== ownerId) continue;
      out.push({
        ptyId: entry.id,
        title: entry.title ?? entry.fallbackTitle,
        alive: entry.alive,
        ...(entry.label !== undefined ? { label: entry.label } : {}),
      });
    }
    return out;
  }

  /** Shell pids of the owner's live terminals (those whose backend reports one). */
  pids(ownerId: string): number[] {
    const out: number[] = [];
    for (const entry of this.#ptys.values()) {
      if (entry.ownerId === ownerId && entry.alive && typeof entry.handle.pid === "number") out.push(entry.handle.pid);
    }
    return out;
  }

  /** The shell pid of a live terminal; undefined once it exited or when the backend does not know it. */
  pidOf(ptyId: string): number | undefined {
    const entry = this.#ptys.get(ptyId);
    return entry !== undefined && entry.alive ? entry.handle.pid : undefined;
  }

  /** True while any terminal is alive (shutdown skips the port listing when none is). */
  hasLive(): boolean {
    for (const entry of this.#ptys.values()) if (entry.alive) return true;
    return false;
  }

  alive(ptyId: string): boolean {
    return this.#ptys.get(ptyId)?.alive === true;
  }

  /** Kills every live terminal of an owner (its worktree is going away, or the thread was archived). */
  killOwner(ownerId: string): number {
    let killed = 0;
    for (const entry of this.#ptys.values()) {
      if (entry.ownerId !== ownerId || !entry.alive) continue;
      try {
        entry.handle.kill();
        killed++;
      } catch (err) {
        this.#log("[pty] kill failed", err);
      }
    }
    return killed;
  }

  killThread(threadId: string): number {
    return this.killOwner(threadId);
  }

  /**
   * Stops a terminal's process tree: SIGINT, wait, SIGTERM, wait, SIGKILL, wait. Each wait ends early
   * when the terminal exits. An interactive shell survives SIGINT/SIGTERM and abandons the rest of a
   * `cmd; exit` line when `cmd` dies of SIGINT, so once the shell has no children left it is hung up
   * (SIGHUP via `kill()`). Resolves once the terminal exited (or the last wait ran out).
   */
  async stop(ptyId: string, options: { graceMs?: number } = {}): Promise<void> {
    const entry = this.#require(ptyId);
    const grace = options.graceMs ?? STOP_GRACE_MS;
    const steps: TreeSignal[] = ["SIGINT", "SIGTERM", "SIGKILL"];
    // the shell outlives its job (an interactive shell ignores SIGINT/SIGTERM): hang it up once, and let
    // that wait count toward the step's grace, so an emptied shell closes in about one poll
    let hungUp = false;
    for (const signal of steps) {
      if (!entry.alive) return;
      try {
        await entry.handle.killTree(signal);
      } catch (err) {
        this.#log(`[pty] ${signal} failed`, err);
      }
      for (let waited = 0; waited < grace && entry.alive; waited += this.#stopPollMs) {
        await Promise.race([entry.exited, this.#sleep(Math.min(this.#stopPollMs, grace - waited))]);
        if (!entry.alive) return;
        const pid = entry.handle.pid;
        if (hungUp || signal === "SIGKILL" || pid === undefined) continue;
        const children = await this.#children(pid).catch(() => [1]);
        if (children.length > 0 || !entry.alive) continue;
        hungUp = true;
        try {
          entry.handle.kill();
        } catch (err) {
          this.#log("[pty] hangup failed", err);
        }
      }
    }
  }

  /** `stop` for every live terminal of an owner, in parallel. */
  async stopOwner(ownerId: string, options: { graceMs?: number } = {}): Promise<void> {
    const live = [...this.#ptys.values()].filter((e) => e.ownerId === ownerId && e.alive);
    await Promise.all(live.map((e) => this.stop(e.id, options)));
  }

  /** Kills every terminal; called when the server closes. */
  closeAll(): void {
    for (const entry of this.#ptys.values()) {
      if (entry.reaper !== undefined) clearTimeout(entry.reaper);
      entry.listeners.clear();
      if (!entry.alive) continue;
      try {
        entry.handle.kill();
      } catch {
        // already gone
      }
    }
    this.#ptys.clear();
  }

  #require(ptyId: string): Entry {
    const entry = this.#ptys.get(ptyId);
    if (entry === undefined) throw new RpcException("not-found", `unknown terminal ${ptyId}`);
    return entry;
  }

  /** Types `command` once: on the first output chunk or after the delay, whichever comes first. */
  #commandTyper(entry: Entry, command: string | undefined): (() => void) & { cancel: () => void } {
    if (command === undefined || command.trim() === "") return Object.assign(() => undefined, { cancel: () => undefined });
    let sent = false;
    let cancelTimer: () => void = () => undefined;
    const send = (): void => {
      if (sent) return;
      sent = true;
      cancelTimer();
      if (entry.alive) entry.handle.write(` ${command}\n`);
    };
    cancelTimer = this.#schedule(send, this.#commandDelayMs);
    return Object.assign(send, {
      cancel: () => {
        sent = true;
        cancelTimer();
      },
    });
  }

  #emitData(entry: Entry, raw: string, final: boolean): void {
    if (raw === "" && (!final || entry.pendingSurrogate === "")) return;
    let data = entry.pendingSurrogate + raw;
    entry.pendingSurrogate = "";
    if (!final && data.length > 0) {
      const last = data.charCodeAt(data.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        entry.pendingSurrogate = data.slice(-1);
        data = data.slice(0, -1);
      }
    }
    if (data === "") return;
    const seq = ++entry.seq;
    this.#append(entry, seq, data);
    const chunk: PtyChunk = { kind: "data", data, seq };
    for (const listener of [...entry.listeners]) listener(chunk);
  }

  #append(entry: Entry, seq: number, data: string): void {
    let text = data;
    let bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.#scrollbackBytes && this.#scrollbackBytes > 0) {
      // keep only the tail that fits the ring cap (single oversized coalesced chunk)
      const buf = Buffer.from(text, "utf8");
      text = buf.subarray(buf.length - this.#scrollbackBytes).toString("utf8");
      bytes = Buffer.byteLength(text, "utf8");
      // everything before this tail is lost from the ring
      entry.baseSeq = seq - 1;
      entry.scrollback = [];
      entry.scrollbackBytes = 0;
    }
    entry.scrollback.push({ seq, data: text, bytes });
    entry.scrollbackBytes += bytes;
    while (entry.scrollbackBytes > this.#scrollbackBytes && entry.scrollback.length > 1) {
      const dropped = entry.scrollback.shift();
      if (dropped !== undefined) {
        entry.scrollbackBytes -= dropped.bytes;
        entry.baseSeq = dropped.seq;
      }
    }
  }

  #readTitle(entry: Entry, data: string): void {
    OSC_TITLE.lastIndex = 0;
    let last: string | undefined;
    for (;;) {
      const hit = OSC_TITLE.exec(data);
      if (hit === null) break;
      last = hit[1];
    }
    if (last !== undefined) entry.title = last;
  }
}
