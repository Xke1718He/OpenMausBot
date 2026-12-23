import { expect, it, vi } from "vitest";
import { FeishuAccessManager } from "./access-manager.ts";
import type { FeishuConnectionRecord } from "./connection-store.ts";
const event = (id = "ou_guest") => ({ sender: { sender_type: "user", sender_id: { open_id: id } }, message: { chat_type: "p2p" } });
function fixture() {
  const record: FeishuConnectionRecord = { id: "legacy", appSecret: "synthetic", token: "synthetic", sessionId: "session", configuration: { appId: "cli_0123456789abcdef", botId: "bot", domain: "feishu", allowedUsers: [], allowedChats: [], administrators: ["ou_admin", "ou_second"], accessPolicy: "approval" } };
  let serial = 0;
  const accessApi = vi.fn(async (method: string, path: string) => {
    if (path.startsWith("/contact")) throw new Error("Contacts not granted");
    return method === "POST" ? { code: 0, data: { message_id: `om_notice_${serial++}` } } : { code: 0 };
  });
  const manager = new FeishuAccessManager(record, { accessApi }, (data, users) => { record.accessData = data; record.configuration.allowedUsers = users; });
  return { record, accessApi, manager };
}
it("works without contacts scope and denies forwarded, expired and repeated callbacks", async () => {
  const fx = fixture(); fx.manager.accept(event()); await fx.manager.tick();
  expect(fx.record.accessData?.requests[0]?.notices).toHaveLength(3);
  const request = fx.record.accessData!.requests[0]!;
  const control = (actor: string, message = request.notices.find(n => n.userId === actor)?.messageId) => ({ operator: { open_id: actor }, context: { open_message_id: message }, action: { value: { action: "access", requestId: request.id, decision: "approved" } } });
  expect(await fx.manager.control(control("ou_admin", request.notices[0]!.messageId))).toMatchObject({ toast: { type: "error" } });
  fx.record.configuration.administrators = ["ou_second"];
  expect(await fx.manager.control(control("ou_admin"))).toMatchObject({ toast: { type: "error" } });
  expect(await fx.manager.control(control("ou_second"))).toMatchObject({ toast: { type: "info" } });
  expect(await fx.manager.control(control("ou_second"))).toMatchObject({ toast: { type: "error" } });
  expect(fx.record.configuration.allowedUsers).toEqual(["ou_guest"]);
});
it("lets only the applicant cancel using their own original card", async () => {
  const fx = fixture(); fx.manager.accept(event()); await fx.manager.tick();
  const request = fx.record.accessData!.requests[0]!;
  const input = { operator: { open_id: "ou_guest" }, context: { open_message_id: request.notices[0]!.messageId }, action: { value: { action: "access", requestId: request.id, decision: "cancelled" } } };
  expect(await fx.manager.control(input)).toMatchObject({ toast: { type: "info" } });
  expect(fx.manager.list().requests[0]?.state).toBe("cancelled");
  expect(fx.record.configuration.allowedUsers).toEqual([]);
});
it("expires old applications and retains notification retries without undoing a saved decision", async () => {
  const fx = fixture(); fx.manager.accept(event());
  fx.record.accessData!.requests[0]!.at -= 86400_001;
  expect(() => fx.manager.decide(fx.manager.list().requests[0]!.id, "approved", "admin")).toThrow();
  await fx.manager.tick(); expect(fx.manager.list().requests[0]?.state).toBe("expired");
  fx.manager.accept(event("ou_next"));
  const request = fx.manager.list().requests.find(r => r.userId === "ou_next")!;
  fx.manager.decide(request.id, "approved", "admin");
  fx.accessApi.mockRejectedValue(new Error("Offline"));
  await fx.manager.tick();
  expect(fx.record.configuration.allowedUsers).toContain("ou_next");
  expect(fx.record.accessData?.requests.find(r => r.id === request.id)?.announced).not.toBe(true);
});
it("does not create applications for authorized people, groups or disabled approval policy", () => {
  const fx = fixture(); expect(fx.manager.accept(event("ou_admin"))).toBe(false);
  expect(fx.manager.accept({ ...event(), message: { chat_type: "group" } })).toBe(false);
  fx.record.configuration.accessPolicy = "allowlist"; expect(fx.manager.accept(event())).toBe(true);
  expect(fx.manager.list().requests).toEqual([]);
});
it("keeps applications isolated between connections and preserves administrator access on revoke", () => {
  const a = fixture(), b = fixture(); a.manager.accept(event());
  expect(() => b.manager.decide(a.manager.list().requests[0]!.id, "approved", "admin")).toThrow();
  expect(() => a.manager.revoke("ou_admin")).toThrow();
});

