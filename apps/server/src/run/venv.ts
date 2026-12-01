import { join } from "node:path";
import type { RunService } from "@tide/contracts";
import type { RepoFs } from "./fsFacade.ts";

/**
 * A run profile re-homed onto another checkout (a thread's worktree) keeps commands like
 * `source venv/bin/activate && uvicorn …`. The venv is gitignored, so a fresh worktree has none; when the
 * main checkout has it, activate that one by absolute path (works from any cwd). Pure, `exists` injected.
 */

export interface VenvDeps {
  /** the checkout the services will run in */
  checkout: string;
  /** the repo's main checkout */
  main: string;
  exists: (path: string) => Promise<boolean>;
}

export interface VenvResult {
  services: RunService[];
  warnings: string[];
}

// `source <rel>/bin/activate` or `. <rel>/bin/activate` at the start; <rel> relative, no shell metacharacters.
const ACTIVATE = /^(\s*(?:source|\.)\s+)([A-Za-z0-9._][A-Za-z0-9._\-/]*?)\/bin\/activate(?=$|[\s;&|)])/;

/** Double-quoted for a POSIX shell. */
export function shellQuote(text: string): string {
  return `"${text.replace(/["\\$`]/g, (c) => `\\${c}`)}"`;
}

export async function rehomeVenvs(services: RunService[], deps: VenvDeps): Promise<VenvResult> {
  const warnings = new Map<string, string>();
  const out: RunService[] = [];
  for (const service of services) {
    const m = ACTIVATE.exec(service.command);
    const lead = m?.[1];
    const rel = m?.[2];
    if (m === null || lead === undefined || rel === undefined) {
      out.push(service);
      continue;
    }
    const sub = service.cwd ?? "";
    const here = join(deps.checkout, sub, rel, "bin", "activate");
    const mainVenv = join(deps.main, sub, rel);
    const there = join(mainVenv, "bin", "activate");
    if ((await deps.exists(here)) || !(await deps.exists(there))) {
      out.push(service);
      continue;
    }
    const rest = service.command.slice(m[0].length);
    out.push({ ...service, command: `${lead}${shellQuote(there)}${rest}` });
    if (!warnings.has(mainVenv)) warnings.set(mainVenv, `no ${rel} in this checkout; using the main checkout's (${mainVenv})`);
  }
  return { services: out, warnings: [...warnings.values()] };
}

// a venv's activate script, at the root or under a service dir
const VENV_PROBE = /(^|\/)\.?venv\/bin\/activate$/;

/**
 * The checkout's fs for a profile scan, with venv probes falling back to the main checkout: a worktree carrying its
 * own QUICKSTART.md is scanned there, and without this its commands lose `source venv/bin/activate` (the venv is
 * gitignored), so `rehomeVenvs` has nothing to point at the main checkout's venv.
 */
export function withMainVenvs(fs: RepoFs, main: RepoFs): RepoFs {
  return {
    ...fs,
    exists: async (rel) => (await fs.exists(rel)) || (VENV_PROBE.test(rel) && (await main.exists(rel))),
  };
}
