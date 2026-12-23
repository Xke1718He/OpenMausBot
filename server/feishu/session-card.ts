import type { History, HistoryPosition } from "../messaging/history.ts";
import type { ChatSession } from "../messaging/state.ts";

export const SESSION_PAGE_SIZE = 5;
const plain = (content: string) => ({ tag: "plain_text", content });
const row = (items: unknown[]) => ({
  tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
  columns: items.map(item => ({ tag: "column", width: "auto", elements: [item] })),
});
const button = (text: string, value: object, primary = false) => ({
  tag: "button", text: plain(text), type: primary ? "primary_filled" : "default", behaviors: [{ type: "callback", value }],
});
const card = (title: string, elements: Record<string, unknown>[]) => ({
  schema: "2.0", config: { update_multi: true, enable_forward: false },
  header: { title: plain(title), template: "blue" }, body: { vertical_spacing: "8px", elements },
});

export function sessionListCard(menuId: string, bot: string, sessions: ChatSession[], page = 0) {
  const pages = Math.max(1, Math.ceil(sessions.length / SESSION_PAGE_SIZE));
  const elements: Record<string, unknown>[] = [
    { tag: "div", text: plain(`当前机器人 · ${bot}`) },
    button("新建会话", { action: "new_session", menuId }, true),
  ];
  for (const session of sessions.slice(page * SESSION_PAGE_SIZE, (page + 1) * SESSION_PAGE_SIZE)) {
    const active = session === sessions[0];
    const time = new Date(session.updatedAt).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    elements.push({ tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
      { tag: "column", width: "weighted", weight: 1, elements: [
        { tag: "div", text: plain(session.title || "新会话") },
        { tag: "markdown", text_size: "notation", content: time },
      ] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [
        button("查看历史", { action: "session_history", menuId, sessionId: session.route, page: 0, count: 0 }),
      ] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [
        active ? { tag: "div", text: plain("当前会话") } : button("切换", { action: "select_session", menuId, sessionId: session.route }),
      ] },
    ] });
  }
  if (pages > 1) elements.push(row([
    ...(page > 0 ? [button("上一页", { action: "session_page", menuId, page: page - 1 })] : []),
    { tag: "div", text: plain(`${page + 1} / ${pages}`) },
    ...(page + 1 < pages ? [button("下一页", { action: "session_page", menuId, page: page + 1 })] : []),
  ]));
  elements.push({ tag: "markdown", text_size: "notation", content: sessions.length ? "切换只影响后续消息。发送 /rename 新名称 可重命名当前会话。" : "暂无会话。直接发送消息即可开始。" });
  return card("会话管理", elements);
}

export function sessionConfirmation(bot: string, title: string, menuId?: string) {
  return card(title ? "已切换会话" : "已开启新会话", [
    { tag: "div", text: plain(`${bot} · ${title || "新会话"}`) },
    { tag: "div", text: plain(title ? "后续消息将继续此会话。发送 /session 查看其他会话。" : "下一条消息将使用全新上下文。已有任务继续运行。") },
    ...(menuId ? [button("查看历史会话", { action: "session_page", menuId, page: 0 })] : []),
  ]);
}

export const sessionHelp = () => card("私聊指令", [{ tag: "div", text: plain([
  "/new　开启空白会话", "/new 分析日志　新建会话并执行任务", "/session　查看或切换历史会话",
  "/history　查看最近 3 轮对话", "/history 10　查看最近 10 条消息（可选 1–10）",
  "/rename 新名称　重命名当前会话", "/bot　切换机器人", "/stop　停止当前会话的任务", "/help　查看私聊指令",
].join("\n")) }]);

export type HistoryView = HistoryPosition & { index?: number; part?: number };
const markdown = (text: string) => ({
  tag: "markdown", content: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/!\[/g, "\\![") || "（空消息）",
});

