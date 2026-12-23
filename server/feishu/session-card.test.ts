import { expect, it } from "vitest";
import { sessionHistoryCard } from "./session-card.ts";

it("bounds history cards and expands Unicode text without activating mentions", () => {
  const session = { route: "b".repeat(64), title: "示例", updatedAt: 1 };
  const history = { anchor: "c".repeat(64), pages: 3, messages: Array.from({ length: 10 }, () => ({
    role: "user" as const, at: 1, text: "<at id=all>" + "😀".repeat(1589) + "末段",
  })) };
  const render = (index?: number, part?: number) => JSON.stringify(sessionHistoryCard("a".repeat(64), [session], session, history, { page: 1, count: 10, index, part }));
  const preview = render();
  expect(Buffer.byteLength(JSON.stringify({ content: preview }))).toBeLessThan(29000);
  expect(preview).toContain("上一页");
  expect(preview).toContain("第 2 / 3 页");
  expect(preview).toContain("下一页");
  expect(preview).toContain("展开全文");
  expect(preview).not.toContain("<at");
  expect(render(0)).toContain("下一段");
  expect(render(0, 1)).toContain("末段");
  expect(render(0, 1)).toContain("返回历史");
});

it("groups questions, shortens legacy titles and shows dates once per day", () => {
  const session = { route: "b".repeat(64), title: "feishu DM: 分析数据" + "详情".repeat(20), updatedAt: 1 };
  const at = new Date(2026, 11, 5, 19, 9, 41).getTime();
  const conclusion = "**核心结论** " + "简明结论".repeat(10);
  const card = sessionHistoryCard("a".repeat(64), [session], session, { pages: 1, messages: [
    { role: "user", at, text: "结论是什么" },
    { role: "bot", at: at + 60000, text: conclusion + "\n\n" + "详细分析".repeat(50) },
    { role: "user", at: at + 86400000, text: "如何验证" },
  ] }, { page: 0, count: 0 });
  expect(card.header.title.content).toBe("会话历史 · 分析数据" + "详情".repeat(8) + "…");
  const body = JSON.stringify(card.body);
  expect(body.match(/grey-50/g)).toHaveLength(2);
  expect(body.match(/2026\/12\/05/g)).toHaveLength(1);
  expect(body).toContain("2026/12/06");
  expect(body).not.toContain("19:09:41");
  expect(body).toContain(conclusion);
  expect(body).not.toContain("详细分析");
  expect(body).not.toContain("下一页");
  expect(body).not.toContain("第 1 / 1 页");
  expect(body).toContain("展开全文");
});

it("moves backward and forward in time from a middle history page", () => {
  const session = { route: "b".repeat(64), title: "示例", updatedAt: 1 };
  const history = { pages: 5, messages: [{ role: "user" as const, at: 1, text: "问题" }] };
  const card = sessionHistoryCard("a".repeat(64), [session], session, history, { page: 1, count: 1 });
  expect(card.body.elements.at(-2)).toMatchObject({ columns: [
    { elements: [{ text: { content: "上一页" }, behaviors: [{ value: { page: 0 } }] }] },
    { elements: [{ text: { content: "第 2 / 5 页" } }] },
    { elements: [{ text: { content: "下一页" }, behaviors: [{ value: { page: 2 } }] }] },
  ] });
});
