export type FeishuGroupAccess = "allowlist" | "everyone";

/** Configuration entered on the Feishu card. Secret values are accepted only on writes and never returned. */
export interface FeishuConnectionInput {
  displayName?: string;
  appId: string;
  appSecret?: string;
  botId: string;
  domain: "feishu" | "lark";
  allowedUsers: string[];
  allowedChats: string[];
  /** File download folder on the backend host. Accepts an absolute path or ~/; empty uses the attachment store. */
  downloadDirectory?: string;
  /** Fallback for groups without an explicit per-chat mode. Defaults to allowlist. */
  groupAccess?: FeishuGroupAccess;
  /** Access mode for each chat_id in allowedChats. Private chats always use allowedUsers. */
  groupAccessByChat?: Record<string, FeishuGroupAccess>;
}

export function feishuGroupAccess(config: Pick<FeishuConnectionInput, "groupAccess" | "groupAccessByChat">, chatId: string): FeishuGroupAccess {
  return config.groupAccessByChat?.[chatId] ?? config.groupAccess ?? "allowlist";
}

/** GET /api/feishu. The saved application secret and internal session token are never exposed. */
export interface FeishuConnectionStatus {
  state: "not-connected" | "connecting" | "connected" | "reconnecting" | "error" | "blocked";
  saved: boolean;
  configuration: Omit<FeishuConnectionInput, "appSecret"> | null;
}

export interface FeishuConnection {
  id: string;
  state: FeishuConnectionStatus["state"];
  configuration: Omit<FeishuConnectionInput, "appSecret">;
}

/** GET /api/feishu/connections and the result of each scoped mutation. */
export interface FeishuConnectionList {
  state: FeishuConnectionStatus["state"];
  connections: FeishuConnection[];
}

export const FEISHU_SEARCH = "飞书 feishu lark larksuite messaging chat 消息 通讯";
export const FEISHU_CATALOG_CARD = { slug: "feishu", categories: ["Communication"] };
