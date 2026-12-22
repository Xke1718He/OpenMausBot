import { z } from "zod";
import type { WireMessage } from "../../shared/wire.ts";
import type { TurnProgressActivity } from "../../shared/turn-progress.ts";
import { isStoppedTurnName } from "../../shared/client-cancel.ts";
import { failedTurnCause } from "../../shared/failed-turn.ts";
import { redactSecretsInText } from "../redact.ts";

const maxSteps = 12;
export const taskProgressSchema = z.object({
  total: z.number().int().nonnegative(),
  steps: z.array(z.object({
    label: z.string().min(1).max(80),
    status: z.enum(["running", "success", "failed", "interrupted", "unknown"]),
  }).strict()).max(maxSteps),
}).strict();
export type TaskProgress = z.infer<typeof taskProgressSchema>;

const actions: Record<TurnProgressActivity, string> = {
  read: "读取文件", write: "写入文件", edit: "修改文件", command: "执行命令",
  web: "搜索网页", fetch: "访问网页", search: "搜索文件", tool: "调用工具",
};

type Tool = NonNullable<WireMessage["tool"]>;

function stepLabel(tool: Tool): string {
  const step = tool.step;
  const action = actions[step?.activity ?? "tool"];
  if (step?.activity === "web" || step?.activity === "search") return action;
  const target = redactSecretsInText(step?.target || tool.name).trim();
  if (step?.activity === "command") {
    const command = /^(?:git (?:status|diff|log|show|branch|fetch|pull|push|commit|add|rebase|merge)|(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|typecheck|build|install|dev))$/.test(target)
      ? target : target.split(/\s/, 1)[0]!;
    return /^[\w.-]+(?: [\w.-]+){0,2}$/.test(command) ? `${action} · ${command.slice(0, 60)}` : action;
  }
  return target.length <= 60 && /^[\p{L}\p{N}_.-]+$/u.test(target) ? `${action} · ${target}` : action;
}

export function requestProgress(messages: WireMessage[]): TaskProgress {
  const tools: Tool[] = [];
  let total = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    const { role, kind, requestMessageId, tool } = messages[i]!;
    if (role !== "bot" || kind !== "activity" || requestMessageId !== messages[0]!.id || !tool) continue;
    if (tool.setup || tool.rescue || tool.nameCode || tool.name.startsWith("notice:") ||
        isStoppedTurnName(tool.name) || failedTurnCause(tool.name) !== null) continue;
    total++;
    if (tools.length < maxSteps) tools.push(tool);
  }
  return { total, steps: tools.reverse().map(tool => ({
    label: stepLabel(tool), status: tool.ok === undefined ? "running" : tool.ok ? "success" : "failed",
  })) };
}

export function continuedProgress(previous: TaskProgress | undefined, current: TaskProgress): TaskProgress {
  if (!previous) return current;
  return { total: previous.total + current.total, steps: [...previous.steps, ...current.steps].slice(-maxSteps) };
}

export function closeProgress(progress: TaskProgress, status: "interrupted" | "unknown"): TaskProgress {
  return { ...progress, steps: progress.steps.map(step => step.status === "running" ? { ...step, status } : step) };
}
