import { activeFeishuUsers } from "./access.ts";
import { date, feishuAccessCard, reapplyDelaySeconds, reapplyHint } from "./access-card.ts";
import { chatHash } from "../messaging/state.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { feishuDurations, defaultFeishuDuration, type FeishuDuration, type FeishuPerson, type FeishuPeople } from "../../shared/feishu.ts";
import type { FeishuConnectionRecord } from "./connection-store.ts";
import type { FeishuAccessData } from "./access-record.ts";
import type { FeishuTransport } from "./transport.ts";

const incoming = z.object({ sender: z.object({ sender_type: z.literal("user"), sender_id: z.object({ open_id: z.string().regex(/^ou_[\w-]+$/) }) }), message: z.object({ chat_type: z.literal("p2p") }) });
const callback = z.object({ operator: z.object({ open_id: z.string() }), context: z.object({ open_message_id: z.string() }), action: z.object({ value: z.object({ action: z.literal("access"), requestId: z.uuid(), decision: z.enum(["approved", "rejected", "cancelled", "reapply", "renew", "duration"]), duration: z.enum(feishuDurations).optional() }) }) });
const resultSchema = z.object({ data: z.object({ message_id: z.string() }) });
const profile = z.object({ open_id: z.string().regex(/^ou_[\w-]+$/), name: z.string().optional(), avatar: z.object({ avatar_72: z.string().url().optional() }).optional(), department_ids: z.array(z.string()).optional() });
const day = 86400_000;
const periods = { "1h": 3600_000, "1d": day, "7d": 7 * day, "30d": 30 * day };
const eligible = (item: FeishuAccessData["requests"][number]) => item.state === "pending" || item.state === "approved" || Date.now() - (item.decidedAt ?? item.at) < 30 * day;
const labels = { lapsed: "访问权限已到期，请重新申请。", renewed: "访问权限已更新。", pending: "等待管理员审核", approved: "访问权限已开通，请重新发送消息", rejected: "访问申请未通过，请联系管理员", cancelled: "申请已取消", expired: "申请已过期，请重新发送消息申请", revoked: "访问权限已被管理员撤销" };

const cooldownText = (seconds: number) => `请在 ${seconds} 秒后重新申请。`;
const remaining = (at: number) => Math.ceil((at + reapplyDelaySeconds * 1000 - Date.now()) / 1000);

