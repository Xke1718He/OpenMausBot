import { FeishuAccessManager } from "./access-manager.ts";
import type { FeishuAccessData } from "./access-record.ts";
import { join } from "node:path";
import type { FeishuConnectionStatus } from "../../shared/feishu.ts";
import { OpenMausBotChatRuntime } from "../messaging/openmausbot.ts";
import { chatHash } from "../messaging/state.ts";
import { feishuConfigSchema } from "./config.ts";
import type { FeishuConnectionRecord } from "./connection-store.ts";
import { feishuMessage } from "./events.ts";
import { FeishuTransport } from "./transport.ts";
import { activeFeishuUsers, feishuMessageAllowed } from "./access.ts";
import { FeishuBotRouter } from "./bot-router.ts";

export type FeishuConnectionPhase = FeishuConnectionStatus["state"];
export interface RunningFeishuConnection { access?: FeishuAccessManager; close(): Promise<void> }

export function managedFeishuConfig(record: FeishuConnectionRecord, url: string) {
  const { displayName: _displayName, ...configuration } = record.configuration;
  return feishuConfigSchema.parse({ ...configuration, allowedUsers: activeFeishuUsers(record), url });
}

export async function startManagedFeishu(options: {
  record: FeishuConnectionRecord; dataDir: string; url: string; onState: (state: FeishuConnectionPhase) => void;
  transport?: FeishuTransport;
  allowed?: () => boolean;
  updateAccess?: (data: FeishuAccessData, users: string[]) => void;
}): Promise<RunningFeishuConnection> {
  const { record, onState } = options;
  const config = managedFeishuConfig(record, options.url);
  const transport = options.transport ?? new FeishuTransport(config, record.appSecret, () => {}, { onState });
  const access = options.updateAccess ? new FeishuAccessManager(record, transport, options.updateAccess) : undefined;
  let bridge: FeishuBotRouter | undefined;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<void> | undefined;
  let notifying: Promise<void> | undefined;
  const close = async () => {
    closed = true;
    if (timer) clearInterval(timer);
    transport.close();
    await active;
    await notifying;
    await bridge?.close();
  };
  try {
    const botOpenId = await transport.identity();
    const runtime = new OpenMausBotChatRuntime({ url: options.url, botId: config.botId, token: record.token, downloadDirectory: config.downloadDirectory });
    const environmentId = await runtime.connect();
    const scope = chatHash([environmentId, runtime.origin, config.domain, config.appId, config.botId, record.token]);
    bridge = new FeishuBotRouter({ runtime, transport, defaultBotId: config.botId,
      statePath: join(options.dataDir, `feishu-${scope.slice(0, 16)}.state.json`), scope,
      allowed: message => (!options.allowed || options.allowed()) && feishuMessageAllowed(message, { ...record.configuration, allowedUsers: activeFeishuUsers(record) }) });
    const running = bridge;
    onState("connecting");
    await transport.start(async raw => {
      if (closed) throw new Error("Feishu connection is closing");
      if (options.allowed && !options.allowed()) return;
      if (access?.accept(raw)) return;
      const message = feishuMessage(raw, managedFeishuConfig(record, options.url), botOpenId, message => running.hasRoute(message));
      if (!message) return;
      await running.accept(message);
    }, input => running.control(input), input => running.select(input), raw => access?.control(raw) ?? Promise.resolve(null));
    timer = setInterval(() => {
      if (closed) return;
      if (!notifying && access) notifying = access.tick().finally(() => { notifying = undefined; });
      if (active) return;
      if (options.allowed && !options.allowed()) { onState("error"); void close(); return; }
      active = Promise.resolve().then(() => { transport.assertConnection(); return running.tick(); })
        .catch(() => { onState("error"); closed = true; if (timer) clearInterval(timer); transport.close(); })
        .finally(() => { active = undefined; });
    }, 1_000);
    timer.unref();
    return { close, access };
  } catch {
    await close();
    throw new Error("Feishu connection could not be started");
  }
}
