import { describe, expect, it } from "vitest";
import type { RunService } from "@tide/contracts";
import { rehomeVenvs, shellQuote } from "./venv.ts";

const svc = (command: string, cwd?: string, id = "api"): RunService => ({
  id, name: id, command, listens: [], connects: [], env: {}, readiness: { kind: "none" }, ...(cwd !== undefined ? { cwd } : {}),
});

function deps(files: string[], checkout = "/wt/feat", main = "/src/repo") {
  const set = new Set(files);
  return { checkout, main, exists: (p: string) => Promise.resolve(set.has(p)) };
}

describe("rehomeVenvs", () => {
  it("rewrites a venv missing here and present in main, rest byte-for-byte", async () => {
    const r = await rehomeVenvs([svc("source venv/bin/activate && uvicorn app.main:app --reload --port 8000")], deps(["/src/repo/venv/bin/activate"]));
    expect(r.services[0]?.command).toBe('source "/src/repo/venv/bin/activate" && uvicorn app.main:app --reload --port 8000');
    expect(r.warnings).toEqual(["no venv in this checkout; using the main checkout's (/src/repo/venv)"]);
  });

  it("resolves under the service cwd", async () => {
    const r = await rehomeVenvs([svc("source venv/bin/activate && celery -A app worker", "backend")], deps(["/src/repo/backend/venv/bin/activate"]));
    expect(r.services[0]?.command).toBe('source "/src/repo/backend/venv/bin/activate" && celery -A app worker');
    expect(r.warnings).toEqual(["no venv in this checkout; using the main checkout's (/src/repo/backend/venv)"]);
  });

  it("handles .venv, the `.` form, leading whitespace and nested paths", async () => {
    const r = await rehomeVenvs(
      [svc("source .venv/bin/activate&&x"), svc("  . env/py/bin/activate; y", undefined, "b")],
      deps(["/src/repo/.venv/bin/activate", "/src/repo/env/py/bin/activate"]),
    );
    expect(r.services.map((s) => s.command)).toEqual(['source "/src/repo/.venv/bin/activate"&&x', '  . "/src/repo/env/py/bin/activate"; y']);
    expect(r.warnings).toHaveLength(2);
  });

  it("quotes a main path with a space and shell specials", async () => {
    const main = '/Users/a b/$x`"\\';
    const r = await rehomeVenvs([svc("source venv/bin/activate && run")], deps([`${main}/venv/bin/activate`], "/wt", main));
    expect(r.services[0]?.command).toBe('source "/Users/a b/\\$x\\`\\"\\\\/venv/bin/activate" && run');
    expect(shellQuote("a b")).toBe('"a b"');
  });

  it("one warning per distinct venv", async () => {
    const r = await rehomeVenvs([svc("source venv/bin/activate && a"), svc("source venv/bin/activate && b", undefined, "b")], deps(["/src/repo/venv/bin/activate"]));
    expect(r.services.every((s) => s.command.startsWith('source "/src/repo/venv/bin/activate"'))).toBe(true);
    expect(r.warnings).toHaveLength(1);
  });

  it("leaves services alone when missing in both, present here, absolute, ~ or $VAR, or no activate", async () => {
    const commands = [
      "source venv/bin/activate && a",
      "source /opt/venv/bin/activate && a",
      "source ~/venv/bin/activate && a",
      "source $VENV/bin/activate && a",
      "uvicorn app:app",
      "echo source venv/bin/activate",
      "source venv/bin/activate.fish",
    ];
    const missing = await rehomeVenvs(commands.map((c, i) => svc(c, undefined, `s${i}`)), deps([]));
    expect(missing.services.map((s) => s.command)).toEqual(commands);
    expect(missing.warnings).toEqual([]);
    const present = await rehomeVenvs([svc(commands[0] as string)], deps(["/wt/feat/venv/bin/activate", "/src/repo/venv/bin/activate"]));
    expect(present.services[0]?.command).toBe(commands[0]);
    expect(present.warnings).toEqual([]);
    const all = ["/src/repo/opt/venv/bin/activate", "/src/repo/~/venv/bin/activate", "/src/repo/$VENV/bin/activate"];
    const odd = await rehomeVenvs(commands.slice(1, 4).map((c, i) => svc(c, undefined, `s${i}`)), deps(all));
    expect(odd.services.map((s) => s.command)).toEqual(commands.slice(1, 4));
  });
});

describe("a worktree with its own QUICKSTART.md and no venv", () => {
  it("is scanned with the main checkout's venv, so it runs activated from there", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadRepoProfile } = await import("./profiles.ts");
    const { loadRepoAt } = await import("../rpc/run.ts");
    const root = mkdtempSync(join(tmpdir(), "tide-venv-wt-"));
    const repo = (dir: string): string => {
      mkdirSync(join(dir, "app"), { recursive: true });
      writeFileSync(join(dir, "requirements.txt"), "fastapi\nuvicorn\ncelery\nredis\n");
      writeFileSync(join(dir, "app", "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n");
      writeFileSync(join(dir, "app", "celery_app.py"), "from celery import Celery\ncelery = Celery('x')\n");
      writeFileSync(join(dir, "QUICKSTART.md"), "# Quickstart\n\nCreate a venv and install the requirements.\n");
      return dir;
    };
    const mainPath = repo(join(root, "main"));
    mkdirSync(join(mainPath, "venv", "bin"), { recursive: true });
    writeFileSync(join(mainPath, "venv", "bin", "activate"), "");
    const wt = repo(join(root, "wt"));
    const loaded = await loadRepoProfile(mainPath, { write: false });
    const main = { repoId: "r", path: mainPath, label: "main", repoKey: "repo", stale: false, ...(loaded.profile ? { profile: loaded.profile } : {}) };
    const at = await loadRepoAt(main, wt);
    const commands = (at.profile?.services ?? []).filter((s) => s.id !== "redis").map((s) => s.command);
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c.startsWith(`source ${shellQuote(join(mainPath, "venv", "bin", "activate"))} && `)).toBe(true);
    expect(at.profile?.warnings.some((w) => w.includes("using the main checkout's"))).toBe(true);
  });
});
