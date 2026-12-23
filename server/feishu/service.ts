import { activeFeishuUsers } from "./access.ts";
import type { FeishuAccessData } from "./access-record.ts";
import { randomUUID } from "node:crypto";
import type { FeishuConnectionInput, FeishuConnectionList, FeishuConnectionStatus } from "../../shared/feishu.ts";
import type { SessionRegistry } from "../sessions.ts";
import { FeishuConnectionStore, connectionInputSchema, type FeishuConnectionRecord } from "./connection-store.ts";
import type { FeishuConnectionPhase, RunningFeishuConnection } from "./managed.ts";

export class FeishuServiceError extends Error {
  readonly code: "busy" | "blocked" | "configuration" | "connection" | "duplicate" | "missing";
  constructor(code: FeishuServiceError["code"]) { super("Feishu connection could not be updated"); this.code = code; }
}

interface Connection {
  record: FeishuConnectionRecord;
  phase: FeishuConnectionPhase;
  running?: RunningFeishuConnection;
  generation: number;
}

function connection(record: FeishuConnectionRecord): Connection {
  return { record, phase: "connecting", generation: 0 };
}

export function createFeishuService(deps: {
  store: FeishuConnectionStore;
  sessions: Pick<SessionRegistry, "issue" | "revoke" | "isLive">;
  enabled(): boolean;
  start(record: FeishuConnectionRecord, onState: (state: FeishuConnectionPhase) => void, updateAccess: (data: FeishuAccessData, users: string[]) => void): Promise<RunningFeishuConnection>;
}) {
  let entries = new Map<string, Connection>();
  const pending = new Map<string, FeishuConnectionRecord>();
  let unreadable = false;
  let closed = false;
  try {
    for (const record of deps.store.read()) entries.set(record.id, connection(record));
  } catch { unreadable = true; }

  const list = (): FeishuConnectionList => {
    const enabled = deps.enabled();
    const connections: FeishuConnectionList["connections"] = Array.from(entries.values(), ({ record, phase }) => ({
      id: record.id, configuration: { ...record.configuration, allowedUsers: activeFeishuUsers(record) },
      state: !enabled ? "blocked" : !deps.sessions.isLive(record.sessionId) ? "error" : phase,
    }));
    const state = !enabled ? "blocked" : unreadable ? "error" : connections.some(item => item.state === "connected") ? "connected"
      : connections[0]?.state ?? "not-connected";
    return { state, connections };
  };
  const status = (): FeishuConnectionStatus => {
    const { state, connections } = list();
    const first = connections[0];
    return { state: first?.state ?? state, saved: Boolean(first), configuration: first?.configuration ?? null };
  };
  const stop = async (entry: Connection) => {
    entry.generation++;
    const previous = entry.running;
    entry.running = undefined;
    await previous?.close();
  };
  const start = async (entry: Connection) => {
    if (closed || !deps.enabled() || !deps.sessions.isLive(entry.record.sessionId)) throw new FeishuServiceError("blocked");
    const generation = ++entry.generation;
    entry.phase = "connecting";
    entry.running = await deps.start(entry.record, next => {
      if (!closed && generation === entry.generation) entry.phase = next;
    }, (data, users) => {
      if (closed || !deps.enabled() || entries.get(entry.record.id) !== entry || pending.has(entry.record.id) || !deps.sessions.isLive(entry.record.sessionId)) throw new FeishuServiceError("busy");
      const next = { ...entry.record, configuration: { ...entry.record.configuration, allowedUsers: users }, accessData: data };
      deps.store.write(Array.from(entries.values(), value => value === entry ? next : value.record));
      Object.assign(entry.record, next);
    });
    if (closed) { await stop(entry); throw new FeishuServiceError("blocked"); }
  };
  const restore = async (entry: Connection) => {
    if (closed || !deps.enabled()) return;
    try { await start(entry); } catch { entry.phase = "error"; }
  };
  const persist = (id: string, replacement?: Connection) => {
    const next = new Map(entries);
    if (replacement) next.set(id, replacement);
    else next.delete(id);
    deps.store.write(Array.from(next.values(), entry => entry.record));
    entries = next;
  };
  const target = (id: string) => {
    if (pending.has(id)) throw new FeishuServiceError("busy");
    const entry = entries.get(id);
    if (!entry) throw new FeishuServiceError("missing");
    return entry;
  };

  return {
    status, list,
    access(id: string) {
      if (closed || !deps.enabled()) throw new FeishuServiceError("blocked");
      const entry = target(id);
      if (!deps.sessions.isLive(entry.record.sessionId) || !entry.running?.access) throw new FeishuServiceError("connection");
      return entry.running.access;
    },
    singleId(): string | undefined {
      if (entries.size > 1 || pending.size) throw new FeishuServiceError("busy");
      return entries.keys().next().value;
    },
    async restore(): Promise<void> {
      await Promise.all(Array.from(entries.values(), async entry => {
        const { id } = entry.record;
        if (pending.has(id) || entry.running) return;
        pending.set(id, entry.record);
        try { await restore(entry); } finally { pending.delete(id); }
      }));
    },
    async connect(input: FeishuConnectionInput, owner: { email?: string; userId?: string }, id?: string): Promise<void> {
      if (!deps.enabled() || closed) throw new FeishuServiceError("blocked");
      if (unreadable) throw new FeishuServiceError("connection");
      const previous = id === undefined ? undefined : target(id);
      const saved = previous?.record;
      const parsed = connectionInputSchema.safeParse(input);
      if (!parsed.success) throw new FeishuServiceError("configuration");
      const { appSecret, ...configuration } = parsed.data;
      if (configuration.accessPolicy === "approval" && !configuration.administrators?.length) throw new FeishuServiceError("configuration");
      const duplicate = (record: FeishuConnectionRecord) => record.id !== id && record.configuration.appId.toLowerCase() === configuration.appId.toLowerCase();
      if ([...entries.values()].some(entry => duplicate(entry.record)) || [...pending.values()].some(duplicate)) throw new FeishuServiceError("duplicate");
      const sameApp = saved?.configuration.appId === configuration.appId && saved.configuration.domain === configuration.domain;
      if (sameApp && saved.accessData) {
        const active = activeFeishuUsers(saved);
        const grants = saved.accessData.requests.filter(r => r.state === "approved" || r.state === "lapsed");
        const managed = new Set(grants.map(r => r.userId));
        configuration.allowedUsers = [...new Set([
          ...configuration.allowedUsers.filter(id => !managed.has(id)),
          ...active.filter(id => managed.has(id)),
        ])];
      }
      const secret = appSecret || (sameApp ? saved.appSecret : "");
      if (!secret) throw new FeishuServiceError("configuration");
      const reuse = sameApp && saved.configuration.botId === configuration.botId && deps.sessions.isLive(saved.sessionId);
      const issued = reuse ? { token: saved.token, session: { id: saved.sessionId } } : deps.sessions.issue({ label: "Feishu connector", scopes: ["admin", "client"], ...owner });
      const record = { ...(sameApp ? { accessData: saved.accessData } : {}), id: id ?? randomUUID(), configuration, appSecret: secret, token: issued.token, sessionId: issued.session.id };
      const next = connection(record);
      pending.set(record.id, record);
      try {
        if (previous) { previous.phase = "connecting"; await stop(previous); }
        await start(next);
        persist(record.id, next);
      } catch {
        try { await stop(next); } finally {
          if (!reuse) deps.sessions.revoke(record.sessionId);
          if (previous) await restore(previous);
        }
        throw new FeishuServiceError("connection");
      } finally { pending.delete(record.id); }
      if (saved && !reuse) deps.sessions.revoke(saved.sessionId);
    },
    async disconnect(id: string): Promise<void> {
      if (closed) throw new FeishuServiceError("blocked");
      const entry = target(id);
      pending.set(id, entry.record);
      try {
        await stop(entry);
        persist(id);
      } catch {
        await restore(entry);
        throw new FeishuServiceError("connection");
      } finally { pending.delete(id); }
      deps.sessions.revoke(entry.record.sessionId);
    },
    async close(): Promise<void> {
      closed = true;
      await Promise.all(Array.from(entries.values(), stop));
    },
    redact(text: string): string {
      const secrets = [...Array.from(entries.values(), entry => entry.record), ...pending.values()]
        .flatMap(record => [record.appSecret, record.token]).sort((a, b) => b.length - a.length);
      for (const secret of secrets) text = text.split(secret).join("[redacted]");
      return text;
    },
  };
}

export type FeishuService = ReturnType<typeof createFeishuService>;
