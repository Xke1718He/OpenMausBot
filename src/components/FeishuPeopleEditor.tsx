import { ChevronDown, UserRound, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { defaultFeishuDuration, feishuDurations, type FeishuConnectionInput, type FeishuDuration, type FeishuPeople, type FeishuPerson } from "../../shared/feishu";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { Segmented } from "./SettingsPrimitives";
import { FeishuDirectory } from "./FeishuDirectory";
import { Select } from "./Select";

function durationOptions() {
  return feishuDurations.map(value => <option key={value} value={value}>{t(`feishu.duration.${value}`)}</option>);
}

function remainingAccess(deadline: number) {
  const minutes = Math.ceil((deadline - Date.now()) / 60000);
  if (minutes <= 0) return t("feishu.request.lapsed");
  if (minutes <= 60) return t("feishu.minutesLeft", { count: minutes });
  if (minutes <= 1440) return t("feishu.hoursLeft", { count: Math.ceil(minutes / 60) });
  return t("feishu.daysLeft", { count: Math.ceil(minutes / 1440) });
}

function AccessTerm({ initial, disabled, action, save }: {
  initial: FeishuDuration; disabled: boolean; action: "approve" | "extend" | "setTerm" | "reauthorize";
  save: (value: FeishuDuration | number) => void;
}) {
  const [choice, setChoice] = useState<FeishuDuration | "custom">(initial);
  const [date, setDate] = useState("");
  const value = choice === "custom" ? Date.parse(date) : choice;
  const invalid = typeof value === "number" && !(value > Date.now());
  const label = action === "extend" && (choice === "custom" || choice === "permanent") ? "setTerm" : action;
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px]">
    <Select size="sm" aria-label={t("feishu.duration")} value={choice} disabled={disabled} onChange={event => setChoice(event.target.value as typeof choice)}>
      {durationOptions()}
      {action !== "approve" && <option value="custom">{t("feishu.customDate")}</option>}
    </Select>
    {choice === "custom" && <input type="datetime-local" aria-label={t("feishu.customDate")} className="h-8 min-w-0 rounded-lg bg-inset px-2" value={date} disabled={disabled} onChange={event => setDate(event.target.value)} />}
    <button type="button" className="ui-button ui-button-sm" disabled={disabled || invalid} onClick={() => save(value)}>{t(`feishu.${label}`)}</button>
    {action !== "approve" && <span className="text-ink-secondary">{t(invalid ? "feishu.futureDate" : "feishu.grantNow")}</span>}
  </div>;
}

function missingContactPermission(error: unknown) {
  return (error as { body?: { code?: string } } | null)?.body?.code === "contact_permission";
}

