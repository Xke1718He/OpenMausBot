import { Building2, ChevronRight, UserRound } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { FeishuPerson } from "../../shared/feishu";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";

type Department = { open_department_id: string; name: string };
type Page<T> = { items: T[]; next?: string; seen?: string[]; failed?: boolean; retry?: boolean };
type Branch = { groups: Page<Department>; users: Page<FeishuPerson> };
type Result = { departments?: Department[]; people?: FeishuPerson[]; hasMore: boolean; pageToken?: string };

async function fetchPage<T>(base: string, department: string, field: "departments" | "people", previous: Page<T> | undefined, signal: AbortSignal, manual: boolean): Promise<Page<T>> {
  if (previous && !hasNext(previous) && !(manual && previous.failed)) return previous;
  const params = new URLSearchParams({ department, pageToken: previous?.next ?? "" });
  try {
    const response = await api<Result>(base + (field === "people" ? "directory?" : "departments?") + params, { signal });
    const page = response[field];
    const seen = previous?.seen ?? [];
    if (!Array.isArray(page) || (response.hasMore && (!response.pageToken || seen.includes(response.pageToken)))) {
      return { ...previous, items: previous?.items ?? [], failed: true, retry: false };
    }
    const next = response.hasMore ? response.pageToken : undefined;
    return { items: [...(previous?.items ?? []), ...page as T[]], next, seen: next ? [...seen, next] : undefined };
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    const retry = !previous?.failed && (!status || status === 429 || status >= 500);
    return { ...previous, items: previous?.items ?? [], failed: true, retry };
  }
}

const hasNext = (page: Page<unknown>) => page.failed ? page.retry : Boolean(page.next);
const failed = (branch: Branch) => branch.groups.failed || branch.users.failed;
const more = (branch: Branch) => branch.groups.next || branch.users.next;

