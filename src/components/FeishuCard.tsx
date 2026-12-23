import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight, Inbox, KeyRound, Loader2, MoreHorizontal, Plus, RotateCw, ShieldCheck } from "lucide-react";
import feishuLogo from "@/assets/feishu.svg";
import { cn } from "@/lib/cn";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { feishuGroupAccess, type FeishuConnection, type FeishuConnectionInput, type FeishuConnectionList } from "../../shared/feishu";
import { FeishuPeopleEditor } from "./FeishuPeopleEditor";
import { BotAvatar } from "./Avatar";
import { Select } from "./Select";
import { Segmented, StatusDot } from "./SettingsPrimitives";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";
import { collectFeishuIds, FeishuAccessEditor } from "./FeishuAccessEditor";

const pill = "ui-button ui-button-md ui-button-pill shrink-0";
const heading = "flex items-center gap-2 text-[14px] font-semibold leading-5 text-ink";
const row = "grid min-w-0 gap-3 @lg/feishu:grid-cols-2 @lg/feishu:gap-x-5";
const fieldLabel = "flex min-w-0 flex-col gap-1.5 text-[12px] font-medium leading-4 text-ink-secondary";
const field = "h-8 w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-2.5 text-[13px] font-normal text-ink focus:outline-none focus:ring-1 focus:ring-focus";
const empty = { appId: "", appSecret: "", botId: "", domain: "feishu" as const, allowedUsers: [], allowedChats: [] };

const endpoint = "/api/feishu/connections";
function maskedId(appId: string) {
  return appId.length > 12 ? appId.slice(0, 8) + "••••" + appId.slice(-4) : "••••";
}

