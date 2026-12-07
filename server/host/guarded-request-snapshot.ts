import type { Store } from "../store.ts";
import { requestConflict } from "../guarded-requests.ts";
import { buildGuardedRequestSnapshot } from "./direct-request-result.ts";

interface GuardedRequestSnapshotDeps {
  store: Pick<Store, "taskByThread" | "activeLeaf" | "messagesFor">;
  ownerFor(threadId: string): { messageId?: string; stopped?: boolean; turnId: string | null; generation: string } | undefined;
  threadBusy(botId: string, threadId: string): boolean;
  directRootPending(threadId: string): boolean;
}

export function createGuardedRequestSnapshot({ store, ownerFor, threadBusy, directRootPending }: GuardedRequestSnapshotDeps) {
  return function guardedRequestSnapshot(botId: string, threadId: string, sendId: string, compact = false) {
    if (!store.taskByThread(botId, threadId)) throw requestConflict("No such conversation for this bot");
    return buildGuardedRequestSnapshot(store.messagesFor(threadId), store.activeLeaf(threadId), sendId,
      () => ({ owner: ownerFor(threadId), busy: threadBusy(botId, threadId) }), () => directRootPending(threadId), compact);
  };
}
