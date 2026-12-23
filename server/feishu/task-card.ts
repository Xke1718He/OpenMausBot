import { z } from "zod";
import type { ChatTaskControl, ChatTaskView } from "../messaging/contracts.ts";
import type { TaskProgress } from "../messaging/task-progress.ts";

const labels: Record<ChatTaskView["phase"], string> = {
  queued: "等待处理", downloading: "正在下载附件", submitting: "正在提交任务", working: "正在处理",
  waiting: "等待你处理", paused: "已暂停", awaiting_description: "等待处理要求", completed: "已完成", failed: "处理失败", stopped: "已结束",
};
const plain = (content: string) => ({ tag: "plain_text", content });
const escaped = (text: string) => text.replace(/[&<>*~[\]()#_`]/g, char => `&#${char.charCodeAt(0)};`);
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const speed = (bytes: number | undefined) => bytes === undefined ? "测速中" : bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB/s`
  : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB/s` : `${Math.round(bytes)} B/s`;
const remainingTime = (seconds: number) => seconds < 60 ? `${seconds} 秒` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  : `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;

const markers = {
  running: ["◉", "blue", "执行中"], success: ["✓", "green", "已完成"], failed: ["×", "red", "失败"],
  interrupted: ["■", "grey", "已中断"], unknown: ["○", "grey", "结果未知"],
} as const;

function timelineRow(symbol: string, color: string, content: string, last = false) {
  const marker = `<font color='${color}'>${symbol}</font>`;
  return { tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
    { tag: "column", width: "20px", vertical_align: "top", elements: [
      { tag: "markdown", text_align: "center", content: last ? marker : `${marker}\n<font color='grey'>│</font>` },
    ] },
    { tag: "column", width: "weighted", weight: 1, elements: [{ tag: "markdown", content }] },
  ] };
}

function taskTimeline(view: ChatTaskView, progress: TaskProgress, color: string) {
  const { total, steps } = progress;
  const completed = view.phase === "completed";
  const status = completed ? "任务已完成" : view.phase === "working" ? "任务进行中" : labels[view.phase];
  const title = [status, remainingTime(view.elapsedSeconds), ...(total ? [`${total} 个步骤`] : [])].join(" · ");
  const rows = [timelineRow("●", "grey", `**已接收任务**\n${escaped(view.title.slice(0, 120))}`)];
  if (total > steps.length) rows.push(timelineRow("⋯", "grey", `已省略前 ${total - steps.length} 个步骤`));
  for (const step of steps) {
    const [symbol, tone, state] = markers[step.status];
    rows.push(timelineRow(symbol, tone, `${escaped(step.label)}\n<font color='${tone}'>${state}</font>`));
  }
  const current = view.phase === "working" ? view.detail ? escaped(view.detail.slice(0, 1000)) : "正在处理" : status;
  rows.push(timelineRow(completed ? "✓" : view.phase === "failed" ? "×" : "●", color, current, true));
  return {
    tag: "collapsible_panel", expanded: !completed, vertical_spacing: "0px", padding: "8px 0px 0px 0px",
    header: {
      title: plain(title), vertical_align: "center", icon_position: "follow_text",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" }, icon_expanded_angle: -180,
    },
    elements: rows,
  };
}

export function feishuTaskCard(view: ChatTaskView) {
  const terminal = ["completed", "failed", "stopped"].includes(view.phase);
  const color = view.phase === "failed" ? "red" : view.phase === "completed" ? "green" : view.phase === "waiting" || view.phase === "paused" ? "orange" : "blue";
  const timeline = view.progress && !view.download ? taskTimeline(view, view.progress, color) : undefined;
  const elements: Record<string, unknown>[] = timeline ? [timeline] : [{ tag: "column_set", flex_mode: "none", columns: [{
    tag: "column", width: "weighted", weight: 1, background_style: "grey-50", padding: "12px", vertical_spacing: "4px", elements: [
      { tag: "markdown", content: `**${escaped(view.title.slice(0, 120))}**` },
      { tag: "markdown", text_size: "notation", content: `已用时 ${Math.floor(view.elapsedSeconds / 60)} 分 ${view.elapsedSeconds % 60} 秒` },
    ],
  }] }];
  if (view.replacedConversation) elements.unshift({ tag: "div", text: plain("原会话已不可用，已开启新会话。") });
  if (view.sessionTitle) elements.unshift({ tag: "div", text: plain(`会话 · ${view.sessionTitle}`) });
  if (view.download) {
    const file = view.download;
    elements.push({ tag: "markdown", content: `${escaped(file.name)} · 附件 ${file.index}/${file.count}\n${megabytes(file.received)}${file.total === undefined ? " · 总大小未知" : ` / ${megabytes(file.total)}`}\n当前速率 ${speed(file.bytesPerSecond)}${file.etaSeconds === undefined ? "" : ` · 预计${file.overall ? "整体" : ""}剩余 ${remainingTime(file.etaSeconds)}`}` });
    if (file.overall) elements.push({ tag: "markdown", content: `整体进度 ${megabytes(file.overall.received)}${file.overall.total === undefined ? " · 总大小未知" : ` / ${megabytes(file.overall.total)}`}` });
    const progress = file.overall?.total === undefined ? file : file.overall;
    if (progress.total && progress.total > 0) elements.push({ tag: "chart", height: "80px", preview: false, chart_spec: {
      type: "linearProgress", direction: "horizontal", data: { values: [{ type: file.overall?.total === undefined ? "当前文件进度" : "整体进度", value: Math.min(1, progress.received / progress.total) }] },
      xField: "value", yField: "type", seriesField: "type", axes: [{ orient: "bottom", min: 0, max: 1, visible: false }],
    } });
  }
  if (view.detail && (!timeline || view.phase === "failed" || view.phase === "waiting")) {
    elements.push({ tag: "markdown", content: escaped(view.detail.slice(0, 1000)) });
  }
  const button = (action: "pause" | "resume" | "stop", content: string) => ({
    tag: "button", text: plain(content), type: action === "stop" ? "danger" : "primary_filled",
    behaviors: [{ type: "callback", value: { jobId: view.id, action, revision: view.revision } }],
  });
  const buttons: Record<string, unknown>[] = [];
  if (!terminal) {
    if (view.phase !== "awaiting_description") buttons.push(button(view.phase === "paused" ? "resume" : "pause", view.phase === "paused" ? "继续" : "暂停"));
    buttons.push(button("stop", "结束任务"));
  }
  if (view.url) buttons.push({ tag: "button", text: plain("查看会话"), type: "default", behaviors: [{ type: "open_url", default_url: view.url }] });
  if (buttons.length) elements.push({ tag: "column_set", flex_mode: "none", columns: buttons.map(value => ({ tag: "column", width: "weighted", weight: 1, elements: [value] })) });
  if (!terminal) elements.push({ tag: "markdown", text_size: "notation", content: "仅任务发起人可操作。暂停会中断当前处理，继续时从已有会话接续。" });
  return { schema: "2.0", config: { update_multi: true, width_mode: "default", enable_forward: false },
    ...(!timeline ? { header: { title: plain(labels[view.phase]), template: color } } : {}), body: { vertical_spacing: "12px", elements } };
}

const callbackSchema = z.object({
  operator: z.object({ open_id: z.string().regex(/^ou_[\w-]+$/) }),
  context: z.object({ open_message_id: z.string().regex(/^om_[\w-]+$/), open_chat_id: z.string().regex(/^oc_[\w-]+$/) }),
  action: z.object({ tag: z.literal("button"), value: z.object({ jobId: z.string().regex(/^[a-f0-9]{64}$/), action: z.enum(["pause", "resume", "stop"]), revision: z.number().int().nonnegative() }).strict() }),
});

export function feishuTaskControl(raw: unknown): ChatTaskControl | null {
  const parsed = callbackSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { operator, context, action } = parsed.data;
  return { ...action.value, senderId: operator.open_id, chatId: context.open_chat_id, messageId: context.open_message_id };
}
