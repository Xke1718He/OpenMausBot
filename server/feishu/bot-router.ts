import { SESSION_PAGE_SIZE, sessionConfirmation, sessionHelp, sessionHistoryCard, sessionListCard, type HistoryView } from "./session-card.ts";
import type { ChatMessage, ChatTaskControl } from "../messaging/contracts.ts";
import { ChatBridge } from "../messaging/bridge.ts";
import { OpenMausBotChatRuntime } from "../messaging/openmausbot.ts";
import { chatHash, chatRoute, initialTitle, ChatState, type ChatSession } from "../messaging/state.ts";
import { BOT_PAGE_SIZE, feishuBotCard, type FeishuBotAction, type FeishuBotActionResult } from "./bot-card.ts";
import { FeishuBotRoutingState, type FeishuBotMenu, type FeishuSessionMenu } from "./bot-routing-state.ts";
import type { FeishuTransport } from "./transport.ts";

const selectionRoute = (message: ChatMessage) => chatHash([chatRoute(message), message.senderId]);
interface FeishuBotRouterOptions {
  runtime: OpenMausBotChatRuntime; defaultBotId: string; transport: FeishuTransport;
  statePath: string; scope: string; allowed: (message: ChatMessage) => boolean; log?: (message: string) => void;
}
export class FeishuBotRouter {
  private readonly routing: FeishuBotRoutingState;
  private readonly bridges = new Map<string, { bridge: ChatBridge; state: ChatState }>();
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly options: FeishuBotRouterOptions;

  constructor(options: FeishuBotRouterOptions) {
    this.options = options;
    this.routing = new FeishuBotRoutingState(`${options.statePath}.bots.json`, options.scope);
    this.forBot(options.defaultBotId);
    for (const botId of this.routing.data.botIds) this.forBot(botId);
  }

  hasRoute(message: ChatMessage): boolean {
    return [...this.bridges.values()].some(item => item.state.hasRoute(message)) ||
      Object.hasOwn(this.routing.data.selections, selectionRoute(message)) ||
      this.routing.data.menus.some(menu => menu.route === selectionRoute(message) && menu.expiresAt > Date.now());
  }

  accept(message: ChatMessage): Promise<void> {
    return this.serialize(async () => {
      if (this.closed) throw new Error("Feishu router is closing");
      if (!this.options.allowed(message)) return;
      if (message.text === "/bot" && !message.attachments?.length) { await this.showBots(message); return; }
      if ([...this.bridges.values()].some(({ state }) => state.jobs.some(job => job.message.id === message.id || job.relatedMessageIds?.includes(message.id)))) return;
      const botId = this.routing.data.selections[selectionRoute(message)] ?? this.options.defaultBotId;
      if (message.kind === "direct") return this.direct(message, botId);
      const result = this.forBot(botId).bridge.accept(message);
      if (result === "full" || result === "closed") throw new Error("Feishu queue is unavailable");
    });
  }

  control(input: ChatTaskControl): "accepted" | "refused" {
    if (this.closed) return "refused";
    for (const { bridge } of this.bridges.values()) if (bridge.control(input) === "accepted") return "accepted";
    return "refused";
  }

  select(input: FeishuBotAction): Promise<FeishuBotActionResult | null> {
    return this.serialize(async () => {
      if (input.action !== "bot_page" && input.action !== "select_bot") return this.selectSession(input);
      const menu = this.routing.data.menus.find(item => item.id === input.menuId);
      if (!menu || !this.menuAllowed(menu, input)) return null;
      const current = this.routing.data.selections[menu.route] ?? this.options.defaultBotId;
      if (input.action === "bot_page") {
        if (input.page >= Math.ceil(menu.bots.length / BOT_PAGE_SIZE)) return null;
        return { text: "已更新 bot 列表。", card: feishuBotCard(menu.id, menu.bots, current, input.page) };
      }
      if (!menu.bots.some(bot => bot.id === input.botId)) return null;
      const bots = await this.options.runtime.listBots();
      const bot = bots.find(item => item.id === input.botId);
      if (!bot || !this.menuAllowed(menu, input)) return null;
      this.forBot(bot.id);
      this.routing.update(() => { this.routing.data.selections[menu.route] = bot.id; menu.selected = true; });
      return { text: `已切换到 ${bot.name}。`, card: feishuBotCard(menu.id, bots, bot.id, 0, true) };
    });
  }

