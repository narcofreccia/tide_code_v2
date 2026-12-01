import { basename } from "node:path";

/**
 * Machine-wide daemons: one instance per machine usually serves every project (Homebrew's
 * `redis-server`, a system Postgres). A run-stack service whose command is one of these uses the
 * instance already listening on its port instead of starting a second one elsewhere.
 */
const DAEMONS = new Set(["redis-server", "valkey-server", "postgres", "mysqld", "mariadbd", "mongod", "memcached", "nats-server"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** shell syntax before the executable (`source x && redis-server`, `(cd a; …)`): not a plain daemon command */
const SHELL = /[;&|()<>`$]/;

/** The daemon executable a command runs (basename of the first word after `KEY=value` assignments), if it is one. */
export function daemonOf(command: string): string | undefined {
  for (const word of command.trim().split(/\s+/)) {
    if (word === "" || ASSIGNMENT.test(word)) continue;
    if (SHELL.test(word)) return undefined;
    const exe = basename(word.replace(/^["']|["']$/g, ""));
    return DAEMONS.has(exe) ? exe : undefined;
  }
  return undefined;
}

/**
 * Whether a listener's command (lsof `-F c` / `ss` users column) is `daemon`. Process names can be
 * cut short (macOS keeps 16 characters, Linux 15, lsof's column view 9), so a prefix of at least 8
 * characters counts too.
 */
export function sameDaemon(daemon: string, listenerCommand: string): boolean {
  if (listenerCommand === daemon) return true;
  return listenerCommand.length >= 8 && daemon.startsWith(listenerCommand);
}
