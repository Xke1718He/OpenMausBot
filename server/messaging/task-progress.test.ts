import { expect, it } from "vitest";
import type { WireMessage } from "../../shared/wire.ts";
import { continuedProgress, requestProgress } from "./task-progress.ts";

const request: WireMessage = { id: "source", at: 1, role: "user", kind: "text", text: "Build" };
const activity = (id: string, tool: NonNullable<WireMessage["tool"]>): WireMessage => ({
  id, at: 2, role: "bot", kind: "activity", requestMessageId: request.id, tool,
});

it("keeps tool outcomes in request order and never copies arguments, output, queries or unrelated activities", () => {
  const read = activity("read", { name: "Read", step: { activity: "read", target: "README.md" }, ok: true });
  const command = activity("cmd", { name: "Bash", step: { activity: "command", target: "pnpm build", detail: "TOKEN=private pnpm build" },
    input: "private-input", output: "private-result", ok: false });
  const progress = requestProgress([request, read, command,
    { ...read, requestMessageId: "another", id: "foreign" },
    activity("notice", { name: "notice: private" }), activity("setup", { name: "setup", setup: true }),
    activity("error", { name: "error: fixture turn failed", ok: false }), activity("stop", { name: "stopped: Stopped" }),
    activity("search", { name: "Search", step: { activity: "web", target: "private query" } }),
    activity("curl", { name: "Bash", step: { activity: "command", target: "curl private" } }),
    activity("key", { name: "sk-test-abcdefghijklmnopqrst" }),
  ]);
  expect(progress).toEqual({ total: 5, steps: [
    { label: "读取文件 · README.md", status: "success" },
    { label: "执行命令 · pnpm build", status: "failed" },
    { label: "搜索网页", status: "running" },
    { label: "执行命令 · curl", status: "running" },
    { label: "调用工具", status: "running" },
  ] });
});

it("limits the visible tail across requests without merging repeated calls or losing the total", () => {
  const calls = Array.from({ length: 16 }, (_, i) => activity(String(i), { name: "Read", ok: true }));
  const first = requestProgress([request, ...calls]);
  expect(first.total).toBe(16);
  expect(first.steps).toHaveLength(12);
  const both = continuedProgress(first, requestProgress([request, activity("edit", { name: "Edit" })]));
  expect(both.total).toBe(17);
  expect(both.steps).toHaveLength(12);
  expect(both.steps.at(-1)).toEqual({ label: "调用工具 · Edit", status: "running" });
});