export function FeishuCard({ refreshKey = 0, onConnection }: { refreshKey?: number; onConnection?: (connected: boolean | null) => void }) {
  const { state } = useStore();
  const bots = (state.bots ?? []).filter(bot => !bot.hidden);
  const [status, setStatus] = useState<FeishuConnectionList | null>(null);
  const [editing, setEditing] = useState<FeishuConnection | "new" | null>(null);
  const current = editing === "new" ? null : editing;
  const connections = status?.connections ?? [];
  const [draft, setDraft] = useState<FeishuConnectionInput>(empty);
  const [users, setUsers] = useState("");
  const [chats, setChats] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const mounted = useRef(true);
  const version = useRef(0);
  const saving = useRef(false);
  const secretHintId = useId();
  const credentialsId = useId();
  const directoryHintId = useId();
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const selectedBot = bots.find(bot => bot.id === draft.botId);
  const connected = status?.state === "connected";
  const nextUsers = collectFeishuIds(draft.allowedUsers, users, "user");
  const nextChats = collectFeishuIds(draft.allowedChats, chats, "chat");
  const secretKept = Boolean(current && current.configuration.appId === draft.appId && current.configuration.domain === draft.domain);
  const hasCredentials = Boolean(draft.appId.trim() && (draft.appSecret?.trim() || secretKept));
  const hasAccess = editing === "new" || Boolean(draft.administrators?.length) || nextUsers.ids.length > 0 || nextChats.ids.some(id => feishuGroupAccess(draft, id) === "everyone");
  const canSave = (draft.accessPolicy !== "approval" || Boolean(draft.administrators?.length)) && hasCredentials && draft.botId && !nextUsers.error && !nextChats.error && hasAccess;

  const load = useCallback(async () => {
    if (saving.current) return;
    const requested = ++version.current;
    try {
      const next = await api(endpoint) as FeishuConnectionList;
      if (!mounted.current || requested !== version.current) return;
      if (typeof next?.state !== "string" || !Array.isArray(next.connections)) throw new Error("Invalid connection status");
      setStatus(next); setError(null);
    } catch (cause) {
      if (!mounted.current || requested !== version.current) return;
      if ((cause as { status?: number }).status === 403) setHidden(true);
      else setError(t("feishu.loadFailed"));
    }
  }, []);

  useEffect(() => {
    mounted.current = true; void load();
    return () => { mounted.current = false; version.current++; };
  }, [load, refreshKey]);
  useEffect(() => { onConnection?.(status ? connected : null); }, [status, connected, onConnection]);
  useEffect(() => {
    if (!connections.length || busy || editing) return;
    const timer = setInterval(() => void load(), 2_000);
    return () => clearInterval(timer);
  }, [connections.length, busy, editing, load]);

  const configure = (item?: FeishuConnection) => {
    version.current++;
    const configuration = item?.configuration;
    setDraft(configuration ? { ...configuration, appSecret: "", groupAccess: undefined,
      groupAccessByChat: Object.fromEntries(configuration.allowedChats.map(id => [id, feishuGroupAccess(configuration, id)])),
    } : { ...empty, botId: bots[0]?.id ?? "" });
    setCredentialsOpen(item?.state !== "connected");
    setUsers(""); setChats("");
    setError(null); setEditing(item ?? "new");
  };
  const save = async () => {
    if (saving.current || !canSave) return;
    saving.current = true; version.current++; setBusy(true); setError(null);
    try {
      const next = await api(current ? endpoint + "/" + current.id : endpoint, { method: current ? "PUT" : "POST", body: JSON.stringify({ ...draft,
        displayName: draft.displayName?.trim() || undefined,
        appSecret: draft.appSecret?.trim() || undefined, groupAccess: undefined, allowedUsers: nextUsers.ids, allowedChats: nextChats.ids,
        downloadDirectory: draft.downloadDirectory?.trim() || undefined,
        groupAccessByChat: Object.fromEntries(nextChats.ids.map(id => [id, feishuGroupAccess(draft, id)])),
      }) }) as FeishuConnectionList;
      if (!mounted.current) return;
      setStatus(next); setDraft(empty); setEditing(null);
    } catch (cause) {
      if (mounted.current) {
        const code = (cause as { body?: { code?: string } }).body?.code;
        if (code !== "busy") setCredentialsOpen(true);
        setError(code === "duplicate" ? t("feishu.duplicate") : code === "missing" ? t("feishu.missing")
          : code === "configuration" ? t("feishu.configurationError") : code === "busy" ? t("feishu.busy") : t("feishu.connectionError"));
      }
    } finally { saving.current = false; if (mounted.current) setBusy(false); }
  };
  const disconnect = async (id: string) => {
    if (saving.current) return;
    saving.current = true; version.current++; setBusy(true); setError(null);
    try {
      const next = await api(endpoint + "/" + id, { method: "DELETE" }) as FeishuConnectionList;
      if (mounted.current) { setStatus(next); setEditing(null); setDraft(empty); }
    } catch { if (mounted.current) setError(t("feishu.disconnectError")); }
    finally { saving.current = false; if (mounted.current) setBusy(false); }
  };

  if (hidden) return null;
  const blocked = status?.state === "blocked";
  const botName = (item: FeishuConnection) => bots.find(bot => bot.id === item.configuration.botId)?.name ?? t("feishu.bot");
  const description = blocked ? t("feishu.blocked") : current ? t("feishu.connectedTo", { name: botName(current) })
    : editing === "new" ? t("feishu.description") : connections.length ? t("feishu.summary", {
      count: connections.length, connected: connections.filter(item => item.state === "connected").length,
    }) : status?.state === "error" ? t("feishu.loadFailed") : t("feishu.description");
  const label = (key: "appId" | "appSecret" | "bot" | "users" | "chats" | "domain") => t(`feishu.${key}`);

  const platformName = (domain: FeishuConnectionInput["domain"]) => t(domain === "feishu" ? "feishu.platformFeishu" : "feishu.platformLark");
  const platforms: { value: FeishuConnectionInput["domain"]; label: string }[] = [
    { value: "feishu", label: platformName("feishu") }, { value: "lark", label: platformName("lark") },
  ];
  const appId = draft.appId.trim();
  const missing = !hasCredentials ? t("feishu.credentialsRequired") : !draft.botId ? t("feishu.chooseBot")
    : !hasAccess && !nextUsers.error && !nextChats.error ? t("feishu.accessRequired") : null;

  return <div data-app-tile="feishu" data-feishu-state={status?.state ?? "loading"}
    className={cn("@container/feishu flex min-w-0 flex-col rounded-xl p-2", editing || connections.length ? "col-span-full" : "transition-colors hover:bg-raised/40 motion-reduce:transition-none")}>
    <div className="flex items-center gap-3">
      <img src={feishuLogo} alt="" className="size-10 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="truncate text-[14px] font-semibold text-ink">{current?.configuration.displayName || t("feishu.name")}</span>
          {current?.state === "connected" && <span className="inline-flex items-center text-[12px] text-ink-secondary"><StatusDot tone="success" />{t("apps.connected")}</span>}
        </div>
        <p className="break-words text-[13px] leading-[18px] text-ink-secondary">{description}</p>
      </div>
      {busy ? <Loader2 size={16} className="shrink-0 animate-spin text-ink-secondary" aria-label={t("feishu.saving")} />
        : status === null ? <button type="button" className={pill} onClick={() => void load()} disabled={!error}>{t(error ? "connectors.action.retry" : "feishu.loading")}</button>
          : !editing && !blocked && connections.length ? <button type="button" className={pill} onClick={() => configure()}><Plus size={14} className="hidden @xs/feishu:block" aria-hidden="true" />{t("feishu.add")}</button>
          : !editing && status.state === "not-connected" ? <button type="button" className={pill} onClick={() => configure()}>{t("feishu.connect")}</button> : null}
    </div>
    {!editing && connections.length > 0 && <ul className="mt-3 divide-y divide-hairline rounded-xl bg-card px-3 @lg/feishu:px-4">
      {connections.map(item => {
        const config = item.configuration;
        const online = item.state === "connected";
        const failed = item.state === "error";
        const name = config.displayName || platformName(config.domain);
        const app = maskedId(config.appId);
        return <li key={item.id} data-feishu-connection={item.id} className="flex min-w-0 items-center gap-2 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="truncate text-[14px] font-medium text-ink">{name}</span>
              <span className="inline-flex items-center text-[12px] text-ink-secondary">
                <StatusDot tone={online ? "success" : "warning"} />
                {online ? t("apps.connected") : blocked || failed ? t("feishu.offline") : t("feishu.connecting")}
              </span>
            </div>
            <div className="mt-1 flex flex-col gap-x-3 text-[12px] text-ink-secondary @lg/feishu:flex-row @lg/feishu:items-center">
              <span className="truncate">{t("feishu.connectedTo", { name: botName(item) })}</span>
              <bdi dir="ltr" className="truncate font-mono">{app}</bdi>
            </div>
          </div>
          {failed && !busy && <button type="button" className="ui-icon-button shrink-0" aria-label={t("feishu.reconnect")} onClick={() => configure(item)}><RotateCw size={16} aria-hidden="true" /></button>}
          {!busy && <SidebarPopoverMenu ariaLabel={connections.length === 1 ? t("feishu.options") : t("feishu.optionsFor", { name, app })} placement="below"
            triggerClassName="shrink-0" items={[
              { key: "edit", label: t("feishu.edit"), disabled: blocked, onSelect: () => configure(item) },
              { key: "disconnect", label: t("connectors.disconnect"), onSelect: () => void disconnect(item.id) },
            ]} renderTrigger={() => <span className="inline-flex size-7 items-center justify-center rounded-full bg-control/80 text-ink hover:bg-raised-hover"><MoreHorizontal size={16} aria-hidden="true" /></span>} />}
        </li>;
      })}
    </ul>}
    {editing && <form className="mt-3 flex min-w-0 flex-col gap-4 rounded-xl bg-card p-3 @lg/feishu:gap-3 @lg/feishu:p-4" onSubmit={event => { event.preventDefault(); void save(); }} data-feishu-form>
      <section className="min-w-0">
        <button type="button" aria-expanded={credentialsOpen} aria-controls={credentialsId}
          className="flex min-h-7 w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-lg text-start hover:bg-ink/[0.06]" onClick={() => setCredentialsOpen(open => !open)}>
          <span className={heading}><KeyRound size={16} aria-hidden="true" />{t("feishu.credentials")}</span>
          {!credentialsOpen && appId && <span className="order-last basis-full truncate ps-6 text-[12px] text-ink-secondary @lg/feishu:order-none @lg/feishu:basis-auto @lg/feishu:ps-0">
            {platformName(draft.domain)} · <bdi dir="ltr" className="font-mono">{maskedId(appId)}</bdi>
          </span>}
          <span className="ms-auto inline-flex shrink-0 items-center gap-2 text-[12px] text-ink-secondary">
            {secretKept && !draft.appSecret?.trim() && t("feishu.saved")}
            <ChevronRight aria-hidden="true" size={12} className={credentialsOpen ? "rotate-90" : "rtl:-scale-x-100"} />
          </span>
        </button>
        <div id={credentialsId} hidden={!credentialsOpen}>
          <div className="mt-2 flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented value={draft.domain} label={label("domain")} options={platforms} disabled={busy}
                onChange={domain => setDraft(current => ({ ...current, domain }))} />
              <a className="inline-flex items-center gap-1 text-[12px] text-accent-text hover:underline" href={draft.domain === "lark" ? "https://open.larksuite.com/app" : "https://open.feishu.cn/app"} target="_blank" rel="noopener noreferrer">
                {t("feishu.openConsole")}<ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
            <div className={cn(row, "items-center")}>
              <label className={fieldLabel}>{t("feishu.displayName")}
                <input className={field} value={draft.displayName ?? ""} maxLength={80} disabled={busy} autoComplete="off" dir="auto" placeholder={platformName(draft.domain)} onChange={event => setDraft(current => ({ ...current, displayName: event.target.value }))} />
              </label>
              <p className="text-[12px] leading-4 text-ink-secondary">{t("feishu.setupHint")}</p>
            </div>
            <div className={row}>
              <label className={fieldLabel}>{label("appId")}
                <input className={cn(field, "font-mono")} value={draft.appId} placeholder="cli_…" disabled={busy} autoComplete="off" spellCheck={false} dir="ltr" required onChange={event => setDraft(current => ({ ...current, appId: event.target.value }))} />
              </label>
              <label className={fieldLabel}>{label("appSecret")}
                <input aria-label={label("appSecret")} aria-describedby={secretKept ? secretHintId : undefined} className={field} type="password" value={draft.appSecret ?? ""} placeholder={secretKept ? "****************" : undefined} disabled={busy} autoComplete="new-password" required={!secretKept} onChange={event => setDraft(current => ({ ...current, appSecret: event.target.value }))} />
                {secretKept && <span id={secretHintId} className="font-normal">{t("feishu.keepSecret")}</span>}
              </label>
            </div>
          </div>
        </div>
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h4 className={heading}><Inbox size={16} aria-hidden="true" />{t("feishu.messages")}</h4>
        <div className={row}>
          <div className={fieldLabel}>
            <span>{label("bot")}</span>
            <div className="flex min-w-0 items-center gap-2">
              {selectedBot && <span className="shrink-0" aria-hidden="true"><BotAvatar bot={selectedBot} size={28} /></span>}
              <Select size="sm" className="flex-1" aria-label={label("bot")} value={draft.botId} disabled={busy} required onChange={event => setDraft(current => ({ ...current, botId: event.target.value }))}>
                <option value="" disabled>{t("feishu.chooseBot")}</option>
                {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </Select>
            </div>
          </div>
          <label className={fieldLabel}>{t("feishu.downloadDirectory")}
            <input aria-label={t("feishu.downloadDirectory")} aria-describedby={directoryHintId} className={field} value={draft.downloadDirectory ?? ""} placeholder="~/download" disabled={busy} autoComplete="off" spellCheck={false} dir="auto" onChange={event => setDraft(current => ({ ...current, downloadDirectory: event.target.value }))} />
            <span id={directoryHintId} className="font-normal">{t("feishu.downloadDirectoryHint")}</span>
          </label>
        </div>
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h4 className={heading}><ShieldCheck size={16} aria-hidden="true" />{t("feishu.access")}</h4>
        {current ? <FeishuPeopleEditor key={current.id} connectionId={current.id} savedUsers={current.configuration.allowedUsers} config={draft} onChange={setDraft} /> : <p className="text-[12px] text-ink-secondary">{t("feishu.initializePeople")}</p>}
        <div className={current ? "flex min-w-0 flex-col divide-y divide-hairline" : row}>
          <AccessSection folded={Boolean(current)} label={t("feishu.manualUser")}>
            <FeishuAccessEditor kind="user" entryOnly={Boolean(current)} label={label("users")} value={draft.allowedUsers} entry={users} disabled={busy} fieldClassName={field}
            onEntryChange={setUsers} onChange={allowedUsers => setDraft(current => ({ ...current, allowedUsers }))} />
          </AccessSection>
          <AccessSection folded={Boolean(current)} label={t("feishu.groups", { count: String(draft.allowedChats.length) })}>
            <FeishuAccessEditor kind="chat" label={label("chats")} value={draft.allowedChats} entry={chats} disabled={busy} fieldClassName={field} modes={draft}
            onEntryChange={setChats} onChange={allowedChats => setDraft(current => ({ ...current, allowedChats,
              groupAccessByChat: Object.fromEntries(allowedChats.map(id => [id, feishuGroupAccess(current, id)])),
            }))} onAccessChange={(id, mode) => setDraft(current => ({ ...current, groupAccessByChat: { ...current.groupAccessByChat, [id]: mode } }))} />
          </AccessSection>
        </div>
        <p className="text-[12px] leading-4 text-ink-secondary">{t("feishu.accountHint")}</p>
      </section>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error ? <span role="alert" className="me-auto text-[12px] leading-4 text-danger">{error}</span>
          : missing && <span role="status" className="me-auto text-[12px] leading-4 text-ink-secondary">{missing}</span>}
        <button type="button" className="ui-button ui-button-ghost" disabled={busy} onClick={() => { setEditing(null); setDraft(empty); setError(null); }}>{t("feishu.cancel")}</button>
        <button type="submit" className="ui-button ui-button-primary" disabled={busy || !canSave}>{t(busy ? "feishu.saving" : "feishu.save")}</button>
      </div>
    </form>}
    {!editing && error && <p role="alert" className="mt-2 text-[12px] leading-5 text-danger">{error}</p>}
  </div>;
}

function AccessSection({ folded, label, children }: { folded: boolean; label: string; children: React.ReactNode }) {
  if (!folded) return children;
  return <details className="min-w-0 py-2 text-[13px]">
    <summary className="cursor-pointer font-medium">{label}</summary>
    <div className="pt-2">{children}</div>
  </details>;
}