export function FeishuPeopleEditor({ connectionId, savedUsers, config, onChange }: { savedUsers: string[]; connectionId: string; config: FeishuConnectionInput; onChange: Dispatch<SetStateAction<FeishuConnectionInput>> }) {
  const base = `/api/feishu/connections/${connectionId}/`;
  const [data, setData] = useState<FeishuPeople>({ allowedUsers: savedUsers, people: [], requests: [] });
  const saved = data.allowedUsers;
  const baseline = useRef(savedUsers);
  const revision = useRef(0);
  const reading = useRef(false);
  const writing = useRef(false);
  const [ready, setReady] = useState(false);
  const [picker, setPicker] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [attempted, setAttempted] = useState<string[]>([]);
  const [missingScope, setMissingScope] = useState(false);
  const [missingFields, setMissingFields] = useState<string[]>([]);
  const [selected, setSelected] = useState<FeishuPerson[]>([]);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("users");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  const sync = useCallback((next: FeishuPeople) => {
    if (!Array.isArray(next.people) || !Array.isArray(next.requests) || !Array.isArray(next.allowedUsers)) throw new Error("Invalid people response");
    const previous = baseline.current;
    baseline.current = next.allowedUsers;
    if (previous.length !== next.allowedUsers.length || previous.some((id, i) => id !== next.allowedUsers[i])) {
      onChange(current => {
        const additions = current.allowedUsers.filter(id => !previous.includes(id));
        return { ...current, allowedUsers: [...new Set([...next.allowedUsers, ...additions])] };
      });
    }
    setData(next);
    setReady(true);
  }, [onChange]);
  const refresh = useCallback(async () => {
    if (reading.current || writing.current) return;
    reading.current = true;
    const version = revision.current;
    try {
      const next = await api<FeishuPeople>(base + "people");
      if (version === revision.current) sync(next);
    } catch {
      if (version === revision.current) setError(true);
    } finally {
      if (version === revision.current) reading.current = false;
    }
  }, [base, sync]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 1500);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      revision.current++;
      reading.current = false;
    };
  }, [refresh]);
  const run = async (operation: () => Promise<void>) => {
    if (busy) return; setBusy(true); setError(false);
    try { await operation(); } catch (cause) {
      if (missingContactPermission(cause)) setMissingScope(true);
      else setError(true);
    } finally { setBusy(false); }
  };
  const mutate = (action: string, body: unknown) => run(async () => {
    const version = ++revision.current;
    reading.current = false;
    writing.current = true;
    try {
      const next = await api<FeishuPeople>(base + action, { method: "POST", body: JSON.stringify(body) });
      if (version === revision.current) sync(next);
    } finally {
      writing.current = false;
    }
  });
  const people = new Map(data.people.map(person => [person.id, person]));
  for (const person of selected) {
    const existing = people.get(person.id);
    if (!existing?.name) people.set(person.id, { ...existing, ...person });
  }
  const duration = config.defaultDuration ?? defaultFeishuDuration;
  const grants = new Map(data.requests.filter(r => r.state === "approved" || r.state === "lapsed" || r.state === "revoked").map(r => [r.userId, r]));
  const lapsed = [...grants.values()].filter(r => r.state === "lapsed").map(r => r.userId);
  const members = [...new Set([...(config.administrators ?? []), ...config.allowedUsers, ...lapsed])];
  const identities = [...new Set([...members, ...data.requests.flatMap(r => [r.userId, r.decidedBy]).filter((id): id is string => Boolean(id?.startsWith("ou_")))])];
  const lookup = ready && !missingScope ? identities.find(id => !data.people.some(person => person.id === id && person.name) && !attempted.includes(id)) : undefined;
  useEffect(() => {
    if (!lookup) return;
    let active = true;
    const load = async () => {
      try {
        const profile = await api(base + "profile?" + new URLSearchParams({ id: lookup })) as FeishuPerson;
        if (!active || profile.id !== lookup) return;
        if (!profile.name) setMissingFields(current => [...current, lookup]);
        setData(current => {
          const prior = current.people.find(person => person.id === lookup);
          return { ...current, people: [...current.people.filter(person => person.id !== lookup), { ...prior, ...profile }] };
        });
      } catch (cause) {
        if (active && missingContactPermission(cause)) setMissingScope(true);
      } finally {
        if (active) setAttempted(current => [...current, lookup]);
      }
    };
    void load();
    return () => { active = false; };
  }, [base, lookup]);
  const matches = (id: string) => {
    const person = people.get(id);
    return [id, person?.name, person?.department, person?.remark].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  };
  const visible = members.filter(matches);
  const name = (id: string) => {
    const person = people.get(id);
    return person?.name || person?.remark || (lookup === id ? t("feishu.loading") : t("feishu.unavailableName"));
  };
  const identity = (id: string) => {
    const person = people.get(id);
    const subtitle = [person?.department, person?.name && person.remark].filter(Boolean).join(" · ");
    return <>
      {person?.avatar ? <img src={person.avatar} alt="" className="size-8 shrink-0 rounded-full" referrerPolicy="no-referrer" />
        : <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-control text-ink-secondary"><UserRound size={16} aria-hidden="true" /></span>}
      <span className="min-w-0 flex-1 text-start">
        <span className="block truncate text-[13px] font-medium text-ink">{name(id)}</span>
        {subtitle && <span className="block truncate text-[12px] text-ink-secondary">{subtitle}</span>}
      </span>
    </>;
  };
  const requests = data.requests.filter(r => (tab === "pending") === (r.state === "pending") && matches(r.userId)).reverse();
  const shown = tab === "users" ? visible : requests.map(r => r.userId);
  const incomplete = shown.filter(id => attempted.includes(id) && !people.get(id)?.name);
  const searchLabel = t("feishu.memberSearch");
  const changeTab = (value: string) => { setPicker(false); setQuery(""); setTab(value); setExpanded(undefined); void refresh(); };
  return <div className="flex min-w-0 flex-col gap-3" data-feishu-people>
    <div className="flex flex-col gap-1 text-[12px] text-ink-secondary"><span>{t("feishu.policy")}</span>
      <Select aria-label={t("feishu.policy")} size="sm" value={config.accessPolicy ?? "allowlist"} disabled={busy} onChange={event => onChange({ ...config, accessPolicy: event.target.value as FeishuConnectionInput["accessPolicy"] })}>
        <option value="allowlist">{t("feishu.policyAllowlist")}</option><option value="approval">{t("feishu.policyApproval")}</option><option value="deny">{t("feishu.policyDeny")}</option>
      </Select>
    </div>
    {config.accessPolicy === "approval" && <div className="flex flex-col gap-1 text-[12px] text-ink-secondary">
      <span>{t("feishu.defaultDuration")}</span>
      <Select size="sm" aria-label={t("feishu.defaultDuration")} value={duration} disabled={busy} onChange={event => onChange({ ...config, defaultDuration: event.target.value as FeishuDuration })}>
        {durationOptions()}
      </Select>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-[13px] font-medium">{t("feishu.admins")}</span>
      {(config.administrators ?? []).map(id => <span key={id} className="ui-chip max-w-full"><span className="truncate">{name(id)}</span><button type="button" className="ui-icon-button size-6 p-1" disabled={busy} aria-label={t("feishu.removeId", { id: name(id) })} onClick={() => onChange({ ...config, administrators: config.administrators?.filter(item => item !== id) })}><X size={14} aria-hidden="true" /></button></span>)}
    </div>
    <p className="text-[12px] text-ink-secondary">{t("feishu.adminHelp")}</p>
    <Segmented label={t("feishu.peopleTabs")} value={tab} onChange={changeTab} options={(["users", "pending", "history"] as const).map(value => ({ value, label: t(`feishu.peopleTab.${value}`) }))} />
    <div className="flex min-w-0 items-center gap-2">
      {!picker && <input aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} className="h-8 min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-2 text-[13px]" />}
      {tab === "users" && <button type="button" className="ui-button ui-button-sm shrink-0" disabled={busy} aria-expanded={picker} onClick={() => {
        setQuery(""); setExpanded(undefined); setPicker(!picker);
      }}>{t(picker ? "feishu.closePicker" : "feishu.browsePeople")}</button>}
    </div>
    {picker && <FeishuDirectory base={base} members={members} full={config.allowedUsers.length >= 100} onAdd={person => {
      setSelected(current => [...current.filter(item => item.id !== person.id), person]);
      onChange({ ...config, allowedUsers: [...new Set([...config.allowedUsers, person.id])] });
    }} />}
    {tab === "users" && !picker && <>
      <ul data-feishu-id-list="user" className="max-h-72 overflow-y-auto divide-y divide-hairline">{visible.map(id => {
        const person = people.get(id);
        const admin = config.administrators?.includes(id);
        const allowed = config.allowedUsers.includes(id);
        const pending = allowed && !saved.includes(id);
        const grant = grants.get(id);
        const deadline = admin ? undefined : grant?.expiresAt;
        const expired = grant?.state === "lapsed" || (deadline !== undefined && deadline <= Date.now());
        const status = admin ? t("feishu.admins") : pending ? t("feishu.pendingSave") : expired ? t("feishu.request.lapsed")
          : deadline ? remainingAccess(deadline) : t("feishu.duration.permanent");
        return <li key={id} data-feishu-id={id} className="flex min-w-0 flex-col gap-2 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-2" aria-expanded={expanded === id} onClick={() => setExpanded(expanded === id ? undefined : id)}>
              {identity(id)}
              <span className={deadline && deadline - Date.now() <= 86400000 ? "text-[12px] text-danger" : "text-[12px] text-ink-secondary"}>{status}</span>
              <ChevronDown size={14} className={expanded === id ? "rotate-180" : ""} aria-hidden="true" />
            </button>
          </div>
          {expanded === id && <>
            {deadline && <span className="text-[12px] text-ink-secondary">{t("feishu.until", { date: new Date(deadline).toLocaleString() })}</span>}
            {!admin && !pending && <AccessTerm key={grant?.id ?? id} initial={duration} disabled={busy} action={expired ? "reauthorize" : deadline ? "extend" : "setTerm"} save={value => void mutate("grant", { id, duration: value })} />}
            <span className="break-all font-mono text-[12px] text-ink-secondary" dir="ltr">open_id · {id}</span>
            <div className="flex flex-wrap items-center gap-2">
              <input className="h-8 min-w-0 flex-auto rounded-lg bg-inset px-2 text-[12px]" aria-label={t("feishu.remarkFor", { name: name(id) })} maxLength={100} placeholder={t("feishu.remark")} value={remarks[id] ?? person?.remark ?? ""} onChange={event => setRemarks(current => ({ ...current, [id]: event.target.value }))} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
              <button type="button" className="ui-button ui-button-sm" disabled={busy || remarks[id] === undefined || remarks[id] === (person?.remark ?? "")} onClick={() => void mutate("remark", { id, remark: remarks[id] })}>{t("feishu.saveRemark")}</button>
              <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void run(async () => { const profile = await api(base + "profile?" + new URLSearchParams({ id })) as FeishuPerson;
                setMissingScope(false);
                setMissingFields(current => profile.name ? current.filter(item => item !== id) : [...new Set([...current, id])]);
                await refresh(); })}>{t("feishu.refreshProfile")}</button>
              {!admin && <button type="button" className="ui-button ui-button-sm" disabled={busy || (config.administrators?.length ?? 0) >= 20}
                onClick={() => onChange({ ...config, administrators: [...(config.administrators ?? []), id] })}>{t("feishu.setAdmin")}</button>}
              {allowed && !admin && <button type="button" className="ui-button ui-button-sm text-danger" disabled={busy} onClick={() => pending ? onChange({ ...config, allowedUsers: config.allowedUsers.filter(item => item !== id) }) : void mutate("revoke", { id })}>{t("feishu.revoke")}</button>}
            </div>
          </>}
        </li>;
      })}</ul>
    </>}
    {tab !== "users" && <ul className="max-h-72 overflow-y-auto divide-y divide-hairline">{requests.map(request => <li key={request.id} className="flex flex-wrap items-center gap-2 py-2 text-[12px]">
      <div className="min-w-0 flex-auto">
        <button type="button" className="flex w-full min-w-0 items-center gap-2" aria-expanded={expanded === request.id} onClick={() => setExpanded(expanded === request.id ? undefined : request.id)}>
          {identity(request.userId)}<ChevronDown size={14} aria-hidden="true" />
        </button>
        {expanded === request.id && <p className="break-all font-mono text-ink-secondary">open_id · {request.userId}</p>}
        <p className="text-ink-secondary">{request.renewal && t("feishu.renewal") + " · "}{t(`feishu.request.${request.state}`)} · {new Date(request.at).toLocaleString()}</p>
        {request.expiresAt && <p className="text-ink-secondary">{t("feishu.until", { date: new Date(request.expiresAt).toLocaleString() })}</p>}
        {request.decidedBy && <p className="text-ink-secondary">{request.decidedBy.startsWith("ou_") ? name(request.decidedBy) : t("feishu.workspaceAdmin")} · {new Date(request.decidedAt!).toLocaleString()}</p>}
      </div>
      {request.state === "pending" && <><AccessTerm initial={duration} disabled={busy} action="approve" save={value => void mutate("decision", { id: request.id, decision: "approved", duration: value })} /><button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void mutate("decision", { id: request.id, decision: "rejected" })}>{t("feishu.reject")}</button></>}
    </li>)}</ul>}
    {!picker && !busy && ready && !(tab === "users" ? visible : requests).length && <p className="text-[12px] text-ink-secondary">{t(query ? "feishu.noMatches" : tab === "users" ? "feishu.noPeople" : "feishu.noRequests")}</p>}
    {!picker && (missingScope || incomplete.length > 0) && <p role="status" className="break-words text-[12px] text-ink-secondary">
      {t(missingScope ? "feishu.contactScopeHelp" : incomplete.some(id => missingFields.includes(id)) ? "feishu.contactFieldsHelp" : "feishu.profileHelp")}
    </p>}
    {busy && <p role="status" className="text-[12px] text-ink-secondary">{t("feishu.loading")}</p>}
    {error && <p role="alert" className="text-[12px] text-danger">{t("feishu.peopleError")}</p>}
  </div>;
}
