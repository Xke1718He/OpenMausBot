import { Domain, EventDispatcher, LoggerLevel, WSClient, type Logger } from "@larksuiteoapi/node-sdk";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { FeishuConnectionStore } from "../server/feishu/connection-store.ts";

const senderSchema = z.object({
  sender: z.object({ sender_type: z.literal("user"), sender_id: z.object({ open_id: z.string().regex(/^ou_[\w-]+$/) }) }),
  message: z.object({ chat_type: z.literal("p2p") }),
});

export function openIdDispatcher(onId: (id: string) => void) {
  const logger: Logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
  return new EventDispatcher({ logger }).register({
    "im.message.receive_v1": (event: unknown) => {
      const parsed = senderSchema.safeParse(event);
      if (parsed.success) onId(parsed.data.sender.sender_id.open_id);
    },
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    connection: { type: "string" }, "data-dir": { type: "string" }, seconds: { type: "string", default: "600" },
    once: { type: "boolean", default: false }, help: { type: "boolean", short: "h" },
  }, strict: true, allowPositionals: false });
  if (values.help) {
    console.log("node --experimental-strip-types scripts/feishu-open-id.ts --connection NAME_OR_ID [--data-dir DIR] [--seconds 600] [--once]");
    console.log("读取已保存的应用凭证，仅显示私聊发送者的 open_id。不会回复消息或修改配置。");
    return;
  }
  const seconds = Number(values.seconds);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error("--seconds must be between 1 and 86400");
  const records = new FeishuConnectionStore(resolve(values["data-dir"] || process.env.OMB_DATA_DIR || join(homedir(), ".openmausbot"))).read();
  const matches = values.connection ? records.filter(record => [record.id, record.configuration.displayName, record.configuration.appId].includes(values.connection)) : records;
  if (matches.length !== 1) throw new Error("请选择唯一的已保存连接，使用 --connection 连接名称、连接 ID 或 App ID");
  const record = matches[0]!;
  let stop!: () => void;
  const done = new Promise<void>(resolve => { stop = resolve; });
  let failure = false;
  const logger: Logger = {
    error() { console.error("飞书 SDK 报错，请检查网络、应用凭证及长连接事件订阅。"); },
    warn() {}, info() {}, debug() {}, trace() {},
  };
  const socket = new WSClient({
    appId: record.configuration.appId, appSecret: record.appSecret,
    domain: record.configuration.domain === "lark" ? Domain.Lark : Domain.Feishu,
    logger, loggerLevel: LoggerLevel.error, autoReconnect: true,
    onReady: () => console.error("已连接。请向该机器人私聊发送一条普通文字消息。"),
    onReconnecting: () => console.error("连接中断，正在重连。"),
    onReconnected: () => console.error("已重新连接。"),
    onError: () => { failure = true; stop(); },
  });
  let received = false;
  let finish: ReturnType<typeof setTimeout> | undefined;
  const dispatcher = openIdDispatcher(id => {
    received = true;
    console.log(JSON.stringify({ open_id: id }));
    if (values.once && !finish) finish = setTimeout(stop, 1000);
  });
  const timer = setTimeout(() => {
    console.error(received ? "监听结束。" : "未收到私聊事件。请检查消息事件订阅，或重新发送消息。");
    stop();
  }, seconds * 1000);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.error(`监听连接 ${record.configuration.displayName || record.id}，最长 ${seconds} 秒。Ctrl+C 退出。`);
  console.error("同一应用的在线客户端会分担事件。如未显示 ID，请再发一条测试消息。此脚本接到的测试消息不会交给 AI 处理。");
  try {
    await socket.start({ eventDispatcher: dispatcher });
    await done;
    if (failure) process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    if (finish) clearTimeout(finish);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    socket.close({ force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error("无法启动监听。请检查连接名称、数据目录和网络。使用 --help 查看参数。");
    process.exitCode = 1;
  });
}