it("shares the rejection cooldown between messages and the original applicant card", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
  try {
    const fx = fixture();
    fx.manager.accept(event());
    await fx.manager.tick();
    const request = fx.record.accessData!.requests[0]!;
    const messageId = request.notices[0]!.messageId;
    const retry = (sender = "ou_guest", message = messageId) => fx.manager.control({
      operator: { open_id: sender }, context: { open_message_id: message },
      action: { value: { action: "access", requestId: request.id, decision: "reapply" } },
    });
    expect(await retry()).toMatchObject({ toast: { type: "error" } });
    fx.manager.decide(request.id, "rejected", "ou_admin");
    await fx.manager.tick();
    expect(JSON.stringify(fx.accessApi.mock.calls)).toContain("重新申请");
    clock.mockReturnValue(1700000059001);
    expect(await retry()).toMatchObject({ toast: { content: "请在 1 秒后重新申请。" } });
    fx.manager.accept(event());
    fx.manager.accept(event());
    await fx.manager.tick();
    expect(fx.accessApi.mock.calls.filter(call => JSON.stringify(call).includes("请在 1 秒后重新申请"))).toHaveLength(1);
    expect(fx.manager.list().requests).toHaveLength(1);
    clock.mockReturnValue(1700000060000);
    expect(await retry("ou_admin", request.notices[1]!.messageId)).toMatchObject({ toast: { type: "error" } });
    expect(await retry("ou_guest", "om_forwarded")).toMatchObject({ toast: { type: "error" } });
    fx.record.configuration.accessPolicy = "deny";
    expect(await retry()).toMatchObject({ toast: { type: "error" } });
    fx.record.configuration.accessPolicy = "approval";
    fx.record.configuration.allowedUsers = ["ou_guest"];
    expect(await retry()).toMatchObject({ toast: { type: "error" } });
    fx.record.configuration.allowedUsers = [];
    expect(await retry()).toMatchObject({ toast: { content: "已重新申请，请等待管理员审批。" } });
    expect(await retry()).toMatchObject({ toast: { content: "已有申请在等待审批。" } });
    fx.manager.accept(event());
    fx.accessApi.mockClear();
    await fx.manager.tick();
    expect(fx.manager.list().requests.map(r => r.state)).toEqual(["rejected", "pending"]);
    expect(fx.record.configuration.allowedUsers).toEqual([]);
    expect(JSON.stringify(fx.accessApi.mock.calls)).toContain("此前被拒绝 1 次");
    expect(fx.record.accessData!.requests[0]!.notices[0]!.state).toBe("rejected");
    fx.manager.decide(fx.manager.list().requests[1]!.id, "rejected", "ou_admin");
    clock.mockReturnValue(1700000120000);
    expect(await retry()).toMatchObject({ toast: { type: "error" } });
    fx.manager.accept(event());
    expect(fx.manager.list().requests.map(r => r.state)).toEqual(["rejected", "rejected", "pending"]);
  } finally { clock.mockRestore(); }
});

it("does not offer reapplication after automatic denial", async () => {
  const fx = fixture();
  fx.record.configuration.accessPolicy = "deny";
  fx.manager.accept(event());
  await fx.manager.tick();
  expect(JSON.stringify(fx.accessApi.mock.calls)).not.toContain("重新申请");
});

const day = 86400_000;
const start = Date.UTC(2026, 11, 23);