export class FeishuAccessManager {
  private readonly reminders = new Map<string, number>();
  private readonly record: FeishuConnectionRecord;
  private readonly transport: Pick<FeishuTransport, "accessApi">;
  private readonly commit: (data: FeishuAccessData, users: string[]) => void;
  private retryAt = 0;
  constructor(record: FeishuConnectionRecord, transport: Pick<FeishuTransport, "accessApi">, commit: (data: FeishuAccessData, users: string[]) => void) {
    this.record = record; this.transport = transport; this.commit = commit;
  }
  private data(): FeishuAccessData { return structuredClone(this.record.accessData ?? { people: [], requests: [] }); }
  private save(data: FeishuAccessData, users = this.record.configuration.allowedUsers) { this.commit(data, users); }
  private expire() {
    const now = Date.now();
    if (!this.record.accessData?.requests.some(r => r.state === "pending" && now - r.at >= day ||
      r.state === "approved" && r.expiresAt !== undefined && r.expiresAt <= now)) return;
    const data = this.data();
    let changed = false;
    for (const request of data.requests) {
      if (request.state === "pending" && now - request.at >= day) {
        request.state = "expired";
        request.decidedAt = now;
      } else if (request.state === "approved" && request.expiresAt !== undefined && request.expiresAt <= now) {
        request.state = "lapsed";
        request.announced = this.record.configuration.administrators?.includes(request.userId) ?? false;
      } else continue;
      changed = true;
    }
    if (changed) this.save(data, activeFeishuUsers(this.record, now));
  }
  list(): FeishuPeople {
    const data = this.data();
    return { allowedUsers: activeFeishuUsers(this.record), people: data.people, requests: data.requests.map(({ notices: _notices, announced: _announced, ...request }) => request) };
  }
  accept(raw: unknown): boolean {
    const event = incoming.safeParse(raw);
    if (!event.success) return false;
    this.expire();
    const userId = event.data.sender.sender_id.open_id;
    const config = this.record.configuration;
    if (config.allowedUsers.includes(userId) || config.administrators?.includes(userId)) return false;
    if (this.acceptsApplications(userId)) {
      this.apply(userId);
      return true;
    }
    if (config.accessPolicy === "deny") {
      const data = this.data();
      if (data.requests.some(item => item.userId === userId && Date.now() - item.at < 60_000)) return true;
      data.requests = data.requests.filter(eligible);
      data.requests.push({ id: randomUUID(), userId, at: Date.now(), state: "rejected", notices: [] });
      this.save(data);
    }
    return true;
  }
  private acceptsApplications(userId: string) {
    const config = this.record.configuration;
    return config.accessPolicy === "approval" && Boolean(config.administrators?.length)
      && !config.allowedUsers.includes(userId) && !config.administrators?.includes(userId);
  }
  private apply(userId: string, rejectedId?: string, renewal = false) {
    const data = this.data();
    const previous = data.requests.findLast(item => item.userId === userId);
    if (!renewal && !this.acceptsApplications(userId)) throw new Error("Access policy changed");
    if (previous?.state === "pending") return "已有申请在等待审批。";
    if (rejectedId && (previous?.id !== rejectedId || (previous.state !== "lapsed" && (previous.state !== "rejected" || !previous.decidedBy)))) throw new Error("Stale application");
    if (previous && previous.state !== "lapsed" && (!renewal || previous.state !== "approved")) {
      const at = previous.decidedAt ?? previous.at;
      const seconds = remaining(at);
      if (seconds > 0) {
        if (!rejectedId) this.reminders.set(userId, at);
        return cooldownText(seconds);
      }
    }
    if (data.requests.filter(item => item.state === "pending").length >= 100) return "待审批人数已达上限，请稍后重试。";
    const now = Date.now();
    data.requests = data.requests.filter(eligible);
    data.requests.push({ id: randomUUID(), userId, at: now, state: "pending", notices: [], ...(renewal ? { renewal } : {}) });
    this.save(data);
    this.reminders.delete(userId);
    return "已重新申请，请等待管理员审批。";
  }
  grant(userId: string, duration: FeishuDuration | number, actor: string) {
    this.expire();
    const data = this.data();
    if (!this.record.configuration.allowedUsers.includes(userId) && !data.requests.some(r => r.userId === userId && (r.state === "lapsed" || r.state === "revoked"))) throw new Error("Unknown member");
    const pending = data.requests.find(r => r.userId === userId && r.state === "pending");
    const request = pending ?? { id: randomUUID(), userId, at: Date.now(), state: "pending" as const, notices: [] };
    if (!pending) data.requests.push(request);
    if (typeof duration === "string" && duration !== "permanent" && data.requests.some(r => r.userId === userId && r.state === "approved" && r.expiresAt)) {
      Object.assign(request, { renewal: true });
    }
    this.approve(data, request, actor, duration);
  }
  private approve(data: FeishuAccessData, request: FeishuAccessData["requests"][number], actor: string, duration: FeishuDuration | number) {
    const { allowedUsers, administrators } = this.record.configuration;
    const { userId } = request;
    if (administrators?.includes(userId) || (!allowedUsers.includes(userId) && allowedUsers.length >= 100)) throw new Error("Invalid grant");
    const now = Date.now();
    const current = data.requests.filter(r => r.userId === userId && r.state === "approved");
    const start = request.renewal && typeof duration === "string" ? Math.max(now, current.at(-1)?.expiresAt ?? 0) : now;
    const expiresAt = typeof duration === "number" ? duration : duration === "permanent" ? undefined : start + periods[duration];
    if (expiresAt !== undefined && expiresAt <= now) throw new Error("Invalid deadline");
    for (const old of current) { old.state = "renewed"; old.announced = true; }
    Object.assign(request, { state: "approved", decidedBy: actor, decidedAt: now, expiresAt });
    this.save(data, [...new Set([...allowedUsers, userId])]);
  }
  decide(id: string, decision: "approved" | "rejected" | "cancelled", actor: string, duration: FeishuDuration = this.record.configuration.defaultDuration ?? defaultFeishuDuration) {
    this.expire();
    const data = this.data();
    const request = data.requests.find(item => item.id === id);
    if (!request || request.state !== "pending" || Date.now() - request.at >= 86400_000) throw new Error("Application is no longer pending");
    if (decision === "approved") return this.approve(data, request, actor, duration);
    request.state = decision; request.decidedBy = actor; request.decidedAt = Date.now();
    this.save(data);
  }
  async control(raw: unknown): Promise<unknown> {
    const parsed = callback.safeParse(raw);
    if (!parsed.success) return null;
    this.expire();
    const { operator, context, action: { value } } = parsed.data;
    const request = this.data().requests.find(item => item.id === value.requestId);
    const applicant = value.decision === "cancelled" || value.decision === "reapply" || value.decision === "renew";
    const authorized = applicant ? request?.userId === operator.open_id : this.record.configuration.administrators?.includes(operator.open_id);
    try {
      if (!authorized || !request?.notices.some(item => item.userId === operator.open_id && item.messageId === context.open_message_id)) throw new Error("Unauthorized");
      if (value.decision === "duration") {
        if (!value.duration || request.state !== "pending") throw new Error("Invalid duration");
        const card = feishuAccessCard(request, true, this.record.configuration.displayName, this.record.accessData?.people ?? [], { duration: value.duration, history: this.record.accessData?.requests });
        return { card: { type: "raw", data: card } };
      }
      if (value.decision === "renew") {
        if (!this.canRenew(request)) throw new Error("Invalid renewal");
        return { toast: { type: "info", content: this.apply(operator.open_id, undefined, true) } };
      }
      if (value.decision === "reapply") {
        if (request.state !== "lapsed" && (request.state !== "rejected" || !request.decidedBy)) throw new Error("Invalid application");
        return { toast: { type: "info", content: this.apply(operator.open_id, request.id) } };
      }
      this.decide(value.requestId, value.decision, operator.open_id, value.duration);
      return { toast: { type: "info", content: "审批状态已更新" } };
    } catch { return { toast: { type: "error", content: "无法处理，申请已结束或你没有审批权限" } }; }
  }
  async person(id: string): Promise<FeishuPerson> {
    const raw = z.object({ data: z.object({ user: profile }) }).parse(await this.transport.accessApi("GET", `/contact/v3/users/${encodeURIComponent(id)}?user_id_type=open_id`));
    const user = raw.data.user;
    if (user.open_id !== id) throw new Error("User ID mismatch");
    const names: string[] = [];
    for (const department of (user.department_ids ?? []).slice(0, 3)) {
      try {
        const data = z.object({ data: z.object({ department: z.object({ name: z.string() }) }) }).parse(await this.transport.accessApi("GET", `/contact/v3/departments/${encodeURIComponent(department)}?department_id_type=open_department_id`));
        names.push(data.data.department.name);
      } catch { break; }
    }
    const person: FeishuPerson = { id, name: user.name, avatar: user.avatar?.avatar_72, department: names.join(" / ") || undefined };
    const data = this.data(), existing = data.people.find(item => item.id === id);
    if (existing) Object.assign(existing, person);
    else data.people.push(person);
    this.save(data);
    return person;
  }
  async directory(department = "0", pageToken = "") {
    const params = new URLSearchParams({ department_id: department, department_id_type: "open_department_id", user_id_type: "open_id", page_size: "50", page_token: pageToken });
    const raw = z.object({ data: z.object({ items: z.array(profile).optional(), has_more: z.boolean().optional(), page_token: z.string().optional() }) }).parse(await this.transport.accessApi("GET", `/contact/v3/users/find_by_department?${params}`));
    const people = (raw.data.items ?? []).map(user => ({ id: user.open_id, name: user.name, avatar: user.avatar?.avatar_72 }));
    return { people, hasMore: Boolean(raw.data.has_more), pageToken: raw.data.page_token };
  }
  async departments(department = "0", pageToken = "") {
    const params = new URLSearchParams({ department_id_type: "open_department_id", fetch_child: "false", page_size: "50", page_token: pageToken });
    const raw = z.object({ data: z.object({ items: z.array(z.object({ open_department_id: z.string(), name: z.string() })).optional(), has_more: z.boolean().optional(), page_token: z.string().optional() }) }).parse(await this.transport.accessApi("GET", `/contact/v3/departments/${encodeURIComponent(department)}/children?${params}`));
    return { departments: raw.data.items ?? [], hasMore: Boolean(raw.data.has_more), pageToken: raw.data.page_token };
  }
  remark(id: string, remark: string) {
    const data = this.data();
    const person = data.people.find(item => item.id === id);
    if (person) person.remark = remark; else data.people.push({ id, remark });
    this.save(data);
  }
  revoke(id: string, actor = "workspace-admin") {
    if (this.record.configuration.administrators?.includes(id)) throw new Error("Remove administrator first");
    const data = this.data();
    for (const request of data.requests.filter(item => item.userId === id && (item.state === "approved" || item.state === "pending" && item.renewal))) {
      request.state = "revoked"; request.decidedBy = actor; request.decidedAt = Date.now(); request.announced = false;
    }
    this.save(data, this.record.configuration.allowedUsers.filter(user => user !== id));
  }
  private canRenew(request: FeishuAccessData["requests"][number]) {
    const config = this.record.configuration;
    return request.state === "approved" && Boolean(request.expiresAt) && config.accessPolicy === "approval" &&
      Boolean(config.administrators?.length) && !config.administrators?.includes(request.userId) && config.allowedUsers.includes(request.userId) &&
      !this.record.accessData?.requests.some(r => r.userId === request.userId && r.state === "pending");
  }
  async tick() {
    try {
      this.expire();
      if (Date.now() < this.retryAt) return;
      let budget = 8;
      for (const [userId, at] of this.reminders) {
        if (budget <= 6) break;
        this.reminders.delete(userId);
        const seconds = remaining(at);
        if (seconds <= 0 || !this.acceptsApplications(userId)) continue;
        budget--;
        await this.transport.accessApi("POST", "/im/v1/messages?receive_id_type=open_id", {
          receive_id: userId, msg_type: "text", uuid: randomUUID(), content: JSON.stringify({ text: cooldownText(seconds) }),
        });
      }
      for (const id of this.data().requests.map(item => item.id)) {
        let request = this.record.accessData?.requests.find(item => item.id === id);
        if (!request) continue;
        const applicantId = request.userId;
        if (!request.notices.length && !this.record.accessData?.people.some(p => p.id === applicantId)) {
          try { await this.person(request.userId); } catch { /* Contact lookup is optional when the Feishu application has no contacts scope. */ }
        }
        const recipients = [...new Set([request.userId, ...(request.state === "pending" ? this.record.configuration.administrators ?? [] : []), ...request.notices.map(n => n.userId)])];
        for (const userId of recipients) {
          request = this.record.accessData?.requests.find(item => item.id === id);
          if (!request) break;
          const notice = request.notices.find(item => item.userId === userId);
          const applicant = userId === request.userId;
          const rejected = applicant && (request.state === "lapsed" || request.state === "rejected" && Boolean(request.decidedBy));
          const reapplied = rejected && this.record.accessData?.requests.findLast(item => item.userId === userId)?.id !== id;
          const canReapply = rejected && !reapplied && this.acceptsApplications(userId);
          const canRenew = applicant && this.canRenew(request);
          const cardState = canRenew ? "renewable" : canReapply ? "retryable" : request.state;
          if (notice?.state === cardState || --budget < 0) continue;
          const admin = userId !== request.userId && Boolean(this.record.configuration.administrators?.includes(userId));
          const card = feishuAccessCard(request, admin, this.record.configuration.displayName, this.record.accessData?.people ?? [], { duration: this.record.configuration.defaultDuration, canRenew, canReapply, reapplied, history: this.record.accessData?.requests });
          try {
          const response = notice ? await this.transport.accessApi("PATCH", `/im/v1/messages/${encodeURIComponent(notice.messageId)}`, { content: JSON.stringify(card) })
            : await this.transport.accessApi("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: userId, msg_type: "interactive", uuid: chatHash([request.id, userId]).slice(0, 50), content: JSON.stringify(card) });
          const data = this.data(), latest = data.requests.find(item => item.id === id)!;
          if (notice) latest.notices.find(item => item.userId === userId)!.state = cardState;
          else latest.notices.push({ userId, messageId: resultSchema.parse(response).data.message_id, state: cardState });
          this.save(data);
          } catch { this.retryAt = Date.now() + 15_000; }
        }
        request = this.record.accessData?.requests.find(item => item.id === id);
        if (!request) continue;
        if (request.state === "approved" && request.expiresAt && request.expiresAt > Date.now() &&
          request.expiresAt - Date.now() <= day && request.expiresAt - (request.decidedAt ?? request.at) > day &&
          !request.reminded && !this.record.configuration.administrators?.includes(request.userId) && --budget >= 0) {
          const text = `访问权限将于 ${date(request.expiresAt)} 到期。${this.canRenew(request) ? "可在授权卡片中申请续期。" : ""}`;
          await this.transport.accessApi("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: request.userId, msg_type: "text", uuid: chatHash([id, "reminder"]).slice(0, 50), content: JSON.stringify({ text }) });
          const data = this.data();
          const latest = data.requests.find(item => item.id === id);
          if (latest) { latest.reminded = true; this.save(data); }
        }
        if (request.state !== "pending" && !request.announced && --budget >= 0) {
          const text = request.state === "rejected" && request.renewal ? "续期申请未通过，原授权期限不变。"
            : request.state === "rejected" && request.decidedBy && this.acceptsApplications(request.userId)
            ? `访问申请未通过。${reapplyHint}` : request.state === "approved"
            ? `${labels.approved}。授权期限：${request.expiresAt ? date(request.expiresAt) : "永久"}。` : labels[request.state];
          await this.transport.accessApi("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: request.userId, msg_type: "text", uuid: chatHash([request.id, request.state]).slice(0, 50), content: JSON.stringify({ text }) });
          const data = this.data(), latest = data.requests.find(item => item.id === id);
          if (latest?.state === request.state) { latest.announced = true; this.save(data); }
        }
      }
    } catch { this.retryAt = Date.now() + 15_000; }
  }
}
