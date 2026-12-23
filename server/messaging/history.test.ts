import { expect, it } from "vitest";
import type { Message } from "../store.ts";
import { historyPage } from "./history.ts";

function round(at: number): Message[] {
  const id = "q" + at;
  return [
    { role: "user", kind: "text", id, at, text: id, sendId: "a".repeat(64), parentId: null },
    { role: "bot", kind: "text", id: "a" + at, at, text: "a" + at, requestMessageId: id, turnTerminal: true, turnSucceeded: true, parentId: id },
  ];
}

it("pages the last three rounds or an explicit number of messages from a fixed point", () => {
  const path = [1, 2, 3, 4, 5, 6].flatMap(round);
  const last = historyPage(path, { page: 0, count: 0 });
  expect(last.messages.map(item => item.text)).toEqual(["a6", "q6", "a5", "q5", "a4", "q4"]);
  expect(last.pages).toBe(2);
  const earlier = historyPage([...path, ...round(7)], { page: 1, count: 0, anchor: last.anchor });
  expect(earlier.messages.map(item => item.text)).toEqual(["a3", "q3", "a2", "q2", "a1", "q1"]);
  expect(earlier.pages).toBe(2);
  const pages = [0, 1, 2].map(page => historyPage(path, { page, count: 5 }));
  expect(pages[0].pages).toBe(3);
  expect(pages.flatMap(result => result.messages.map(item => item.text))).toEqual(path.map(line => line.text).reverse());
  expect(historyPage(path, { page: 0, count: 10 }).messages).toHaveLength(10);
  expect(historyPage(path, { page: 0, count: 1, anchor: "missing" }).messages).toEqual([]);
});

it("excludes internal, foreign, failed and desktop messages and strips attachment paths", () => {
  const [question, reply] = round(1);
  const [desktop, privateReply] = round(2);
  const result = historyPage([
    { ...question, text: 'look\n\n<attached-file path="/private/path" name="log" />' },
    { ...reply, turnTerminal: false }, { ...reply, turnSucceeded: false },
    { ...reply, requestMessageId: desktop.id }, { ...reply, kind: "activity" },
    { ...desktop, sendId: undefined }, privateReply,
  ], { page: 0, count: 10 });
  expect(result.messages).toEqual([{ role: "user", at: 1, text: "look\n\n[附件]" }]);
});