function historyTitle(title?: string) {
  const name = title?.replace(/^feishu DM[:：]\s*/i, "").replace(/\s+/g, " ").trim();
  if (!name) return "会话历史";
  const chars = Array.from(name);
  return "会话历史 · " + (chars.length > 20 ? chars.slice(0, 20).join("") + "…" : name);
}

function historyPreview(text: string) {
  const chars = Array.from(text);
  if (chars.length <= 150 && text.split("\n").length <= 6) return;
  const excerpt = chars.slice(0, 150).join("").split("\n").slice(0, 5).join("\n");
  const paragraph = excerpt.split(/\n\s*\n/)[0];
  if (paragraph.length >= 36 && paragraph !== excerpt) return paragraph;
  const boundary = Math.max(excerpt.lastIndexOf("\n"), excerpt.lastIndexOf("。") + 1);
  return (boundary >= 48 ? excerpt.slice(0, boundary) : excerpt).trimEnd() + "…";
}

function historyLabel(line: History["messages"][number], previous?: History["messages"][number]) {
  const date = new Date(line.at);
  const day = previous && date.toDateString() === new Date(previous.at).toDateString()
    ? "" : date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }) + " ";
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return {
    tag: "markdown", text_size: "notation",
    content: `**${line.role === "user" ? "你" : "助手"}**　<font color='grey'>${day}${time}</font>`,
  };
}

export function sessionHistoryCard(menuId: string, sessions: ChatSession[], session: ChatSession | undefined, history: History, view: HistoryView) {
  const elements: Record<string, unknown>[] = [];
  const { page, count, index, part = 0 } = view;
  const action = { action: "session_history", menuId, sessionId: session?.route, page, count, anchor: history.anchor };
  const back = button("返回会话列表", { action: "session_page", menuId, page: session ? Math.floor(sessions.indexOf(session) / SESSION_PAGE_SIZE) : 0 });
  const title = historyTitle(session?.title);
  if (index !== undefined && history.messages[index]) {
    const line = history.messages[index];
    const chars = Array.from(line.text);
    const parts = Math.ceil(chars.length / 1600);
    if (part < parts) return card(title, [
      historyLabel(line), markdown(chars.slice(part * 1600, (part + 1) * 1600).join("")),
      row([
        ...(part ? [button("上一段", { ...action, index, part: part - 1 })] : []),
        { tag: "div", text: plain(`${part + 1} / ${parts}`) },
        ...(part + 1 < parts ? [button("下一段", { ...action, index, part: part + 1 })] : []),
      ]),
      button("返回历史", action),
    ]);
  }
  if (!history.messages.length) elements.push({ tag: "div", text: plain(view.anchor ? "历史内容已变化，请从会话列表重新打开。" : "暂无可查看的对话。") });
  history.messages.forEach((line, i) => {
    const preview = historyPreview(line.text);
    const content = [
      historyLabel(line, history.messages[i - 1]),
      markdown(preview ?? line.text),
      ...(preview ? [button("展开全文", { ...action, index: i })] : []),
    ];
    if (line.role === "user") {
      elements.push({ tag: "column_set", flex_mode: "none", columns: [{
        tag: "column", width: "weighted", weight: 1, background_style: "grey-50", padding: "12px",
        vertical_spacing: "4px", elements: content,
      }] });
    } else elements.push(...content);
  });
  if (history.messages.length) elements.push({ tag: "hr" });
  const displayPage = page + 1;
  if (history.pages > 1) elements.push(row([
    ...(displayPage > 1 ? [button("上一页", { ...action, page: page - 1 })] : []),
    { tag: "div", text: plain(`第 ${displayPage} / ${history.pages} 页`) },
    ...(displayPage < history.pages ? [button("下一页", { ...action, page: page + 1 })] : []),
  ]));
  elements.push(row([back, ...(session && session !== sessions[0] ? [button("继续此会话", { action: "select_session", menuId, sessionId: session.route }, true)] : [])]));
  return card(title, elements);
}
