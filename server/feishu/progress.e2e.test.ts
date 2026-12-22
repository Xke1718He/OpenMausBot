import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";
import { ChatBridge } from "../messaging/bridge.ts";
import { OpenMausBotChatRuntime } from "../messaging/openmausbot.ts";
import { ChatState, delivered } from "../messaging/state.ts";
import { FakeFeishu } from "../testing/fake-feishu.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { feishuConfigSchema } from "./config.ts";

let fixture: VerificationServer;
let platform: FakeFeishu;
let root = "", token = "";
const key = "isolated-feishu-progress";
const evidence: unknown[] = [];
const bridges: ChatBridge[] = [];
const api = async (method: string, path: string, body?: unknown, bearer = token) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url, authorization: `Bearer ${bearer}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = { status: response.status, body: await response.json() as any };
  evidence.push({ method, path, result });
  return result;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "omb-feishu-progress-"));
  writeFileSync(join(root, "calls.json"), "[]");
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: key, FAKE_CLAUDE_TOOL_CALLS_FILE: join(root, "calls.json"), FAKE_CLAUDE_REPLIES: '["Progress fixture answer"]' });
  const wrapper = join(fixture.info.dataDir, "progress-fake-claude.mjs");
  writeFileSync(wrapper, [
    "#!/usr/bin/env node",
    'import { basename, join } from "node:path";',
    'process.env.FAKE_CLAUDE_MODE = "slow";',
    `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(root)}, basename(process.cwd()) + ".gate");`,
    `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href)});`,
  ].join("\n"), { mode: 0o700 });
  const tokenFile = join(fixture.info.dataDir, "progress-token");
  await runControlOmb(["connect", fixture.info.url, "--out", tokenFile]);
  token = readFileSync(tokenFile, "utf8").trim();
  expect((await api("PATCH", "/api/instances/claude", { cli: wrapper })).status).toBe(200);
  platform = new FakeFeishu();
  await platform.listen();
}, 30_000);

afterAll(async () => {
  for (const bridge of bridges) await bridge.close();
  if (fixture) {
    const evidencePath = `${fixture.info.logPath}.feishu-progress.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence, replies: platform?.replies,
      limitation: "Temporary workspace, fake model and loopback Feishu API only; no live user data or Feishu messages." }, null, 2));
    console.info(JSON.stringify({ logPath: fixture.info.logPath, evidencePath }));
  }
  await platform?.close();
  await fixture?.close();
  if (root) await removeTempDir(root);
});

async function start(calls: unknown[] = [], chiefOfStaff = false) {
  writeFileSync(join(root, "calls.json"), JSON.stringify(calls));
  const made = await runControlOmb(["new-bot", "--name", "Progress fixture", "--url", fixture.info.url]) as { bot: { id: string } };
  const botId = made.bot.id;
  if (chiefOfStaff) expect((await api("PATCH", `/api/bots/${botId}`, { chiefOfStaff: true, acknowledgePeerScope: true })).status).toBe(200);
  const faults: Array<number | "json"> = [];
  const runtime = new OpenMausBotChatRuntime({ url: fixture.info.url, botId, token, fetch: async (input, init) => {
    if (init?.method === "GET" && String(input).includes("/requests/") && faults.length) {
      const fault = faults.shift()!;
      return fault === "json" ? new Response("proxy unavailable") : new Response("{}", { status: fault });
    }
    return fetch(input, init);
  } });
  const config = feishuConfigSchema.parse({ appId: "cli_0123456789abcdef", botId, url: fixture.info.url, allowedUsers: ["ou_alice"] });
  const transport = platform.transport(config);
  const state = new ChatState(join(fixture.info.dataDir, `progress-${botId}.json`), botId);
  let bridge = new ChatBridge({ runtime, delivery: transport, state });
  bridges.push(bridge);
  const messageId = `om_progress_${bridges.length}`;
  bridge.accept({ platform: "feishu", account: config.appId, id: messageId, chatId: "oc_direct", senderId: "ou_alice", kind: "direct", text: "Analyse the synthetic fixture" });
  await bridge.tick();
  const job = state.jobs[0]!;
  const route = `/api/bots/${botId}/requests/${job.id}?threadId=${job.threadId}`;
  const snapshot = () => api("GET", `${route}&view=compact`);
  await expect.poll(async () => (await snapshot()).body.activeTurnId, { timeout: 10_000 }).toBeTruthy();
  return { botId, runtime, faults, state, job, route, snapshot, messageId,
    tick: () => { job.retryAt = 0; return bridge.tick(); },
    finish: (outcome = "finish") => writeFileSync(join(root, `${job.threadId}.gate`), outcome),
    restart: async () => {
      await bridge.close();
      const restored = new ChatState(join(fixture.info.dataDir, `progress-${botId}.json`), botId);
      restored.jobs[0]!.retryAt = 0;
      bridge = new ChatBridge({ runtime, delivery: transport, state: restored });
      bridges.push(bridge);
      return restored;
    },
  };
}

