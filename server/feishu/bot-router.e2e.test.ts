import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";
import { OpenMausBotChatRuntime } from "../messaging/openmausbot.ts";
import { ChatState } from "../messaging/state.ts";
import { FakeFeishu } from "../testing/fake-feishu.ts";
import { FeishuBotRouter } from "./bot-router.ts";
import { feishuConfigSchema } from "./config.ts";
import { feishuMessage } from "./events.ts";
import { feishuMessageAllowed } from "./access.ts";
import type { FeishuTransport } from "./transport.ts";

let fixture: VerificationServer;
let platform: FakeFeishu;
let transport: FeishuTransport;
let runtime: OpenMausBotChatRuntime;
let router: FeishuBotRouter;
let main = "", other = "", statePath = "";
let revoked = false;
const evidence: { method: string; url: string; body?: Record<string, unknown> }[] = [];
const config = feishuConfigSchema.parse({ appId: "cli_0123456789abcdef", botId: "placeholder", url: "http://127.0.0.1:8799", allowedUsers: ["ou_alice", "ou_bob"], allowedChats: ["oc_group"], groupAccessByChat: { oc_group: "everyone" } });
function raw(id: string, text: string, sender = "ou_alice", root?: string, mention = true) {
  return {
    sender: { sender_type: "user", sender_id: { open_id: sender } }, message: {
      message_id: id, chat_id: root ? "oc_group" : `oc_${sender}`, chat_type: root ? "group" : "p2p", message_type: "text",
      content: JSON.stringify({ text }), ...(root ? { root_id: root, ...(mention ? { mentions: [{ key: "@bot", id: { open_id: "ou_bot" } }] } : {}) } : {}),
    },
  };
}
function startRouter() {
  return new FeishuBotRouter({ runtime, transport, statePath, scope: "bot-router-fixture", defaultBotId: main, allowed: message => !revoked && feishuMessageAllowed(message, config) });
}
async function menu(id: string, sender = "ou_alice", root?: string) {
  await platform.emit(raw(id, "/bot", sender, root));
  const [messageId, card] = [...platform.cards].find(([, card]) => card.sourceId === id)!;
  const content = JSON.stringify(card.content);
  const menuId = /"menuId":"([a-f0-9]{64})"/.exec(content)![1]!;
  return { messageId, menuId, value: { action: "select_bot", menuId, botId: other } };
}
async function choose(id: string, botId: string, sender = "ou_alice", root?: string) {
  const card = await menu(id, sender, root);
  const result = await platform.click(card.messageId, sender, root ? "oc_group" : `oc_${sender}`, { ...card.value, botId });
  expect(result).toMatchObject({ toast: { type: "info" }, card: { type: "raw" } });
  return card;
}
async function settle(messageIds: string[]) {
  await expect.poll(async () => {
    await router.tick();
    return messageIds.every(id => platform.replies.some(reply => reply.messageId === id && reply.text === "Bot selection fixture reply"));
  }, { timeout: 30_000, interval: 100 }).toBe(true);
}
const sent = () => evidence.filter(item => item.method === "POST" && item.url.endsWith("/messages/owned"));
const botSends = (botId: string) => sent().filter(item => item.url.includes(`/bots/${botId}/`));

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TOOL_CALLS: "[]", FAKE_CLAUDE_REPLIES: JSON.stringify(Array<string>(20).fill("Bot selection fixture reply")) });
  main = ((await runControlOmb(["new-bot", "--name", "Default fixture", "--url", fixture.info.url])) as { bot: { id: string } }).bot.id;
  other = ((await runControlOmb(["new-bot", "--name", "Direct fixture", "--url", fixture.info.url])) as { bot: { id: string } }).bot.id;
  for (const [botId, profile] of [
    [main, { title: "项目协调", description: "拆分任务，跟进项目进度。" }],
    [other, { title: "软件开发", description: "编写代码、审查变更并验证结果。", soul: "private-fixture-instructions" }],
  ] as const) {
    const response = await fetch(`${fixture.info.url}/api/bots/${botId}`, { method: "PATCH", headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify(profile) });
    expect(response.status).toBe(200);
  }
  const tokenPath = join(fixture.info.dataDir, "bridge-token");
  await runControlOmb(["connect", fixture.info.url, "--out", tokenPath]);
  runtime = new OpenMausBotChatRuntime({ url: fixture.info.url, botId: main, token: readFileSync(tokenPath, "utf8").trim(), fetch: async (url, init) => {
    evidence.push({ method: init?.method ?? "GET", url: String(url), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
    return fetch(url, init);
  } });
  await runtime.connect();
  platform = new FakeFeishu(); await platform.listen(); transport = platform.transport(config);
  statePath = join(fixture.info.dataDir, "feishu-routing.state.json");
  const legacy = new ChatState(statePath, "bot-router-fixture");
  legacy.enqueue(feishuMessage(raw("om_legacy", "Default request before switching"), config, "ou_bot")!);
  router = startRouter();
  await transport.start(async event => {
    const message = feishuMessage(event, config, "ou_bot", message => router.hasRoute(message));
    if (message) await router.accept(message);
  }, input => router.control(input), input => router.select(input));
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  transport?.close(); await router?.close();
  if (fixture) {
    const evidencePath = `${fixture.info.logPath}.bot-routing.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence, cards: platform ? [...platform.cards] : [], replies: platform?.replies,
      limitation: "Isolated fake engine and Feishu API; no live WebSocket connection or Feishu client rendering." }, null, 2));
    console.info(JSON.stringify({ evidencePath }));
  }
  await platform?.close(); await fixture?.close();
});

it("shows public responsibilities from the workspace and retains them in restored menus", async () => {
  const card = await menu("om_profile_menu");
  const content = JSON.stringify(platform.cards.get(card.messageId)!.content);
  expect(content).toContain("项目协调");
  expect(content).toContain("拆分任务，跟进项目进度。");
  expect(content).toContain("软件开发");
  expect(content).toContain("编写代码、审查变更并验证结果。");
  expect(content).not.toContain("private-fixture-instructions");
  await router.close(); router = startRouter();
  const restored = await platform.click(card.messageId, "ou_alice", "oc_ou_alice", { action: "bot_page", menuId: card.menuId, page: 0 });
  expect(restored).toMatchObject({ toast: { type: "info" } });
  expect(JSON.stringify(restored)).toContain("编写代码、审查变更并验证结果。");
});

it("selects a bot without inference, pins existing work to the original bot, and refuses forged callbacks", async () => {
  const before = evidence.filter(item => item.method === "POST").length;
  const card = await menu("om_menu_initial");
  expect(evidence.filter(item => item.method === "POST")).toHaveLength(before);
  for (const [messageId, sender, chat, value] of [
    [card.messageId, "ou_bob", "oc_ou_alice", card.value],
    [card.messageId, "ou_alice", "oc_wrong", card.value],
    ["om_wrong", "ou_alice", "oc_ou_alice", card.value],
    [card.messageId, "ou_alice", "oc_ou_alice", { ...card.value, botId: "forged" }],
  ] as const) expect(await platform.click(messageId, sender, chat, value)).toMatchObject({ toast: { type: "error" } });
  const selected = await platform.click(card.messageId, "ou_alice", "oc_ou_alice", card.value);
  expect(selected).toMatchObject({ toast: { type: "info" } });
  expect(JSON.stringify(selected)).toContain("编写代码、审查变更并验证结果。");
  await platform.emit(raw("om_other", "Direct request to selected bot"));
  await settle(["om_legacy", "om_other"]);
  expect(botSends(main).map(item => item.body?.text)).toEqual(["Default request before switching"]);
  expect(botSends(other).map(item => item.body?.text)).toEqual(["Direct request to selected bot"]);
  expect(platform.replies.some(reply => reply.messageId === "om_other" && reply.text === "Bot selection fixture reply")).toBe(true);
}, 40_000);

it("restores the selection after restart, deduplicates across switches and resumes each bot's own conversation", async () => {
  const firstThread = botSends(main)[0]!.body!.threadId;
  const otherThread = botSends(other)[0]!.body!.threadId;
  await router.close(); router = startRouter();
  await platform.emit(raw("om_other_resume", "Selected bot after restart")); await settle(["om_other_resume"]);
  expect(botSends(other).at(-1)?.body?.threadId).toBe(otherThread);
  await choose("om_switch_back", main);
  await platform.emit(raw("om_main_resume", "Resume default conversation"));
  await platform.emit(raw("om_other", "Duplicate delivered after switching"));
  await settle(["om_main_resume"]);
  expect(botSends(main).at(-1)?.body?.threadId).toBe(firstThread);
  expect(sent().filter(item => item.body?.text === "Duplicate delivered after switching")).toHaveLength(0);
  await choose("om_switch_again", other);
  await platform.emit(raw("om_other_again", "Resume second conversation")); await settle(["om_other_again"]);
  expect(botSends(other).at(-1)?.body?.threadId).toBe(otherThread);
}, 40_000);

it("keeps group choices within the sender and topic and accepts unmentioned topic continuation", async () => {
  await choose("om_group_menu", other, "ou_alice", "om_topic");
  await platform.emit(raw("om_group_selected", "Alice selected in topic", "ou_alice", "om_topic", false));
  await platform.emit(raw("om_group_bob", "Bob default in same topic", "ou_bob", "om_topic", false));
  await platform.emit(raw("om_group_new_topic", "Alice default in another topic", "ou_alice", "om_another_topic"));
  await settle(["om_group_selected", "om_group_bob", "om_group_new_topic"]);
  expect(botSends(other).some(item => item.body?.text === "Alice selected in topic")).toBe(true);
  expect(botSends(main).some(item => item.body?.text === "Bob default in same topic")).toBe(true);
  expect(botSends(main).some(item => item.body?.text === "Alice default in another topic")).toBe(true);
}, 40_000);

it("paginates a large catalog and rejects stale, repeated, revoked and unavailable choices", async () => {
  const bots = await runtime.listBots();
  const catalog = [...bots, ...Array.from({ length: 20 }, (_, i) => ({ id: `extra_${i}`, name: `Extra <${i}>`,
    title: i === 0 ? "" : `Extra role ${i}`, description: i === 0 ? "  " : `Extra responsibility ${i} ${"职责😀".repeat(1000)}`,
  }))];
  const listing = vi.spyOn(runtime, "listBots").mockResolvedValue(catalog);
  const old = await menu("om_old_menu");
  const latest = await menu("om_latest_menu");
  const latestContent = JSON.stringify(platform.cards.get(latest.messageId)!.content);
  expect(latestContent).toContain("尚未填写职责介绍");
  expect(Buffer.byteLength(latestContent)).toBeLessThan(30_000);
  const cardCount = platform.cards.size;
  await platform.emit(raw("om_latest_menu", "/bot"));
  expect(platform.cards.size).toBe(cardCount);
  expect(await platform.click(old.messageId, "ou_alice", "oc_ou_alice", old.value)).toMatchObject({ toast: { type: "error" } });
  const paged = await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", { action: "bot_page", menuId: latest.menuId, page: 1 });
  expect(paged).toMatchObject({ toast: { type: "info" } });
  expect(JSON.stringify(paged)).toContain("Extra <");
  expect(JSON.stringify(paged)).toContain("Extra responsibility");
  expect(JSON.stringify(paged)).toContain("…");
  expect(JSON.stringify(paged)).not.toContain("职责😀".repeat(1000));
  expect(await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", { action: "bot_page", menuId: latest.menuId, page: 900 })).toMatchObject({ toast: { type: "error" } });
  listing.mockResolvedValue(bots.filter(bot => bot.id !== other));
  expect(await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", latest.value)).toMatchObject({ toast: { type: "error" } });
  listing.mockResolvedValue(bots);
  revoked = true;
  expect(await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", latest.value)).toMatchObject({ toast: { type: "error" } });
  revoked = false;
  expect(await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", latest.value)).toMatchObject({ toast: { type: "info" } });
  expect(await platform.click(latest.messageId, "ou_alice", "oc_ou_alice", latest.value)).toMatchObject({ toast: { type: "error" } });
  const expired = await menu("om_expired_menu");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
  try { expect(await platform.click(expired.messageId, "ou_alice", "oc_ou_alice", expired.value)).toMatchObject({ toast: { type: "error" } }); }
  finally { clock.mockRestore(); }
  listing.mockRestore();
});

async function sessionMenu(source: string, command = "/session", sender = "ou_alice") {
  await platform.emit(raw(source, command, sender));
  const [messageId, card] = [...platform.cards].find(([, item]) => item.sourceId === source)!;
  const content = JSON.stringify(card.content);
  const actions = [...content.matchAll(/"value":(\{"action":"(?:select_session|session_history|session_page|new_session)"[^}]*\})/g)].map(match => JSON.parse(match[1]!));
  return { messageId, content, actions };
}

it("creates separate DM threads, renames, restores, switches and protects their menus", async () => {
  await choose("om_dm_bot", main);
  const previous = botSends(main).find(item => item.body?.text === "Resume default conversation")!.body!.threadId;
  const before = sent().length;
  const help = await sessionMenu("om_dm_help", "/help");
  expect(help.content).toContain("/rename");
  const blank = await sessionMenu("om_dm_new", "/new");
  expect(blank.content).toContain("已开启新会话");
  await platform.emit(raw("om_dm_new", "/new"));
  expect(sent()).toHaveLength(before);
  const click = (messageId: string, value: unknown) => platform.click(messageId, "ou_alice", "oc_ou_alice", value);
  expect(await click(blank.messageId, blank.actions[0])).toMatchObject({ toast: { type: "info" } });
  await platform.emit(raw("om_dm_first", "First isolated discussion"));
  await settle(["om_dm_first"]);
  const first = botSends(main).at(-1)!.body!.threadId;
  expect(first).not.toBe(previous);
  await platform.emit(raw("om_dm_rename", "/rename 私聊分析"));
  expect(evidence.some(item => item.method === "PATCH" && item.url.endsWith("/tasks/" + first) && item.body?.title === "私聊分析")).toBe(true);
  await platform.emit(raw("om_dm_task", "/new Another isolated discussion"));
  await platform.emit(raw("om_dm_task", "/new Another isolated discussion"));
  await settle(["om_dm_task"]);
  const second = botSends(main).at(-1)!.body!;
  expect(second.text).toBe("Another isolated discussion");
  expect(second.skipConversationRecall).toBe(true);
  expect(second.threadId).not.toBe(first);
  expect(sent()).toHaveLength(before + 2);
  const desktop = runtime.forBot(main);
  await desktop.renameConversation(previous as string, "升级前的会话");
  await desktop.renameConversation(second.threadId as string, "桌面最新标题");
  const unrelated = await desktop.createConversation("其他用户的桌面任务");
  expect(unrelated).toBeTruthy();
  const stale = await sessionMenu("om_dm_stale");
  const list = await sessionMenu("om_dm_list");
  expect(list.content).toContain("私聊分析");
  expect(list.content).toContain("桌面最新标题");
  expect(list.content).toContain("升级前的会话");
  expect(list.content).not.toContain("Another isolated discussion");
  expect(list.content).not.toContain("其他用户的桌面任务");
  expect(list.content).not.toContain("原有会话");
  expect(list.content).toContain("当前会话");
  const select = list.actions.find(item => item.action === "select_session");
  expect(select).toBeTruthy();
  const bob = await sessionMenu("om_dm_bob", "/session", "ou_bob");
  expect(bob.content).not.toContain("私聊分析");
  expect(await platform.click(list.messageId, "ou_bob", "oc_ou_alice", select)).toMatchObject({ toast: { type: "error" } });
  expect(await click(list.messageId, { ...select, sessionId: "f".repeat(64) })).toMatchObject({ toast: { type: "error" } });
  expect(await click(stale.messageId, stale.actions[0])).toMatchObject({ toast: { type: "error" } });
  revoked = true;
  try { expect(await click(list.messageId, select)).toMatchObject({ toast: { type: "error" } }); }
  finally { revoked = false; }
  await router.close(); router = startRouter();
  await desktop.renameConversation(first as string, "切换前改名");
  const switched = await click(list.messageId, select);
  expect(switched).toMatchObject({ toast: { type: "info" } });
  expect(JSON.stringify(switched)).toContain("切换前改名");
  expect(await click(list.messageId, select)).toMatchObject({ toast: { type: "error" } });
  await router.close(); router = startRouter();
  await platform.emit(raw("om_dm_resume", "Continue first discussion"));
  await settle(["om_dm_resume"]);
  expect(botSends(main).at(-1)!.body?.threadId).toBe(first);
  expect(JSON.stringify([...platform.cards.values()].find(card => card.sourceId === "om_dm_resume")?.content)).toContain("切换前改名");
}, 60000);

it("reads only the sender's private history without changing the active session or running a task", async () => {
  const bob = "ou_bob";
  const menu = (source: string, command: string) => sessionMenu(source, command, bob);
  expect((await menu("om_hist_empty", "/history")).content).toContain("暂无可查看");
  await platform.emit(raw("om_hist_first", "/new Old private question", bob));
  await settle(["om_hist_first"]);
  const first = botSends(main).at(-1)!.body!.threadId;
  await platform.emit(raw("om_hist_second", "/new Current private question", bob));
  await settle(["om_hist_second"]);
  const second = botSends(main).at(-1)!.body!.threadId;
  const before = sent().length;
  const overview = await menu("om_hist_overview", "/history");
  expect(overview.content).toContain("Bot selection fixture reply");
  expect(overview.content.indexOf("Bot selection fixture reply")).toBeLessThan(overview.content.lastIndexOf("Current private question"));
  const recent = await menu("om_hist_recent", "/history 1");
  expect(recent.content).toContain("Bot selection fixture reply");
  expect(recent.content).toContain("第 1 / 2 页");
  expect(recent.content).toContain("下一页");
  expect(recent.content).not.toContain("上一页");
  const older = JSON.stringify(await platform.click(recent.messageId, bob, "oc_ou_bob", recent.actions.find(item => item.page === 1)));
  expect(older).toContain("Current private question");
  expect(older).toContain("第 2 / 2 页");
  expect(older).toContain("上一页");
  expect(older).not.toContain("下一页");
  expect(older).not.toContain("Bot selection fixture reply");
  const previous = JSON.parse(older.match(/"value":(\{"action":"session_history"[^}]*\})/)![1]);
  const latest = JSON.stringify(await platform.click(recent.messageId, bob, "oc_ou_bob", previous));
  expect(latest).toContain("第 1 / 2 页");
  expect(latest).toContain("Bot selection fixture reply");
  const list = await menu("om_hist_list", "/session");
  const view = list.actions.filter(item => item.action === "session_history")[1];
  const click = (value: unknown) => platform.click(list.messageId, bob, "oc_ou_bob", value);
  expect(await platform.click(list.messageId, "ou_alice", "oc_ou_bob", view)).toMatchObject({ toast: { type: "error" } });
  expect(await click({ ...view, sessionId: "f".repeat(64) })).toMatchObject({ toast: { type: "error" } });
  const result = JSON.stringify(await click(view));
  expect(result).toContain("Old private question");
  expect(result).toContain("Bot selection fixture reply");
  expect(result).toContain("继续此会话");
  expect(result).not.toContain("Current private question");
  expect(sent()).toHaveLength(before);
  await platform.emit(raw("om_hist_same", "Still current", bob));
  await settle(["om_hist_same"]);
  expect(botSends(main).at(-1)!.body!.threadId).toBe(second);
  expect(await click(JSON.parse(result.match(/"value":(\{"action":"select_session"[^}]*\})/)![1]))).toMatchObject({ toast: { type: "info" } });
  await platform.emit(raw("om_hist_resume", "Resume old", bob));
  await settle(["om_hist_resume"]);
  expect(botSends(main).at(-1)!.body!.threadId).toBe(first);
}, 60000);

it("replaces a missing private thread before sending and retains the new mapping after restart", async () => {
  await router.close();
  const state = new ChatState(statePath, "bot-router-fixture");
  const route = state.jobs.find(job => job.message.id === "om_hist_resume")!.route;
  state.routes[route] = "missing-workspace-thread";
  state.save();
  router = startRouter();
  const before = sent().length;
  await platform.emit(raw("om_missing", "Fresh discussion", "ou_bob"));
  await settle(["om_missing"]);
  expect(sent()).toHaveLength(before + 1);
  const replacement = botSends(main).at(-1)!.body!.threadId;
  expect(replacement).not.toBe("missing-workspace-thread");
  const card = [...platform.cards.values()].find(item => item.sourceId === "om_missing");
  expect(JSON.stringify(card?.content)).toContain("原会话已不可用，已开启新会话");
  await router.close();
  router = startRouter();
  await platform.emit(raw("om_followup", "Continue fresh discussion", "ou_bob"));
  await settle(["om_followup"]);
  expect(botSends(main).at(-1)!.body!.threadId).toBe(replacement);
}, 60000);

it("paginates sessions and keeps queued jobs and stop controls on their original route", async () => {
  for (let i = 0; i < 6; i++) await sessionMenu("om_blank_" + i, "/new");
  const list = await sessionMenu("om_dm_pages");
  expect(list.actions.filter(item => item.action === "select_session")).toHaveLength(4);
  const click = (value: unknown) => platform.click(list.messageId, "ou_alice", "oc_ou_alice", value);
  const page = await click(list.actions.find(item => item.action === "session_page"));
  expect(page).toMatchObject({ toast: { type: "info" } });
  expect(JSON.stringify(page)).toContain("上一页");
  await platform.emit(raw("om_queued_old", "Original queued task"));
  expect(await click(list.actions.find(item => item.action === "new_session"))).toMatchObject({ toast: { type: "info" } });
  await platform.emit(raw("om_queued_new", "New queued task"));
  await platform.emit(raw("om_stop_new", "/stop"));
  const state = new ChatState(statePath, "bot-router-fixture");
  const job = (id: string) => state.jobs.find(item => item.message.id === id)!;
  expect(job("om_queued_old").route).not.toBe(job("om_queued_new").route);
  expect(job("om_stop_new").stopTarget).toBe(job("om_queued_new").id);
}, 30000);
