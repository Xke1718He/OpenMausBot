import { defaultFeishuDuration, feishuDurations, type FeishuDuration, type FeishuAccessRequest, type FeishuPerson } from "../../shared/feishu.ts";

const status = {
  pending: ["待审批", "blue"],
  approved: ["已通过", "green"],
  rejected: ["已拒绝", "red"],
  cancelled: ["已取消", "grey"],
  expired: ["已过期", "grey"],
  lapsed: ["授权已到期", "grey"],
  renewed: ["授权已更新", "grey"],
  revoked: ["已撤销", "orange"],
} as const;

const plain = (content: string) => ({ tag: "plain_text", content });
const line = (value?: string) => value?.replace(/\s+/g, " ").trim();
export const date = (at: number) => new Date(at).toLocaleString("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const annotation = (content: string) => ({ tag: "markdown", text_size: "notation", content });
const field = (label: string, value: string) => ({
  tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
    { tag: "column", width: "68px", elements: [{ tag: "markdown", content: `<font color='grey'>${label}</font>` }] },
    { tag: "column", width: "weighted", weight: 1, elements: [{ tag: "div", text: plain(value) }] },
  ],
});

export const reapplyDelaySeconds = 60;
export const reapplyHint = `拒绝后满 ${reapplyDelaySeconds} 秒，可点击「重新申请」或再次私聊机器人。`;

export function feishuAccessCard(request: FeishuAccessRequest, admin: boolean, connection: string | undefined, people: FeishuPerson[],
  options: { duration?: FeishuDuration; canRenew?: boolean; canReapply?: boolean; reapplied?: boolean; history?: FeishuAccessRequest[] } = {}) {
  const duration = options.duration ?? defaultFeishuDuration;
  const [state, template] = status[request.state];
  const applicant = people.find(person => person.id === request.userId);
  const name = line(applicant?.name);
  const remark = admin && line(applicant?.remark);
  const bot = line(connection) || "飞书机器人";
  const elements: Record<string, unknown>[] = [];
  if (admin) {
    elements.push(field("申请人", [name || remark || "未获取到姓名", line(applicant?.department)].filter(Boolean).join(" · ")));
    if (name && remark) elements.push(field("备注", remark));
  }
  elements.push(field("机器人", bot), field("申请时间", date(request.at)));
  if (request.renewal) elements.push(field("申请类型", "续期"));
  if (request.expiresAt) elements.push(field("授权截止", date(request.expiresAt)));
  else if (request.state === "approved") elements.push(field("授权期限", "永久"));
  if (admin && request.decidedBy && request.state !== "cancelled") {
    const actor = people.find(person => person.id === request.decidedBy);
    elements.push(field("处理人", request.decidedBy.startsWith("ou_") ? line(actor?.name) || line(actor?.remark) || "飞书管理员" : "工作区管理员"));
  }
  if (request.decidedAt) elements.push(field(request.state === "expired" ? "到期时间" : "处理时间", date(request.state === "expired" ? request.at + 86400_000 : request.decidedAt)));
  if (admin) {
    elements.push({
      tag: "collapsible_panel", expanded: !name, padding: "4px 0px 0px 0px",
      header: {
        title: plain("核对申请人 ID"), vertical_align: "center", icon_position: "follow_text",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" }, icon_expanded_angle: -180,
      },
      elements: [{ tag: "div", text: plain(request.userId) }],
    });
  }
  const button = (decision: "approved" | "rejected" | "cancelled" | "reapply" | "renew" | "duration", label: string, choice?: FeishuDuration) => ({
    tag: "button", text: plain(label), type: decision === "approved" || decision === "reapply" || choice === duration ? "primary_filled" : "default",
    behaviors: [{ type: "callback", value: { action: "access", requestId: request.id, decision, ...(choice ? { duration: choice } : {}) } }],
  });
  if (request.state === "pending") {
    elements.push({ tag: "hr" });
    if (admin) {
      const rejected = (options.history ?? []).filter(item => item.userId === request.userId && item.state === "rejected" && item.decidedBy && item.at < request.at);
      if (rejected.length) {
        const recent = rejected.slice(-3).reverse().map(item => {
          const actor = people.find(person => person.id === item.decidedBy);
          const reviewer = item.decidedBy?.startsWith("ou_") ? line(actor?.name) || line(actor?.remark) || "飞书管理员" : "工作区管理员";
          return `${date(item.decidedAt ?? item.at)} · ${reviewer}`;
        });
        elements.push(field("拒绝记录", `此前被拒绝 ${rejected.length} 次，最近记录
${recent.join("\n")}`));
      }
      elements.push(annotation("授权范围为私聊和白名单群。机器人将使用工作区账号及其已获权限执行任务。"));
    } else {
      elements.push(annotation("申请已提交。管理员处理后会通知你，申请在 24 小时后过期。"));
    }
    if (admin) {
      const labels = { "1h": "1 小时", "1d": "1 天", "7d": "7 天", "30d": "30 天", permanent: "永久" };
      elements.push(field("授权期限", labels[duration]));
      for (const choices of [feishuDurations.slice(0, 3), feishuDurations.slice(3)]) elements.push({
        tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
        columns: choices.map(value => ({ tag: "column", width: "auto", elements: [button("duration", labels[value], value)] })),
      });
      elements.push({
        tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
        columns: [button("approved", "允许访问", duration), button("rejected", "拒绝")].map(action => ({
          tag: "column", width: "auto", elements: [action],
        })),
      });
    } else elements.push(button("cancelled", "取消申请"));
  } else if (!admin && request.state === "approved" && options.canRenew) {
    elements.push(button("renew", "申请续期"));
  } else if (!admin && request.state === "lapsed" && options.canReapply) {
    elements.push(button("reapply", "重新申请"));
  } else if (!admin && request.state === "rejected" && options.canReapply) {
    elements.push(annotation(reapplyHint), button("reapply", "重新申请"));
  } else if (!admin) {
    const next = {
      approved: "请重新发送消息，开始使用机器人。",
      rejected: options.reapplied ? "已重新申请，请查看最新的申请卡片。" : "如需访问，请联系管理员。",
      expired: "重新发送消息即可再次申请。",
      cancelled: "如需再次申请，请稍后重新发送消息。",
      renewed: "请查看最新的授权通知。",
      lapsed: "授权已到期，请查看最新申请或联系管理员。",
      revoked: "如需恢复访问，请联系管理员。",
    };
    elements.push(annotation(next[request.state]));
  }
  return {
    schema: "2.0", config: { update_multi: true, enable_forward: false },
    header: { title: plain(`访问申请 · ${state}`), template },
    body: { vertical_spacing: "8px", elements },
  };
}