it("delivers a run with over 500 large tool records after lookup errors and a connector restart", async () => {
  const fx = await start(Array.from({ length: 550 }, (_, index) => ({ name: "Bash", input: { command: `python3 analysis.py ${"private-input".repeat(200)}` }, output: "private-output".repeat(500), ok: index !== 100 })));
  await expect.poll(async () => (await api("GET", fx.route)).status, { timeout: 20_000 }).toBe(413);
  const compact = await fx.snapshot();
  expect(compact).toMatchObject({ status: 200, body: { phase: "working" } });
  expect(Buffer.byteLength(JSON.stringify(compact.body))).toBeLessThan(6_000);
  expect(JSON.stringify(compact.body)).not.toMatch(/private-input|private-output/);
  await expect.poll(async () => (await fx.snapshot()).body.progress?.total, { timeout: 10_000 }).toBe(550);
  await fx.tick();
  const cardId = fx.job.cardMessageId!;
  const card = () => platform.cards.get(cardId)?.content;
  expect(card()).toMatchObject({ body: { elements: expect.arrayContaining([
    expect.objectContaining({ tag: "collapsible_panel", expanded: true }),
  ]) } });
  expect(JSON.stringify(card())).toContain("已省略前 538 个步骤");
  expect(JSON.stringify(card())).toContain("analysis.py");
  expect(JSON.stringify(card())).not.toMatch(/private-input|private-output/);
  expect((await fx.runtime.status(fx.job.threadId!, fx.job.id)).phase).toBe("working");
  fx.faults.push(413, 503, "json");
  for (let index = 0; index < 3; index++) {
    await fx.tick();
    expect(fx.job.phase).toBe("working");
    expect(fx.job.retries).toBe(index + 1);
  }
  fx.faults.push(403);
  await fx.tick();
  expect(fx.job).toMatchObject({ phase: "waiting", activity: expect.stringContaining("同步异常") });
  await fx.tick();
  expect(fx.job.phase).toBe("working");
  const restored = await fx.restart();
  fx.finish();
  await expect.poll(async () => { await fx.tick(); return restored.jobs.every(delivered); }, { timeout: 15_000, interval: 100 }).toBe(true);
  await fx.tick();
  expect(restored.jobs[0]).toMatchObject({ phase: "completed", deliveredParts: 1 });
  expect(restored.jobs[0]?.cardMessageId).toBe(cardId);
  expect(card()).toMatchObject({ body: { elements: [expect.objectContaining({
    tag: "collapsible_panel", expanded: false, header: expect.objectContaining({ title: expect.objectContaining({ content: expect.stringMatching(/任务已完成.*550 个步骤/) }) }),
  })] } });
  expect(JSON.stringify(card())).not.toMatch(/private-input|private-output|执行中/);
  expect(platform.replies.filter(reply => reply.messageId === fx.messageId && reply.text.startsWith("reply to:"))).toHaveLength(1);
}, 40_000);

it("keeps an attached report in its original request and sends the final answer", async () => {
  const fx = await start();
  const snapshot = (await fx.snapshot()).body;
  const file = join(fixture.info.dataDir, "task-workspaces", fx.botId, fx.job.threadId!, "report.md");
  writeFileSync(file, "Synthetic report");
  const response = await fetch(fixture.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": key },
    body: JSON.stringify({ botId: fx.botId, threadId: fx.job.threadId, kind: "agents", deliversSavedFiles: true }),
  });
  expect(response.status).toBe(201);
  const capability = await response.json() as { token: string };
  expect((await api("POST", "/api/internal/attach-file", { path: file }, capability.token)).status).toBe(200);
  const full = (await api("GET", fx.route)).body;
  expect(full.phase).toBe("working");
  expect(full.messages.find((message: any) => message.attachments)).toMatchObject({ requestMessageId: snapshot.messageId, turnId: snapshot.activeTurnId });
  fx.finish();
  await expect.poll(async () => { await fx.tick(); return fx.job.phase; }, { timeout: 15_000, interval: 100 }).toBe("completed");
  expect(platform.replies.filter(reply => reply.messageId === fx.messageId && reply.text.startsWith("reply to:"))).toHaveLength(1);
}, 25_000);

it("reports a proven execution failure and preserves exact Stop", async () => {
  const failed = await start([], true);
  failed.finish("fail");
  await expect.poll(async () => { await failed.tick(); return failed.job.phase; }, { timeout: 15_000, interval: 100 }).toBe("failed");
  expect((await failed.snapshot()).body).toMatchObject({ phase: "failed", progress: { total: 0, steps: [] } });
  expect(platform.cards.get(failed.job.cardMessageId!)?.content).toMatchObject({ body: { elements: expect.arrayContaining([
    expect.objectContaining({ tag: "collapsible_panel", expanded: true }),
  ]) } });
  const stopped = await start();
  await stopped.runtime.stop(stopped.job.threadId!, stopped.job.id);
  await expect.poll(async () => { await stopped.tick(); return stopped.job.phase; }, { timeout: 15_000, interval: 100 }).toBe("stopped");
}, 35_000);
