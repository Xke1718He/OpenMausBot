import { expect, it } from "vitest";
import { feishuAccessCard } from "./access-card.ts";
import type { FeishuAccessRequest } from "../../shared/feishu.ts";

const request: FeishuAccessRequest = { id: "test-request", state: "pending", at: Date.now(), userId: "ou_guest" };
const people = [{ id: request.userId, name: "林晓", department: "平台组", remark: "内部备注" }];

it("groups admin actions on one row and keeps the applicant ID in a collapsed panel", () => {
  const card = feishuAccessCard(request, true, "智能助手", people);
  expect(card.header.title.content).toBe("访问申请 · 待审批");
  expect(card.body.elements[0]).toMatchObject({ columns: [{}, { elements: [{ text: { content: "林晓 · 平台组" } }] }] });
  expect(card.body.elements.find(e => e.tag === "collapsible_panel")).toMatchObject({
    expanded: false, elements: [{ text: { content: request.userId } }],
  });
  expect(JSON.stringify(card)).toContain("内部备注");
  expect(card.body.elements.at(-1)).toMatchObject({
    tag: "column_set", flex_mode: "none",
    columns: ["approved", "rejected"].map(decision => ({ elements: [{
      tag: "button", behaviors: [{ type: "callback", value: { action: "access", requestId: request.id, decision } }],
    }] })),
  });
});
it("shows the identifier for verification when the name is unavailable", () => {
  const card = feishuAccessCard(request, true, undefined, []);
  expect(card.body.elements.find(e => e.tag === "collapsible_panel")?.expanded).toBe(true);
});
it("keeps admin notes and identifiers off applicant cards", () => {
  const card = feishuAccessCard(request, false, "智能助手", people);
  expect(JSON.stringify(card)).not.toMatch(/内部备注|ou_guest|允许访问|拒绝/);
  expect(card.body.elements.at(-1)).toMatchObject({ behaviors: [{ value: { decision: "cancelled" } }] });
});
it.each(["approved", "rejected", "cancelled", "expired", "revoked"] as const)("removes all actions for %s", state => {
  for (const admin of [true, false]) {
    const card = feishuAccessCard({ ...request, state, decidedAt: Date.now(), decidedBy: "ou_admin" }, admin, "智能助手", people);
    expect(JSON.stringify(card)).not.toMatch(/callback|待审批|ou_admin/);
    if (!admin) expect(JSON.stringify(card)).not.toContain("内部备注");
  }
});

it("limits the rejection history to the applicant and admin-only view", () => {
  const prior = { ...request, at: request.at - 70000, state: "rejected" as const, decidedBy: "ou_admin", decidedAt: request.at - 60000 };
  const history = [prior, { ...prior, userId: "ou_other" }, { ...prior, decidedBy: undefined }];
  const admin = feishuAccessCard(request, true, "智能助手", people, { history });
  expect(JSON.stringify(admin)).toContain("此前被拒绝 1 次");
  expect(JSON.stringify(feishuAccessCard(request, false, "智能助手", people, { history }))).not.toContain("拒绝记录");
  const retry = feishuAccessCard(prior, false, "智能助手", people, { canReapply: true });
  expect(retry.body.elements.at(-1)).toMatchObject({ behaviors: [{ value: { decision: "reapply", requestId: prior.id } }] });
  expect(JSON.stringify(feishuAccessCard(prior, true, "智能助手", people, { canReapply: true }))).not.toContain("reapply");
});
