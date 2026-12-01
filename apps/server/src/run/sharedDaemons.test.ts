import { describe, expect, it } from "vitest";
import { daemonOf, sameDaemon } from "./sharedDaemons.ts";

describe("daemonOf", () => {
  it("names the daemon a command runs", () => {
    expect(daemonOf("redis-server")).toBe("redis-server");
    expect(daemonOf("redis-server --port 6380")).toBe("redis-server");
    expect(daemonOf("/opt/homebrew/bin/postgres -D data")).toBe("postgres");
    expect(daemonOf("FOO=1 BAR=x mongod --dbpath db")).toBe("mongod");
    expect(daemonOf("  nats-server ")).toBe("nats-server");
  });

  it("is undefined for other commands, shell chains and empty input", () => {
    expect(daemonOf("node server.js")).toBeUndefined();
    expect(daemonOf("uvicorn app:app")).toBeUndefined();
    expect(daemonOf("source .venv/bin/activate && redis-server")).toBeUndefined();
    expect(daemonOf("cd x; redis-server")).toBeUndefined();
    expect(daemonOf("redis-cli ping")).toBeUndefined();
    expect(daemonOf("")).toBeUndefined();
    expect(daemonOf("FOO=1")).toBeUndefined();
  });
});

describe("sameDaemon", () => {
  it("accepts the full name or a truncated name of at least 8 characters", () => {
    expect(sameDaemon("redis-server", "redis-server")).toBe(true);
    expect(sameDaemon("redis-server", "redis-ser")).toBe(true);
    expect(sameDaemon("redis-server", "redis-se")).toBe(true);
  });

  it("rejects other commands and short prefixes", () => {
    expect(sameDaemon("redis-server", "redis")).toBe(false);
    expect(sameDaemon("redis-server", "node")).toBe(false);
    expect(sameDaemon("postgres", "postgresql")).toBe(false);
    expect(sameDaemon("redis-server", "")).toBe(false);
  });
});
