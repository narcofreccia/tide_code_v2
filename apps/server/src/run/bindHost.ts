import type { RunListen, RunService } from "@tide/contracts";

/**
 * Making a stack service reachable from the LAN. A connect whose template uses `${host}` (a phone app
 * finding its backend) gets this Mac's LAN IP, but most dev servers bind 127.0.0.1 unless told
 * otherwise. For the servers Tide knows, the planner appends the bind flag to the target's command;
 * for the rest it renders `${host}` as `localhost` and says why the phone can't reach it.
 */
export interface BindRule {
  /** appended to the command, e.g. `--host 0.0.0.0` */
  args: string;
  /** the command already chooses an address */
  sets: RegExp;
}

const opt = (...flags: string[]): RegExp => new RegExp(`(^|\\s)(?:${flags.join("|")})(?=\\s|=|$)`);

const RULES: { match: (service: RunService) => boolean; rule: BindRule }[] = [
  { match: (s) => s.kind === "uvicorn" || /(^|[\s;&|/])uvicorn\s/.test(s.command), rule: { args: "--host 0.0.0.0", sets: opt("--host") } },
  { match: (s) => /(^|[\s;&|/])flask\s[^;&|]*?\brun(?=\s|$)/.test(s.command), rule: { args: "--host 0.0.0.0", sets: opt("--host", "-h") } },
  { match: (s) => s.kind === "vite" || /(^|[\s;&|/])vite(?=\s|$)/.test(s.command), rule: { args: "--host 0.0.0.0", sets: opt("--host") } },
  { match: (s) => /(^|[\s;&|/])next\s+dev(?=\s|$)/.test(s.command), rule: { args: "-H 0.0.0.0", sets: opt("-H", "--hostname") } },
  { match: (s) => /(^|[\s;&|/])rails\s+(?:server|s)(?=\s|$)/.test(s.command), rule: { args: "-b 0.0.0.0", sets: opt("-b", "--binding") } },
];

/** How to make `service` listen on every interface; undefined when Tide does not know (Django, Expo, custom servers). */
export function bindRule(service: RunService): BindRule | undefined {
  return RULES.find((r) => r.match(service))?.rule;
}

/** `npm run x` forwards flags to the script only after `--`; pnpm/yarn/npx forward them anyway. */
export function forwardArgs(command: string): string {
  return /(^|[\s;&|])npm\s+run(?:-script)?\s+\S+/.test(command) && !/\s--(?=\s|$)/.test(command) ? `${command} --` : command;
}

/** Appends the bind flag unless the command already picks an address. */
export function withBindHost(command: string, rule: BindRule): string {
  return rule.sets.test(command) || /(^|[\s=:])0\.0\.0\.0(?=[\s:]|$)/.test(command) ? command : `${forwardArgs(command)} ${rule.args}`;
}

export const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || host.startsWith("127.");

/** What a `${host}` connect can count on from its target. */
export type LanReach = { ok: true; rule?: BindRule } | { ok: false; why: string };

/**
 * `target` is the service the connect resolves to (undefined: nothing in the loaded repos), `selected`
 * whether the plan starts it. `rule` is set when the command needs the bind flag appended.
 */
export function lanReach(host: string, target: { key: string; service: RunService; listen: RunListen; selected: boolean } | undefined): LanReach {
  if (isLoopback(host)) return { ok: false, why: "this Mac has no LAN address" };
  if (target === undefined) return { ok: false, why: "no service in the stack owns that port" };
  const { key, service, listen } = target;
  if (!target.selected) return { ok: false, why: `${key} is not in the stack` };
  if (listen.how === "fixed") return { ok: false, why: `${key} has a fixed port and Tide does not change how it starts` };
  const rule = bindRule(service);
  if (/(^|[\s=])(?:127\.0\.0\.1|localhost)(?=[\s:]|$)/.test(service.command) && (rule === undefined || rule.sets.test(service.command))) {
    return { ok: false, why: `${key} is bound to localhost by its command` };
  }
  if (rule === undefined) return { ok: false, why: `Tide does not know how to make ${key} listen on the network` };
  return withBindHost(service.command, rule) === service.command ? { ok: true } : { ok: true, rule };
}
