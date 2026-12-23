import { z } from "zod";
import type { Message } from "../store.ts";

export const resumePrompt = "继续完成此前暂停的请求。先检查已经完成的步骤和现有结果，避免重复执行；尚需审批的操作仍须审批。";
export const historyPosition = z.object({
  page: z.number().int().nonnegative(),
  count: z.number().int().min(0).max(10),
  anchor: z.string().regex(/^[\w-]{1,128}$/).optional(),
});
export type HistoryPosition = z.infer<typeof historyPosition>;
export const historySchema = z.object({
  anchor: historyPosition.shape.anchor,
  pages: z.number().int().nonnegative(),
  messages: z.array(z.object({ role: z.enum(["user", "bot"]), at: z.number(), text: z.string() })).max(10),
});
export type History = z.infer<typeof historySchema>;

export function historyPage(path: Message[], { page, count, anchor }: HistoryPosition): History {
  const rounds: Message[][] = [];
  let current: Message[] | undefined;
  for (const line of path) {
    if (line.role === "user") {
      current = undefined;
      if (line.kind === "text" && !line.automated && !line.relayed && /^[a-f0-9]{64}$/.test(line.sendId ?? "")) {
        current = [line];
        rounds.push(current);
      }
    } else if (current && line.role === "bot" && line.kind === "text" && line.turnTerminal && line.turnSucceeded &&
      line.requestMessageId === current[0].id && line.text) {
      current[1] = line;
    }
    if (line.id === anchor) break;
  }
  const units = count ? rounds.flat().map(line => [line]) : rounds;
  const last = units.at(-1)?.at(-1)?.id;
  const size = count || 3;
  const end = units.length - page * size;
  if (end <= 0 || (anchor && last !== anchor)) return { pages: 0, messages: [] };
  return {
    anchor: last, pages: Math.ceil(units.length / size),
    messages: units.slice(Math.max(0, end - size), end).flat().reverse().map(({ role, at, text = "" }) => ({
      role: role === "user" ? "user" : "bot", at,
      text: text === resumePrompt ? "继续任务" : text.replace(/<attached-(?:image|file|folder)\s+path="[^"]*"[^>]*\/>/g, "[附件]"),
    })),
  };
}
