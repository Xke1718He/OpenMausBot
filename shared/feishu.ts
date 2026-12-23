export const feishuDurations = ["1h", "1d", "7d", "30d", "permanent"] as const;
export type FeishuDuration = typeof feishuDurations[number];
export const defaultFeishuDuration: FeishuDuration = "7d";

export type FeishuGroupAccess = "allowlist" | "everyone";

/** Configuration entered on the Feishu card. Secret values are accepted only on writes and never returned. */
export interface FeishuConnectionInput {
  displayName?: string;
  administrators?: string[];
  defaultDuration?: FeishuDuration;
  accessPolicy?: "allowlist" | "approval" | "deny";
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

/** Display information fetched with this connection's Feishu credentials. */
export interface FeishuPerson { id: string; name?: string; avatar?: string; department?: string; remark?: string }
/** Durable access application, scoped to one saved connection. */
export interface FeishuAccessRequest {
  id: string; userId: string; at: number; state: "pending" | "approved" | "rejected" | "cancelled" | "expired" | "revoked" | "lapsed" | "renewed";
  expiresAt?: number; renewal?: boolean;
  decidedBy?: string; decidedAt?: number;
}
export interface FeishuPeople { allowedUsers: string[]; people: FeishuPerson[]; requests: FeishuAccessRequest[] }