it("selects a duration on the admin's own card and expires from the decision instant even when notices fail", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const fx = fixture();
    fx.manager.accept(event());
    await fx.manager.tick();
    const request = fx.record.accessData!.requests[0]!;
    const choose = (actor: string) => fx.manager.control({
      operator: { open_id: actor }, context: { open_message_id: request.notices.find(n => n.userId === actor)!.messageId },
      action: { value: { action: "access", requestId: request.id, decision: "duration", duration: "1h" } },
    });
    expect(await choose("ou_guest")).toMatchObject({ toast: { type: "error" } });
    const result = await choose("ou_admin");
    expect(fx.manager.list().allowedUsers).toEqual([]);
    const approve = JSON.parse(JSON.stringify(result)).card.data.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    expect(approve).toMatchObject({ decision: "approved", duration: "1h" });
    clock.mockReturnValue(start + 5000);
    await fx.manager.control({ operator: { open_id: "ou_admin" }, context: { open_message_id: request.notices.find(n => n.userId === "ou_admin")!.messageId }, action: { value: approve } });
    const deadline = start + 5000 + 3600000;
    expect(fx.manager.list().requests[0]?.expiresAt).toBe(deadline);
    fx.accessApi.mockRejectedValue(new Error("Offline"));
    clock.mockReturnValue(deadline - 1);
    await fx.manager.tick();
    expect(fx.manager.accept(event())).toBe(false);
    clock.mockReturnValue(deadline);
    expect(fx.manager.list().allowedUsers).toEqual([]);
    await fx.manager.tick();
    expect(fx.record.configuration.allowedUsers).toEqual([]);
    expect(fx.manager.list().requests[0]?.state).toBe("lapsed");
    expect(fx.manager.accept(event())).toBe(true);
    expect(fx.manager.list().requests.at(-1)?.state).toBe("pending");
  } finally { clock.mockRestore(); }
});

it("sends one reminder, lets the applicant request renewal and extends from the old deadline", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const fx = fixture();
    fx.manager.accept(event());
    const id = fx.manager.list().requests[0]!.id;
    fx.manager.decide(id, "approved", "ou_admin");
    await fx.manager.tick();
    expect(fx.manager.list().requests[0]?.expiresAt).toBe(start + 7 * day);
    clock.mockReturnValue(start + 6 * day);
    await fx.manager.tick();
    await fx.manager.tick();
    expect(fx.accessApi.mock.calls.filter(call => JSON.stringify(call).includes("访问权限将于"))).toHaveLength(1);
    const message = fx.record.accessData!.requests[0]!.notices[0]!.messageId;
    const renew = () => fx.manager.control({ operator: { open_id: "ou_guest" }, context: { open_message_id: message }, action: { value: { action: "access", requestId: id, decision: "renew" } } });
    expect(await renew()).toMatchObject({ toast: { type: "info" } });
    expect(await renew()).toMatchObject({ toast: { type: "error" } });
    expect(fx.manager.list().requests).toHaveLength(2);
    const next = fx.manager.list().requests[1]!;
    expect(next.renewal).toBe(true);
    fx.manager.decide(next.id, "approved", "ou_admin", "30d");
    expect(fx.manager.list().requests[1]?.expiresAt).toBe(start + 37 * day);
    clock.mockReturnValue(start + 32 * day);
    fx.manager.accept(event("ou_other"));
    await fx.manager.tick();
    expect(fx.manager.accept(event())).toBe(false);
    clock.mockReturnValue(start + 37 * day);
    await fx.manager.tick();
    expect(fx.manager.list().allowedUsers).toEqual([]);
    expect(JSON.stringify(fx.accessApi.mock.calls)).toContain("重新申请");
  } finally { clock.mockRestore(); }
});

it("keeps legacy users and admins permanent, supports custom dates and reauthorizes expired members", async () => {
  const fx = fixture();
  fx.record.configuration.allowedUsers = ["ou_existing", "ou_manual"];
  fx.record.configuration.defaultDuration = "1d";
  fx.manager.accept(event());
  fx.manager.decide(fx.manager.list().requests[0]!.id, "approved", "ou_admin");
  expect(fx.manager.list().requests[0]!.expiresAt).toBe(fx.manager.list().requests[0]!.decidedAt! + day);
  expect(() => fx.manager.grant("ou_admin", "1h", "workspace")).toThrow();
  expect(() => fx.manager.grant("ou_manual", Date.now() - 1, "workspace")).toThrow();
  const deadline = Date.now() + 5000;
  fx.manager.grant("ou_manual", deadline, "workspace");
  expect(fx.manager.list().requests.at(-1)?.expiresAt).toBe(deadline);
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
  try {
    await fx.manager.tick();
    expect(fx.manager.list().allowedUsers).toEqual(["ou_existing", "ou_guest"]);
    fx.manager.grant("ou_manual", "permanent", "workspace");
    clock.mockReturnValue(deadline + 100 * day);
    await fx.manager.tick();
    expect(fx.manager.list().allowedUsers).toEqual(["ou_existing", "ou_manual"]);
    expect(fx.manager.accept(event("ou_admin"))).toBe(false);
  } finally { clock.mockRestore(); }
});
