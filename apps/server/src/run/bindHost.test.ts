import { describe, expect, it } from "vitest";
import type { RunListen, RunRepo, RunService } from "@tide/contracts";
import { bindRule, withBindHost } from "./bindHost.ts";
import { planStack } from "./plan.ts";

const svc = (id: string, over: Partial<RunService> = {}): RunService => ({ id, name: id, command: `run ${id}`, listens: [], connects: [], env: {}, readiness: { kind: "none" }, ...over });
const repo = (repoKey: string, services: RunService[]): RunRepo => ({
  repoId: repoKey, repoKey, path: `/src/${repoKey}`, label: repoKey, stale: false,
  profile: { version: 1, repoKey, services, source: "manifest", manifestHash: "h", generatedAt: 0, warnings: [] },
});
const flag = (port: number): RunListen => ({ name: "http", port, how: "flag", flag: "--port" });

// the shapes of sndr and ndr_backend (.tide/run.json)
const metro = (to: string, template = "http://${host}:${port}") =>
  repo("sndr", [svc("metro", { command: "npm run start:dev", kind: "expo", listens: [flag(8081)], connects: [{ env: "DEV_SERVER_URL", to, template }] })]);
const api = (command = "source venv/bin/activate && uvicorn app.main:app --reload --port 8000", kind: RunService["kind"] = "uvicorn") =>
  repo("ndr_backend", [svc("api", { command, kind, listens: [flag(8000)] })]);

const plan = (repos: RunRepo[], over: { host?: string; listening?: { port: number; pid: number; command: string }[] } = {}) =>
  planStack({
    repos, selected: repos.flatMap((r) => (r.profile?.services ?? []).map((s) => `${r.repoKey}.${s.id}`)),
    pins: {}, listening: over.listening ?? [], ownPorts: new Set(), host: over.host ?? "192.168.30.103", now: 1,
  });
const row = (p: ReturnType<typeof plan>, key: string) => p.rows.find((r) => r.key === key);

describe("${host} connects", () => {
  it("makes uvicorn listen on the network and follows the API's assigned port (sndr + ndr_backend)", () => {
    const p = plan([metro("?:8000"), api()], { listening: [{ port: 8000, pid: 5, command: "python" }] });
    expect(row(p, "ndr_backend.api")?.command).toBe("source venv/bin/activate && uvicorn app.main:app --reload --port 8001 --host 0.0.0.0");
    expect(row(p, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://192.168.30.103:8001");
    expect(p.warnings).toContain("ndr_backend.api: listens on the network (--host 0.0.0.0) so sndr.metro's DEV_SERVER_URL works from a phone");
    expect(p.warnings.some((w) => w.includes("no service in the stack owns"))).toBe(false);
  });

  it("same with a resolved key target", () => {
    const p = plan([metro("ndr_backend.api"), api()]);
    expect(row(p, "ndr_backend.api")?.command).toMatch(/--port 8000 --host 0\.0\.0\.0$/);
    expect(row(p, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://192.168.30.103:8000");
  });

  it("leaves a command that already sets a host alone", () => {
    const p = plan([metro("ndr_backend.api"), api("uvicorn app.main:app --host 0.0.0.0 --port 8000")]);
    expect(row(p, "ndr_backend.api")?.command).toBe("uvicorn app.main:app --host 0.0.0.0 --port 8000");
    expect(row(p, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://192.168.30.103:8000");
    expect(p.warnings.some((w) => w.includes("listens on the network"))).toBe(false);
  });

  it("falls back to localhost with a warning for an unknown kind of server", () => {
    const p = plan([metro("ndr_backend.api"), api("python manage.py runserver --port 8000", "other")]);
    expect(row(p, "ndr_backend.api")?.command).toBe("python manage.py runserver --port 8000");
    expect(row(p, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://localhost:8000");
    expect(p.warnings).toContain("sndr.metro: DEV_SERVER_URL uses localhost because Tide does not know how to make ndr_backend.api listen on the network; a phone can't reach it");
  });

  it("falls back to localhost when the target is not in the stack or there is no LAN address", () => {
    const repos = [metro("ndr_backend.api"), api()];
    const outside = planStack({ repos, selected: ["sndr.metro"], pins: {}, listening: [], ownPorts: new Set(), host: "192.168.30.103", now: 1 });
    expect(row(outside, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://localhost:8000");
    expect(outside.warnings.some((w) => w.includes("ndr_backend.api is not in the stack; a phone can't reach it"))).toBe(true);
    const noLan = plan(repos, { host: "localhost" });
    expect(row(noLan, "ndr_backend.api")?.command).not.toContain("--host");
    expect(noLan.warnings.some((w) => w.includes("this Mac has no LAN address"))).toBe(true);
  });

  it("changes nothing for a template without ${host}", () => {
    const p = plan([metro("ndr_backend.api", "http://localhost:${port}"), api()]);
    expect(row(p, "ndr_backend.api")?.command).toBe("source venv/bin/activate && uvicorn app.main:app --reload --port 8000");
    expect(row(p, "sndr.metro")?.env["DEV_SERVER_URL"]).toBe("http://localhost:8000");
    expect(p.warnings).toEqual([]);
  });
});

describe("bindRule", () => {
  it("knows uvicorn, flask, vite, next and rails, and not django", () => {
    const args = (command: string, kind?: RunService["kind"]) => bindRule(svc("x", { command, ...(kind !== undefined ? { kind } : {}) }))?.args;
    expect(args("flask --app app run --port 5000")).toBe("--host 0.0.0.0");
    expect(args("pnpm dev", "vite")).toBe("--host 0.0.0.0");
    expect(args("next dev -p 3000")).toBe("-H 0.0.0.0");
    expect(args("bin/rails server -p 3000")).toBe("-b 0.0.0.0");
    expect(args("python manage.py runserver 8000")).toBeUndefined();
  });

  it("forwards through npm run and skips commands that already pick an address", () => {
    const vite = bindRule(svc("x", { kind: "vite" }));
    if (vite === undefined) throw new Error("no vite rule");
    expect(withBindHost("npm run dev", vite)).toBe("npm run dev -- --host 0.0.0.0");
    expect(withBindHost("npm run dev -- --port 5173", vite)).toBe("npm run dev -- --port 5173 --host 0.0.0.0");
    expect(withBindHost("vite --host", vite)).toBe("vite --host");
    const rails = bindRule(svc("x", { command: "rails s" }));
    if (rails === undefined) throw new Error("no rails rule");
    expect(withBindHost("rails s -b 127.0.0.1", rails)).toBe("rails s -b 127.0.0.1");
  });
});