export function FeishuDirectory({ base, members, full, onAdd }: {
  base: string;
  members: string[];
  full: boolean;
  onAdd: (person: FeishuPerson) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(["0"]);
  const [branches, setBranches] = useState(new Map<string, Branch>());
  const [requested, setRequested] = useState<string>();
  const [limit, setLimit] = useState(50);
  const term = query.trim().toLowerCase();
  const searching = Boolean(term);
  const paths = useMemo(() => {
    const result = new Map([["0", ""]]);
    for (const [id, path] of result) {
      for (const group of branches.get(id)?.groups.items ?? []) {
        if (!result.has(group.open_department_id)) result.set(group.open_department_id, [path, group.name].filter(Boolean).join(" / "));
      }
    }
    return result;
  }, [branches]);
  const pending = useMemo(() => [...paths.keys()].filter(id => {
    const branch = branches.get(id);
    return !branch || hasNext(branch.groups) || hasNext(branch.users);
  }), [paths, branches]);
  const loading = useMemo(() => {
    if (requested) return [requested];
    if (searching) return pending.slice(0, 3);
    return open.filter(id => !branches.has(id)).slice(0, 1);
  }, [requested, searching, pending, open, branches]);
  useEffect(() => {
    if (!loading.length) return;
    const controller = new AbortController();
    const retrying = loading.some(id => branches.get(id)?.groups.retry || branches.get(id)?.users.retry);
    const timer = setTimeout(async () => {
      const loaded = await Promise.all(loading.map(async id => {
        const previous = branches.get(id);
        const [groups, users] = await Promise.all([
          fetchPage<Department>(base, id, "departments", previous?.groups, controller.signal, Boolean(requested)),
          fetchPage<FeishuPerson>(base, id, "people", previous?.users, controller.signal, Boolean(requested)),
        ]);
        return { id, groups, users };
      }));
      if (controller.signal.aborted) return;
      setBranches(current => {
        const next = new Map(current);
        for (const { id, groups, users } of loaded) next.set(id, { groups, users });
        return next;
      });
      setRequested(undefined);
    }, requested || !searching ? 0 : retrying ? 1000 : 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [base, loading, branches, requested, searching]);

  const renderUser = (person: FeishuPerson, path: string) => {
    const added = members.includes(person.id);
    return <li key={person.id} className="flex min-w-0 items-center gap-2 py-1.5">
      {person.avatar ? <img src={person.avatar} alt="" referrerPolicy="no-referrer" className="size-7 shrink-0 rounded-full" /> : <UserRound size={18} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-ink">{person.name || t("feishu.unavailableName")}</div>
        {path && <div className="truncate text-[12px] text-ink-secondary" title={path}>{path}</div>}
        {!person.name && <details className="text-[12px] text-ink-secondary"><summary>open_id</summary><span className="break-all">{person.id}</span></details>}
      </div>
      {added ? <span className="text-[12px] text-ink-secondary">{t("feishu.inList")}</span> :
        <button type="button" className="ui-button ui-button-sm shrink-0" disabled={full} onClick={() => onAdd(person)}>{t("feishu.addUser")}</button>}
    </li>;
  };
  const loadMore = (id: string, branch: Branch) => <button type="button" className="ui-button ui-button-sm" disabled={Boolean(requested)} onClick={() => setRequested(id)}>
    {t(failed(branch) ? "feishu.retryDirectory" : branch.groups.next ? "feishu.moreDepartments" : "feishu.morePeople")}
  </button>;
  const tree = (id: string, ancestors: string[]): ReactNode => {
    const branch = branches.get(id);
    if (!branch) return <p role="status">{t("feishu.loading")}</p>;
    return <ul className="min-w-0">
      {branch.groups.items.map(({ open_department_id: child, name }) => {
        if (ancestors.includes(child)) return null;
        const expanded = open.includes(child);
        return <li key={child}>
          <button type="button" className="flex w-full items-center gap-2 rounded-lg px-1 py-2 text-start text-[13px] text-ink hover:bg-raised-hover" aria-expanded={expanded}
            onClick={() => setOpen(current => expanded ? current.filter(item => item !== child) : [...current, child])}>
            <ChevronRight size={14} aria-hidden="true" className={expanded ? "rotate-90" : ""} />
            <Building2 size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
            <span className="truncate">{name}</span>
          </button>
          {expanded && <div className={ancestors.length <= 5 ? "ms-2 border-s border-hairline ps-2" : ""}>{tree(child, [...ancestors, child])}</div>}
        </li>;
      })}
      {branch.users.items.map(person => renderUser(person, ""))}
      {failed(branch) && <li role="alert">{t("feishu.partialDirectory")}</li>}
      {loading.includes(id) ? <li role="status">{t("feishu.loading")}</li> : (failed(branch) || more(branch)) ? <li>{loadMore(id, branch)}</li> :
        !branch.users.items.length && !branch.groups.items.length && <li className="py-2">{t("feishu.noPeople")}</li>}
    </ul>;
  };
  const results = new Map<string, { person: FeishuPerson; path: string }>();
  if (term) for (const [id, path] of paths) {
    for (const person of branches.get(id)?.users.items ?? []) {
      if ([person.name, path, person.id].join(" ").toLowerCase().includes(term)) results.set(person.id, { person, path });
    }
  }
  const failure = [...branches].find(([, { groups, users }]) => (groups.failed && !groups.retry) || (users.failed && !users.retry));
  return <div data-feishu-directory className="flex min-w-0 flex-col gap-2">
    <input aria-label={t("feishu.searchPeople")} placeholder={t("feishu.searchPeople")} value={query}
      className="h-8 min-w-0 rounded-lg border border-hairline bg-inset px-2 text-[13px]"
      onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
      onChange={event => { setQuery(event.target.value); setLimit(50); }} />
    <div className="max-h-72 overflow-y-auto text-[12px] text-ink-secondary">
      {!term ? tree("0", ["0"]) : <>
        <ul>{[...results.values()].slice(0, limit).map(({ person, path }) => renderUser(person, path))}</ul>
        {results.size > limit && <button className="ui-button ui-button-sm" type="button" onClick={() => setLimit(limit + 50)}>{t("feishu.morePeople")}</button>}
        {loading.length > 0 ? <p role="status">{t("feishu.searchingDirectory", { count: String(paths.size - pending.length) })}</p> :
          !results.size && !failure && <p>{t("feishu.noMatches")}</p>}
        {failure && <div role="alert">{t("feishu.partialDirectory")} {loadMore(...failure)}</div>}
      </>}
    </div>
    <p className="text-[12px] text-ink-secondary">{t(full ? "feishu.idLimit" : "feishu.directoryHelp")}</p>
  </div>;
}