  async tick(): Promise<void> {
    for (const { bridge } of this.bridges.values()) await bridge.tick();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.pending.catch(() => {});
    await Promise.all([...this.bridges.values()].map(({ bridge }) => bridge.close()));
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => {});
    return next;
  }

  private menuAllowed(menu: FeishuBotMenu, input: FeishuBotAction): boolean {
    return !this.closed && !menu.selected && menu.expiresAt > Date.now() && menu.senderId === input.senderId &&
      menu.chatId === input.chatId && menu.messageId === input.messageId &&
      this.routing.data.menus.findLast(item => item.route === menu.route)?.id === menu.id &&
      this.options.allowed({ platform: "feishu", account: "", id: "", text: "", kind: menu.kind, chatId: menu.chatId, senderId: menu.senderId });
  }

  private forBot(botId: string) {
    const existing = this.bridges.get(botId);
    if (existing) return existing;
    const { statePath, scope, defaultBotId, runtime, transport, allowed, log } = this.options;
    const botScope = botId === defaultBotId ? scope : chatHash([scope, botId]);
    const path = botId === defaultBotId ? statePath : `${statePath}.${chatHash([botId]).slice(0, 16)}`;
    const state = new ChatState(path, botScope);
    const bridge = new ChatBridge({ runtime: runtime.forBot(botId), delivery: transport, state, allowed, log });
    if (!this.routing.data.botIds.includes(botId)) this.routing.update(() => { this.routing.data.botIds.push(botId); });
    const item = { bridge, state };
    this.bridges.set(botId, item);
    return item;
  }

  private sessions(state: ChatState, route: string): ChatSession[] {
    const existing = state.sessions[route];
    if (existing) return existing;
    const jobs = state.jobs.filter(job => job.route === route && job.message.text !== "/stop");
    const first = jobs[0];
    return first || state.routes[route] ? [{
      route, title: first?.message.text ? initialTitle(first.message) : "原有会话", updatedAt: jobs.at(-1)?.at ?? Date.now(),
    }] : [];
  }

  private syncTitles(state: ChatState, route: string, list: ChatSession[], titles: Map<string, string>) {
    const updated = list.map(session => {
      const thread = state.routes[session.route];
      const title = thread && titles.get(thread)?.trim();
      if (!title || title === "New thread" || title === "New task" || title === session.title) return session;
      return { ...session, title };
    });
    if (updated.length && (!state.sessions[route] || updated.some((session, i) => session !== list[i]))) {
      this.saveSessions(state, route, updated);
    }
    return updated;
  }

  private saveSessions(state: ChatState, route: string, list: ChatSession[], message?: ChatMessage) {
    const previous = state.sessions[route];
    state.sessions[route] = list;
    try {
      if (message) {
        if (state.enqueue(message) !== "accepted") throw new Error("Feishu queue is unavailable");
      } else state.save();
    } catch (error) {
      if (previous) state.sessions[route] = previous;
      else delete state.sessions[route];
      throw error;
    }
  }

  private async direct(message: ChatMessage, botId: string) {
    const { state } = this.forBot(botId);
    const route = chatRoute(message);
    const list = this.sessions(state, route);
    const current = list[0];
    const { scope, transport, runtime } = this.options;
    const commandId = chatHash([scope, "session-command", message.id]);
    const menus = this.routing.data.sessionMenus;
    const receipt = menus.find(menu => menu.id === commandId);
    if (receipt?.messageId) return;
    const command = !message.attachments?.length && /^\/(new|rename|session|history|help)(?:\s+([\s\S]*))?$/.exec(message.text);
    const action = command && command[1];
    const argument = command && command[2]?.trim() || "";
    if (!action || action === "new" && argument) {
      const task = action === "new" ? { ...message, text: argument } : message;
      if (task.text === "/stop") {
        if (action === "new") await transport.reply(message, "请单独发送 /new，或在后面填写任务内容。", commandId);
        else if (state.enqueue(task) === "full") throw new Error("Feishu queue is unavailable");
        return;
      }
      const start = action === "new" || !current;
      const session = {
        ...(start ? { route: action === "new" ? chatHash([route, commandId]) : route, title: "" } : current),
        updatedAt: Date.now(),
      };
      session.title ||= initialTitle(task);
      this.saveSessions(state, route, [session, ...list.slice(start ? 0 : 1)], task);
      return;
    }
    if (action === "history" && argument && !/^(?:[1-9]|10)$/.test(argument)) {
      await transport.reply(message, "发送 /history 查看最近 3 轮对话，或发送 /history 10 查看最近 10 条消息。数量范围为 1–10。", commandId);
      return;
    }
    if (action === "help") {
      await transport.sendCard(message, sessionHelp(), commandId);
      return;
    }
    if (action === "rename" && (!current || !argument || Array.from(argument).length > 80)) {
      await transport.reply(message, current ? "请发送 /rename 新名称，名称不超过 80 个字符。" : "暂无会话，请先发送 /new。", commandId);
      return;
    }
    const bot = await runtime.forBot(botId).conversationCatalog();
    if (this.closed || !this.options.allowed(message)) return;
    const menu: FeishuSessionMenu = receipt ?? {
      id: commandId, route: selectionRoute(message), owner: route, senderId: message.senderId, chatId: message.chatId,
      botId, expiresAt: Date.now() + 86400_000, selected: action === "rename",
    };
    if (!receipt) this.routing.update(() => {
      this.routing.data.sessionMenus = menus.filter(item => item.expiresAt > Date.now() - 6 * 86400_000);
      this.routing.data.sessionMenus.push(menu);
    });
    if (action === "rename" && current) {
      const title = argument.replace(/\s+/g, " ");
      const thread = state.routes[current.route];
      if (thread) {
        try { await runtime.forBot(botId).renameConversation(thread, title); }
        catch {
          await transport.reply(message, "会话重命名失败，请确认会话仍然存在并重试。", commandId);
          return;
        }
      }
      this.saveSessions(state, route, [{ ...current, title, renamed: true }, ...list.slice(1)]);
      this.routing.update(() => { menu.messageId = message.id; });
      await transport.reply(message, `已将当前会话重命名为「${title}」。`, commandId);
      return;
    }
    if (action === "new") {
      const key = chatHash([route, commandId]);
      if (!list.some(item => item.route === key)) this.saveSessions(state, route, [{ route: key, title: "", updatedAt: Date.now() }, ...list]);
    }
    const sessions = action === "new" ? [] : this.syncTitles(state, route, list, bot.titles);
    const card = action === "new" ? sessionConfirmation(bot.name, "", menu.id)
      : action === "history" ? await this.history(menu, sessions, sessions[0], bot.titles, { page: 0, count: Number(argument) })
      : sessionListCard(menu.id, bot.name, sessions);
    if (this.closed || !this.options.allowed(message)) return;
    const messageId = await transport.sendCard(message, card, commandId);
    this.routing.update(() => { menu.messageId = messageId; });
  }

  private async history(menu: FeishuSessionMenu, sessions: ChatSession[], session: ChatSession | undefined, titles: Map<string, string>, view: HistoryView) {
    const thread = session && this.forBot(menu.botId).state.routes[session.route];
    const history = thread && titles.has(thread)
      ? await this.options.runtime.forBot(menu.botId).conversationHistory(thread, view)
      : { messages: [], pages: 0 };
    return sessionHistoryCard(menu.id, sessions, session, history, view);
  }

  private async selectSession(input: Extract<FeishuBotAction, { action: "session_page" | "session_history" | "select_session" | "new_session" }>): Promise<FeishuBotActionResult | null> {
    const menus = this.routing.data.sessionMenus;
    const menu = menus.find(item => item.id === input.menuId);
    if (!menu) return null;
    const allowed = () => !this.closed && !menu.selected && menu.expiresAt > Date.now() && menu.senderId === input.senderId &&
      menu.chatId === input.chatId && menu.messageId === input.messageId && menus.findLast(item => item.route === menu.route) === menu &&
      (this.routing.data.selections[menu.route] ?? this.options.defaultBotId) === menu.botId &&
      this.options.allowed({ platform: "feishu", account: "", id: "", text: "", kind: "direct", chatId: menu.chatId, senderId: menu.senderId });
    if (!allowed()) return null;
    const bot = await this.options.runtime.forBot(menu.botId).conversationCatalog();
    if (!allowed()) return null;
    const { state } = this.forBot(menu.botId);
    const sessions = this.syncTitles(state, menu.owner, this.sessions(state, menu.owner), bot.titles);
    if (input.action === "session_page") {
      if (input.page >= Math.max(1, Math.ceil(sessions.length / SESSION_PAGE_SIZE))) return null;
      return { text: "已更新会话列表。", card: sessionListCard(menu.id, bot.name, sessions, input.page) };
    }
    const session = input.action === "new_session"
      ? { route: chatHash([menu.owner, menu.id, "new"]), title: "", updatedAt: Date.now() }
      : sessions.find(item => item.route === input.sessionId);
    if (!session) return null;
    if (input.action === "session_history") {
      const card = await this.history(menu, sessions, session, bot.titles, input);
      return allowed() ? { text: "已查看会话历史。", card } : null;
    }
    this.saveSessions(state, menu.owner, [{ ...session, updatedAt: Date.now() }, ...sessions.filter(item => item.route !== session.route)]);
    this.routing.update(() => { menu.selected = true; });
    return { text: input.action === "new_session" ? "已开启新会话。" : "已切换会话。", card: sessionConfirmation(bot.name, input.action === "new_session" ? "" : session.title || "新会话") };
  }

  private async showBots(message: ChatMessage): Promise<void> {
    const id = chatHash([this.options.scope, "bot-menu", message.id]);
    let menu = this.routing.data.menus.find(item => item.id === id);
    if (menu?.messageId) return;
    if (!menu) {
      const bots = await this.options.runtime.listBots();
      if (this.closed || !this.options.allowed(message)) return;
      menu = { id, route: selectionRoute(message), senderId: message.senderId, chatId: message.chatId, kind: message.kind, bots, selected: false, expiresAt: Date.now() + 24 * 3_600_000 };
      const created = menu;
      this.routing.update(() => {
        this.routing.data.menus = this.routing.data.menus.filter(item => item.expiresAt > Date.now() - 6 * 24 * 3_600_000);
        this.routing.data.menus.push(created);
      });
    }
    const current = this.routing.data.selections[menu.route] ?? this.options.defaultBotId;
    const messageId = await this.options.transport.sendCard(message, feishuBotCard(menu.id, menu.bots, current), `${id}:menu`);
    this.routing.update(() => { menu.messageId = messageId; });
  }
}
