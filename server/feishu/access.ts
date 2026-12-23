import type { FeishuConnectionRecord } from "./connection-store.ts";
import type { ChatMessage } from "../messaging/contracts.ts";
import type { FeishuConfig } from "./config.ts";
import { feishuGroupAccess } from "../../shared/feishu.ts";

export function feishuMessageAllowed(
  message: Pick<ChatMessage, "kind" | "chatId" | "senderId">,
  config: Pick<FeishuConfig, "allowedUsers" | "allowedChats" | "groupAccess" | "groupAccessByChat" | "administrators">,
): boolean {
  const listedUser = config.allowedUsers.includes(message.senderId) || Boolean(config.administrators?.includes(message.senderId));
  return message.kind === "direct" ? listedUser
    : config.allowedChats.includes(message.chatId) && (feishuGroupAccess(config, message.chatId) === "everyone" || listedUser);
}

export function activeFeishuUsers(record: FeishuConnectionRecord, now = Date.now()) {
  const expired = new Set(record.accessData?.requests.filter(r => r.state === "approved" && r.expiresAt !== undefined && r.expiresAt <= now).map(r => r.userId));
  return record.configuration.allowedUsers.filter(id => !expired.has(id));
}
