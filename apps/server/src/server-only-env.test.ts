import { describe, expect, it } from "vitest";
import { SERVER_ONLY_ENV_KEYS, withoutServerOnlyEnv } from "./server-only-env.js";

describe("withoutServerOnlyEnv", () => {
  it("drops the Server's own data, address and credentials and keeps the rest", () => {
    const env = {
      HIVE_DATABASE: "/home/.superhive/hive.sqlite",
      HIVE_SHUTDOWN_TOKEN: "secret",
      HIVE_TRUST_LOOPBACK: "1",
      HIVE_LOCAL_AGENT_CLI: "[]",
      HIVE_AGENT_TOKEN: "agent",
      PATH: "/bin",
    };
    expect(withoutServerOnlyEnv(env, "darwin")).toEqual({
      HIVE_LOCAL_AGENT_CLI: "[]",
      HIVE_AGENT_TOKEN: "agent",
      PATH: "/bin",
    });
    // 不改传入的对象
    expect(env.HIVE_DATABASE).toBe("/home/.superhive/hive.sqlite");
  });

  it("ignores the case of variable names on Windows only", () => {
    expect(withoutServerOnlyEnv({ Hive_Database: "x", PATH: "/bin" }, "win32")).toEqual({
      PATH: "/bin",
    });
    expect(withoutServerOnlyEnv({ Hive_Database: "x" }, "linux")).toEqual({ Hive_Database: "x" });
  });

  it("never drops what an agent is handed on purpose", () => {
    for (const key of ["HIVE_AGENT_TOKEN", "HIVE_SUPERVISOR_PID", "HIVE_LOCAL_AGENT_CLI"])
      expect(SERVER_ONLY_ENV_KEYS).not.toContain(key);
  });
});
