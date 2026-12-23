import { approvalModeFor } from "../../shared/approval-mode.ts";
import { historyPage, historyPosition } from "../messaging/history.ts";
import type { Store } from "../store.ts";
import type { RouteContext } from "./pass.ts";

export function readOwnedConversation({ url, res, json }: RouteContext, botId: string,
  store: Pick<Store, "projectBotForTask" | "activePath" | "activeLeaf">) {
  const threadId = url.searchParams.get("threadId");
  if (!threadId || !/^[\w-]+$/.test(threadId)) return json(res, 400, { error: "threadId required" });
  const bot = store.projectBotForTask(botId, threadId);
  if (!bot) return json(res, 404, { error: "no such conversation" });
  res.setHeader("cache-control", "no-store");
  if (url.searchParams.has("history")) {
    const position = historyPosition.safeParse({
      page: Number(url.searchParams.get("history")), count: Number(url.searchParams.get("count")),
      anchor: url.searchParams.get("anchor") ?? undefined,
    });
    if (!position.success) return json(res, 400, { error: "invalid history position" });
    return json(res, 200, historyPage(store.activePath(threadId), position.data));
  }
  return json(res, 200, { activeLeafId: store.activeLeaf(threadId), approvalMode: approvalModeFor(bot) });
}
