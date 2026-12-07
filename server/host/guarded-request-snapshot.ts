import type { Store } from "../store.ts";
import { compactRequestMessages, guardedRequestPath, requestConflict, requestNeedsInput } from "../guarded-requests.ts";
import { slimMessage } from "./message-pages.ts";

interface GuardedRequestSnapshotDeps {
  store: Pick<Store, "taskByThread" | "activeLeaf" | "messagesFor">;
  ownerFor(threadId: string): { messageId?: string; stopped?: boolean; turnId: string | null; generation: string } | undefined;
  threadBusy(botId: string, threadId: string): boolean;
  directRootPending(threadId: string): boolean;
}

export function createGuardedRequestSnapshot({ store, ownerFor, threadBusy, directRootPending }: GuardedRequestSnapshotDeps) {
  return function guardedRequestSnapshot(botId: string, threadId: string, sendId: string, compact = false) {
    if (!store.taskByThread(botId, threadId)) throw requestConflict("No such conversation for this bot");
    const activeLeafId = store.activeLeaf(threadId);
    const messages = guardedRequestPath(store.messagesFor(threadId), activeLeafId, sendId, compact);
    const messageId = messages[0].id;
    const owner = ownerFor(threadId);
    const busy = threadBusy(botId, threadId);
    const waiting = messages.some(requestNeedsInput) || directRootPending(threadId);
    const latestTerminal = messages.findLast(message => message.role === "bot" && message.kind === "text" && message.turnTerminal);
    const latestTurn = messages.findLast(message => message.turnId);
    const latestOutcome = messages.findLast(message => message.turnSucceeded !== undefined);
    // A restart keeps proven annotations, not an execution lease: unproven output or another live owner always requires the workspace.
    const foreign = messages[0].requestCancelled || (owner && (owner.messageId !== messageId || owner.stopped)) ||
      (busy && !owner) || messages.slice(1).some(message =>
        (message.turnId || (message.role === "bot" && message.kind === "text")) && message.requestMessageId !== messageId);
    const failed = compact && !foreign && !busy && !waiting && latestOutcome?.turnSucceeded === false && Boolean(latestOutcome.turnId) &&
      latestOutcome.turnId === latestTurn?.turnId && (!owner || owner.turnId === latestTurn?.turnId);
    const untracked = foreign ||
      (!busy && !waiting && (messages[0].requestPending !== false || !latestTerminal?.turnSucceeded || latestTurn?.turnId !== latestTerminal.turnId ||
        latestOutcome?.turnSucceeded !== true || (owner && owner.turnId !== latestTerminal.turnId)));
    const snapshot = {
      messageId, activeLeafId,
      phase: failed ? "failed" : untracked ? "untracked" : waiting ? "waiting" : busy ? "working" : "settled",
      activeTurnId: busy ? owner?.turnId ?? null : null,
      executionId: owner?.generation ?? null,
      messages: compact ? compactRequestMessages(messages) : messages.map(slimMessage),
    };
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 1024 * 1024) {
      throw Object.assign(new Error("Open this request in the workspace; its transcript exceeds the response limit"), { status: 413 });
    }
    return snapshot;
  };
}
