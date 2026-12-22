import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptBrowserState } from "../browser-sites.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { excludedWorkspaceAuthPath } from "../workspace-backup-policy.ts";
import { FeishuConnectionStore } from "./connection-store.ts";
import { createFeishuService } from "./service.ts";

const dirs: string[] = [];
const services: ReturnType<typeof createFeishuService>[] = [];
const configuration = { appId: "cli_0123456789abcdef", botId: "bot", domain: "feishu" as const, allowedUsers: ["ou_owner"], allowedChats: [] };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-feishu-service-")); dirs.push(dir);
  const store = new FeishuConnectionStore(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["admin", "client"] });
  const close = vi.fn(async () => {});
  let enabled = true;
  const start = vi.fn(async (_record, onState) => { onState("connected"); return { close }; });
  const service = createFeishuService({ store, sessions, enabled: () => enabled, start }); services.push(service);
  return { dir, store, sessions, close, start, service, disable: () => { enabled = false; } };
}
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

describe("managed Feishu connection", () => {
  it("seals secrets, exposes configuration only, and excludes credentials and pending work from backups", async () => {
    const fx = fixture();
    await fx.service.connect({ ...configuration, appSecret: "feishu-test-secret" }, { email: "owner@example.test", userId: "fixture-owner" });
    const status = fx.service.status();
    expect(status).toEqual({ state: "connected", saved: true, configuration });
    const record = fx.store.read()[0]!;
    expect(record.appSecret).toBe("feishu-test-secret");
    expect(record.token).toMatch(/^omb_sess_/);
    expect(fx.sessions.authenticate(record.token)).toMatchObject({ email: "owner@example.test", userId: "fixture-owner", scopes: ["admin", "client"] });
    expect(JSON.stringify(status)).not.toContain(record.token);
    expect(fx.service.redact(`a ${record.token} b ${record.appSecret}`)).toBe("a [redacted] b [redacted]");
    for (const file of readdirSync(fx.dir).filter(name => name.startsWith("feishu"))) {
      expect(readFileSync(join(fx.dir, file)).includes(Buffer.from("feishu-test-secret"))).toBe(false);
      expect(excludedWorkspaceAuthPath(file)).toBe(true);
    }
    expect(excludedWorkspaceAuthPath("feishu-0123456789abcdef.state.json")).toBe(true);
    expect(excludedWorkspaceAuthPath("attachments/feishu-key")).toBe(false);
    fx.sessions.close();
  });
  it("keeps the saved secret and session when editing an existing app", async () => {
    const fx = fixture();
    await fx.service.connect({ ...configuration, appSecret: "saved-secret" }, {});
    const sessionId = fx.store.read()[0]!.sessionId;
    await fx.service.connect({ ...configuration, allowedChats: ["oc_group"] }, {}, fx.service.singleId());
    expect(fx.close).toHaveBeenCalledTimes(1);
    expect(fx.store.read()[0]!.appSecret).toBe("saved-secret");
    expect(fx.store.read()[0]!.sessionId).toBe(sessionId);
    await expect(fx.service.connect({ ...configuration, appId: "cli_fedcba9876543210" }, {}, fx.service.singleId())).rejects.toMatchObject({ code: "configuration" });
    fx.sessions.close();
  });
  it("revokes the service session and forgets credentials on disconnect", async () => {
    const fx = fixture(); await fx.service.connect({ ...configuration, appSecret: "secret" }, {});
    const saved = fx.store.read()[0]!;
    expect(fx.sessions.isLive(saved.sessionId)).toBe(true);
    await fx.service.disconnect(saved.id);
    expect(fx.service.status()).toEqual({ state: "not-connected", saved: false, configuration: null });
    expect(fx.sessions.isLive(saved.sessionId)).toBe(false);
    expect(fx.store.read()).toEqual([]);
    expect(fx.close).toHaveBeenCalledTimes(1); fx.sessions.close();
  });
  it("saves nothing and revokes the new session when credentials or startup are refused", async () => {
    const fx = fixture(); fx.start.mockRejectedValue(new Error("vendor output must stay private"));
    await expect(fx.service.connect({ ...configuration, appSecret: "bad-secret" }, {})).rejects.toMatchObject({ code: "connection" });
    expect(fx.store.read()).toEqual([]);
    expect(fx.sessions.list()).toHaveLength(0); fx.sessions.close();
  });
  it("restores a saved connection and refuses use in an unsupported workspace", async () => {
    const fx = fixture(); await fx.service.connect({ ...configuration, appSecret: "secret" }, {});
    await fx.service.close();
    const restarted = createFeishuService({ store: fx.store, sessions: fx.sessions, enabled: () => true, start: fx.start }); services.push(restarted);
    await restarted.restore(); expect(restarted.status().state).toBe("connected");
    fx.disable(); expect(fx.service.status().state).toBe("blocked");
    await expect(fx.service.connect({ ...configuration, appSecret: "secret" }, {})).rejects.toMatchObject({ code: "blocked" }); fx.sessions.close();
  });
  it("migrates the sealed single record without changing its token and restores each app independently", async () => {
    const fx = fixture();
    await fx.service.connect({ ...configuration, appSecret: "old-key" }, {});
    await fx.service.close();
    const { id: _id, ...legacy } = fx.store.read()[0]!;
    writeFileSync(join(fx.dir, "feishu.json.enc"), encryptBrowserState(JSON.stringify(legacy), readFileSync(join(fx.dir, "feishu-key"), "utf8")));
    const restart = () => {
      const service = createFeishuService({ store: fx.store, sessions: fx.sessions, enabled: () => true, start: fx.start });
      services.push(service);
      return service;
    };
    const migrated = restart();
    await migrated.restore();
    expect(fx.start.mock.calls.at(-1)?.[0]).toMatchObject(legacy);
    await migrated.connect({ ...configuration, appId: "cli_fedcba9876543210", appSecret: "new-key" }, {});
    const [a, b] = fx.store.read();
    expect(a).toMatchObject(legacy);
    expect(b!.sessionId).not.toBe(a!.sessionId);
    expect(migrated.redact([a!.token, b!.token, a!.appSecret, b!.appSecret].join(" "))).toBe("[redacted] [redacted] [redacted] [redacted]");
    expect(JSON.stringify(migrated.list())).not.toMatch(/old-key|new-key|omb_sess_/);
    await migrated.close();
    fx.start.mockRejectedValueOnce(new Error("offline"));
    const restarted = restart();
    await restarted.restore();
    expect(restarted.list()).toMatchObject({ state: "connected", connections: [{ id: a!.id, state: "error" }, { id: b!.id, state: "connected" }] });
    await restarted.disconnect(a!.id);
    expect(fx.sessions.isLive(a!.sessionId)).toBe(false);
    expect(fx.sessions.isLive(b!.sessionId)).toBe(true);
    expect(fx.store.read()).toEqual([b]);
    fx.sessions.close();
  });

  it("rejects app collisions, rolls back failed edits and ignores obsolete callbacks", async () => {
    const fx = fixture();
    await fx.service.connect({ ...configuration, appSecret: "first-key" }, {});
    const second = { ...configuration, appId: "cli_fedcba9876543210", appSecret: "second-key" };
    await fx.service.connect(second, {});
    const before = fx.store.read();
    const id = before[0]!.id;
    await expect(fx.service.connect(second, {}, id)).rejects.toMatchObject({ code: "duplicate" });
    await expect(fx.service.connect(second, {}, "missing")).rejects.toMatchObject({ code: "missing" });
    expect(fx.close).not.toHaveBeenCalled();
    fx.start.mockRejectedValueOnce(new Error("bad secret"));
    await expect(fx.service.connect({ ...configuration, appSecret: "invalid" }, {}, id)).rejects.toMatchObject({ code: "connection" });
    fx.start.mock.calls[0]![1]("error");
    expect(fx.start.mock.calls.at(-1)?.[0]).toEqual(before[0]);
    expect(fx.service.list().connections.map(item => item.state)).toEqual(["connected", "connected"]);
    expect(fx.store.read()).toEqual(before);
    expect(fx.close).toHaveBeenCalledTimes(1);
    fx.sessions.close();
  });

  it("keeps concurrent additions and refuses duplicate starts while an app is connecting", async () => {
    const fx = fixture();
    const first = { ...configuration, appSecret: "first-key" };
    const second = { ...configuration, appId: "cli_fedcba9876543210", appSecret: "second-key" };
    await Promise.all([fx.service.connect(first, {}), fx.service.connect(second, {}),
      expect(fx.service.connect(first, {})).rejects.toMatchObject({ code: "duplicate" })]);
    expect(fx.store.read().map(item => item.configuration.appId)).toEqual([first.appId, second.appId]);
    expect(fx.start).toHaveBeenCalledTimes(2);
    fx.sessions.close();
  });
});
