// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadLocale, setLocale } from "@/lib/i18n";
import type { FeishuConnectionStatus } from "../../shared/feishu";

const fixture = vi.hoisted(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { api: vi.fn() };
});
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ state: { bots: [{ id: "bot-1", name: "MausBot", color: "blue" }] } }) }));
import { FeishuCard } from "./FeishuCard";

let host: HTMLDivElement;
let root: Root;
let status: FeishuConnectionStatus;
let refuse = false;
const configuration = { appId: "cli_0123456789abcdef", botId: "bot-1", domain: "feishu" as const, allowedUsers: ["ou_owner"], allowedChats: [] };
const settled = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const button = (label: string) => [...host.querySelectorAll("button")].find(element => element.textContent?.trim() === label || element.getAttribute("aria-label") === label)!;
const input = (name: string) => [...host.querySelectorAll<HTMLInputElement>("input")].find(element => element.getAttribute("aria-label")?.includes(name))
  ?? [...host.querySelectorAll("label")].find(element => element.textContent?.includes(name))!.querySelector<HTMLInputElement>("input")!;
const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const prototype = element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
};
async function mount(initial: FeishuConnectionStatus = { state: "not-connected", saved: false, configuration: null }) {
  status = initial;
  await act(async () => root.render(createElement(FeishuCard)));
  await settled();
}
beforeEach(() => {
  setLocale("en"); refuse = false;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  fixture.api.mockReset().mockImplementation(async (_path: string, options?: RequestInit) => {
    if (_path.endsWith("/people")) return { allowedUsers: status.configuration?.allowedUsers ?? [], people: [], requests: [] };
    if (options?.method === "PUT" || options?.method === "POST") {
      if (refuse) throw Object.assign(new Error("private vendor details"), { body: { code: "connection" } });
      const saved = JSON.parse(String(options.body));
      delete saved.appSecret;
      status = { state: "connected", saved: true, configuration: saved };
    }
    if (options?.method === "DELETE") status = { state: "not-connected", saved: false, configuration: null };
    return { state: status.state, connections: status.configuration ? [{ id: "first", state: status.state, configuration: status.configuration }] : [] };
  });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setLocale("en"); });

it("saves, restores and clears a custom file download folder", async () => {
  await mount({ state: "connected", saved: true, configuration });
  const edit = async () => {
    await act(async () => button("Feishu options").click());
    await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  };
  await edit();
  await act(async () => type(input("File download folder"), " ~/download "));
  await act(async () => button("Save and connect").click());
  expect(status.configuration?.downloadDirectory).toBe("~/download");
  await edit();
  expect(input("File download folder").value).toBe("~/download");
  await act(async () => type(input("File download folder"), " "));
  await act(async () => button("Save and connect").click());
  expect(status.configuration?.downloadDirectory).toBeUndefined();
});

it("offers a Feishu connection and opens labelled setup fields", async () => {
  await mount();
  expect(host.textContent).toContain("Feishu / Lark");
  expect(host.querySelector("input")).toBeNull();
  await act(async () => button("Connect Feishu").click());
  expect(input("App secret").type).toBe("password");
  expect(host.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("Feishu");
  expect(host.querySelector('[aria-controls][aria-expanded="true"]')?.textContent).toContain("App credentials");
  expect(host.textContent).toContain("Approvals stay in OpenMausBot");
});

it("folds saved credentials, masks the ID, and requires a fresh secret when switching platforms", async () => {
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  const disclosure = host.querySelector<HTMLButtonElement>("form button[aria-controls]")!;
  const fields = document.getElementById(disclosure.getAttribute("aria-controls")!)!;
  expect(fields.hidden).toBe(true);
  expect(disclosure.textContent).toContain("cli_0123••••cdef");
  expect(disclosure.textContent).not.toContain(configuration.appId);
  await act(async () => disclosure.click());
  expect(fields.hidden).toBe(false);
  await act(async () => button("Lark").click());
  expect(fields.querySelector("a")?.href).toBe("https://open.larksuite.com/app");
  expect(input("App secret").required).toBe(true);
  expect(button("Save and connect").disabled).toBe(true);
  await act(async () => button("Feishu").click());
  expect(input("App secret").required).toBe(false);
  expect(button("Save and connect").disabled).toBe(false);
});

it("submits the selected bot and parsed allowlists, then clears the secret", async () => {
  await mount(); await act(async () => button("Connect Feishu").click());
  await act(async () => {
    type(input("App ID"), configuration.appId); type(input("App secret"), "private-test-secret");
    type(input("Allowed user"), "ou_owner，ou_owner;ou_other；ou_third、ou_fourth"); type(input("Allowed group"), "oc_group");
  });
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settled();
  const request = fixture.api.mock.calls.find(([, options]) => options?.method === "POST")![1];
  expect(JSON.parse(request.body)).toEqual({ ...configuration, appSecret: "private-test-secret", allowedUsers: ["ou_owner", "ou_other", "ou_third", "ou_fourth"], allowedChats: ["oc_group"], groupAccessByChat: { oc_group: "allowlist" } });
  expect(host.textContent).toContain("Messages go to MausBot");
  expect(host.querySelector("form")).toBeNull();
  expect(host.innerHTML).not.toContain("private-test-secret");
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  expect([...host.querySelectorAll('[data-feishu-id-list="user"] [data-feishu-id]')].map(element => element.getAttribute("data-feishu-id")))
    .toEqual(["ou_owner", "ou_other", "ou_third", "ou_fourth"]);
  expect(input("Allowed user").value).toBe("");
});

it("saves and restores independent access switches for two groups without private users", async () => {
  await mount(); await act(async () => button("Connect Feishu").click());
  await act(async () => {
    type(input("App ID"), configuration.appId); type(input("App secret"), "private-test-secret");
    type(input("Allowed group"), "oc_group，oc_second");
  });
  await act(async () => button("Add group").click());
  expect(button("Save and connect").disabled).toBe(false);
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(button("Save and connect").disabled).toBe(false);
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settled();
  const request = fixture.api.mock.calls.find(([, options]) => options?.method === "POST")![1];
  expect(JSON.parse(request.body)).toMatchObject({ groupAccessByChat: { oc_group: "everyone", oc_second: "allowlist" }, allowedUsers: [], allowedChats: ["oc_group", "oc_second"] });
  expect(JSON.parse(request.body).groupAccess).toBeUndefined();
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector('[data-feishu-id="oc_second"] [role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(button("Save and connect").disabled).toBe(true);
});

it("adds IDs with Enter, deduplicates them, rejects invalid IDs and removes tags", async () => {
  await mount(); await act(async () => button("Connect Feishu").click());
  await act(async () => type(input("Allowed user"), "ou_owner，ou_owner;ou_other"));
  await act(async () => input("Allowed user").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(host.querySelectorAll('[data-feishu-id-list="user"] [data-feishu-id]')).toHaveLength(2);
  expect(input("Allowed user").value).toBe("");
  await act(async () => type(input("Allowed user"), "invalid-id"));
  await act(async () => button("Add user").click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("beginning with ou_");
  expect(host.querySelectorAll('[data-feishu-id-list="user"] [data-feishu-id]')).toHaveLength(2);
  await act(async () => button("Remove ou_other").click());
  expect(host.querySelectorAll('[data-feishu-id-list="user"] [data-feishu-id]')).toHaveLength(1);
});

it("preserves configured group modes on edit and gives newly added groups allowlist access", async () => {
  await mount({ state: "connected", saved: true, configuration: { ...configuration, groupAccess: "everyone", allowedChats: ["oc_first", "oc_second"] } });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  expect([...host.querySelectorAll('[role="switch"]')].map(element => element.getAttribute("aria-checked"))).toEqual(["true", "true"]);
  await act(async () => type(input("Allowed group"), "oc_new"));
  await act(async () => button("Add group").click());
  expect(host.querySelector('[data-feishu-id="oc_new"] [role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  await act(async () => button("Remove oc_second").click());
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settled();
  const request = fixture.api.mock.calls.find(([, options]) => options?.method === "PUT")![1];
  expect(JSON.parse(request.body)).toMatchObject({ allowedChats: ["oc_first", "oc_new"], groupAccessByChat: { oc_first: "everyone", oc_new: "allowlist" } });
  expect(JSON.parse(request.body).groupAccess).toBeUndefined();
});

it("shows a plain retryable error and keeps the setup form after refused credentials", async () => {
  await mount(); await act(async () => button("Connect Feishu").click());
  await act(async () => { type(input("App ID"), configuration.appId); type(input("App secret"), "wrong-key"); type(input("Allowed user"), "ou_owner"); });
  refuse = true;
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t connect to Feishu");
  expect(host.textContent).not.toContain("private vendor details");
  expect(button("Save and connect").disabled).toBe(false);
});

it("shows a saved-secret placeholder without sending it, and requires a new secret for another app", async () => {
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  const secret = input("App secret");
  expect(secret.value).toBe("");
  expect(secret.placeholder).toBe("****************");
  expect(secret.required).toBe(false);
  expect(host.textContent).toContain("Saved. Leave empty to keep it");
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settled();
  const request = fixture.api.mock.calls.find(([, options]) => options?.method === "PUT")![1];
  expect(JSON.parse(request.body).appSecret).toBeUndefined();
  expect(request.body).not.toContain("****************");
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  await act(async () => type(input("App ID"), "cli_fedcba9876543210"));
  expect(input("App secret").placeholder).toBe("");
  expect(input("App secret").required).toBe(true);
  expect(button("Save and connect").disabled).toBe(true);
  await act(async () => type(input("App secret"), "replacement-secret"));
  expect(button("Save and connect").disabled).toBe(false);
});

it("disconnects a saved connection through its own menu", async () => {
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="disconnect"]')!.click());
  await settled();
  expect(fixture.api).toHaveBeenCalledWith("/api/feishu/connections/first", { method: "DELETE" });
  expect(button("Connect Feishu")).toBeTruthy();
});

it("renders the Chinese entry and explains unsupported workspaces without a Connect action", async () => {
  await loadLocale("zh");
  await mount({ state: "blocked", saved: false, configuration: null });
  expect(host.textContent).toContain("飞书 / Lark");
  expect(host.textContent).toContain("个人桌面及自托管工作区");
  expect(host.querySelector("form")).toBeNull();
});

it("shows mixed connection states and targets only the chosen app when editing or disconnecting", async () => {
  const first = { id: "first", state: "error", configuration: { ...configuration, displayName: "First" } };
  const second = { id: "second", state: "connected", configuration: { ...configuration, appId: "cli_fedcba9876543210", displayName: "Second", allowedUsers: ["ou_second"] } };
  const onConnection = vi.fn();
  fixture.api.mockImplementation(async (path: string) => path.endsWith("/people") ? { allowedUsers: second.configuration.allowedUsers, people: [], requests: [] } : { state: "connected", connections: [first, second] });
  await act(async () => root.render(createElement(FeishuCard, { onConnection })));
  await settled();
  expect(onConnection).toHaveBeenLastCalledWith(true);
  expect(host.textContent).toContain("1 of 2 connected");
  expect(host.textContent).not.toContain(configuration.appId);
  expect(host.querySelector('[data-feishu-connection="first"]')?.textContent).toContain("Disconnected");
  const openMenu = async () => act(async () => button("Options for Second (cli_fedc••••3210)").click());
  await openMenu();
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  expect(input("App ID").value).toBe(second.configuration.appId);
  expect(host.querySelector('[data-feishu-id="ou_second"]')).toBeTruthy();
  expect(host.querySelector('[data-feishu-id="ou_owner"]')).toBeNull();
  await act(async () => button("Save and connect").click());
  expect(fixture.api).toHaveBeenCalledWith("/api/feishu/connections/second", expect.objectContaining({ method: "PUT" }));
  await openMenu();
  fixture.api.mockResolvedValue({ state: "error", connections: [first] });
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="disconnect"]')!.click());
  expect(fixture.api).toHaveBeenCalledWith("/api/feishu/connections/second", { method: "DELETE" });
  expect(onConnection).toHaveBeenLastCalledWith(false);
  expect(host.querySelectorAll("[data-feishu-connection]")).toHaveLength(1);
  expect(button("Reconnect Feishu")).toBeTruthy();
});

it("uses local notes when contacts are unavailable and reveals IDs only on expansion", async () => {
  const original = fixture.api.getMockImplementation()!;
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path.endsWith("/people")) return { allowedUsers: status.configuration?.allowedUsers ?? [], people: [{ id: "ou_owner", remark: "Night shift" }, { id: "ou_directory", name: "Directory only" }], requests: [] };
    if (path.includes("/profile?")) throw new Error("Contacts unavailable");
    return original(path, options);
  });
  await mount({ state: "connected", saved: true, configuration: { ...configuration, allowedUsers: ["ou_owner", "ou_other"] } });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  await settled();
  const people = host.querySelector("[data-feishu-people]")!;
  expect(people.textContent).toContain("Night shift");
  expect(people.textContent).toContain("Name unavailable");
  expect(people.textContent).toContain("Check contact permissions");
  expect(people.textContent).not.toContain("ou_owner");
  expect(people.textContent).not.toContain("Directory only");
  await act(async () => people.querySelector<HTMLButtonElement>('[data-feishu-id="ou_owner"] button')!.click());
  expect(people.textContent).toContain("ou_owner");
  expect(people.textContent).not.toContain("ou_other");
});

it.each(["denied", "empty"])("explains a %s contact lookup with app identity permissions", async mode => {
  const original = fixture.api.getMockImplementation()!;
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    if (!path.includes("/profile?")) return original(path, options);
    if (mode === "denied") throw Object.assign(new Error("Denied"), { body: { code: "contact_permission" } });
    return { id: "ou_owner" };
  });
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  await settled();
  const people = host.querySelector("[data-feishu-people]")!;
  expect(people.textContent).toContain("contact:user.base:readonly");
  expect(people.textContent).toContain(mode === "denied" ? "99991672" : "returned no name");
});

it("finds a person beyond 25 departments and a second page with a single query", async () => {
  const original = fixture.api.getMockImplementation()!;
  const pages: string[] = [];
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    const url = new URL(path, "http://fixture");
    const department = url.searchParams.get("department");
    if (url.pathname.endsWith("/departments")) {
      return { departments: department === "0" ? Array.from({ length: 30 }, (_, i) => ({ open_department_id: "od_" + i, name: "Team " + i })) : [] };
    }
    if (url.pathname.endsWith("/directory")) {
      const token = url.searchParams.get("pageToken");
      pages.push(department + "/" + token);
      if (department === "od_29") return token ? { people: [{ id: "ou_last", name: "Last Person" }] } : { people: [], hasMore: true, pageToken: "second" };
      return { people: [] };
    }
    return original(path, options);
  });
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  vi.useFakeTimers();
  try {
    await act(async () => button("Add from directory").click());
    await act(async () => type(input("Search directory"), "Last Person"));
    for (let n = 0; n < 40; n++) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(pages).toContain("od_29/second");
    expect(host.querySelector("[data-feishu-directory]")?.textContent).toContain("Last Person");
    expect(host.querySelector("[data-feishu-directory]")?.textContent).toContain("Team 29");
    await act(async () => type(input("Search directory"), "absent"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(host.querySelector("[data-feishu-directory]")?.textContent).toContain("No matching people");
    expect(pages).toHaveLength(32);
  } finally { vi.useRealTimers(); }
});

it("retries a temporary directory failure and stops on a repeated page token", async () => {
  const original = fixture.api.getMockImplementation()!;
  const tokens: string[] = [];
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    const url = new URL(path, "http://fixture");
    if (url.pathname.endsWith("/departments")) return { departments: [] };
    if (!url.pathname.endsWith("/directory")) return original(path, options);
    const token = url.searchParams.get("pageToken") ?? "";
    tokens.push(token);
    if (tokens.length === 1) throw new Error("Temporary disconnect");
    return { people: [{ id: "ou_found", name: "Found Person" }], hasMore: true, pageToken: "same" };
  });
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  vi.useFakeTimers();
  try {
    await act(async () => button("Add from directory").click());
    await act(async () => type(input("Search directory"), "Found"));
    for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(tokens).toEqual(["", "", "same"]);
    expect(host.querySelector("[data-feishu-directory]")?.textContent).toContain("Found Person");
    expect(host.querySelector("[data-feishu-directory] [role=alert]")).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("syncs external approvals and revocations without dropping unsaved people", async () => {
  const original = fixture.api.getMockImplementation()!;
  let allowedUsers = ["ou_owner"];
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path.endsWith("/people")) return { allowedUsers, people: [{ id: "ou_guest", name: "New colleague" }], requests: [] };
    return original(path, options);
  });
  await mount({ state: "connected", saved: true, configuration });
  await act(async () => button("Feishu options").click());
  vi.useFakeTimers();
  try {
    await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
    await act(async () => type(input("Allowed user"), "ou_draft"));
    await act(async () => button("Add user").click());
    const row = () => host.querySelector('[data-feishu-id="ou_guest"]');
    expect(row()).toBeNull();
    allowedUsers = ["ou_owner", "ou_guest"];
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(row()?.textContent).toContain("New colleague");
    expect(row()?.textContent).not.toContain("Unsaved");
    allowedUsers = ["ou_owner"];
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(row()).toBeNull();
    expect(host.querySelector('[data-feishu-id="ou_draft"]')?.textContent).toContain("Unsaved");
  } finally { vi.useRealTimers(); }
});

it("shows remaining access and applies the selected connection's renewal term immediately", async () => {
  const original = fixture.api.getMockImplementation()!;
  const now = Date.now();
  const people = {
    allowedUsers: ["ou_owner"],
    people: [{ id: "ou_owner", name: "Eve" }, { id: "ou_past", name: "Sam" }, { id: "ou_admin", name: "Admin" }],
    requests: [
      { id: "active", userId: "ou_owner", state: "approved", at: now, expiresAt: now + 3600000 },
      { id: "expired", userId: "ou_past", state: "lapsed", at: now - 5000, expiresAt: now - 1000 },
    ],
  };
  fixture.api.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path.endsWith("/people") || path.endsWith("/grant")) return people;
    return original(path, options);
  });
  await mount({ state: "connected", saved: true, configuration: { ...configuration, administrators: ["ou_admin"], accessPolicy: "approval", defaultDuration: "30d" } });
  await act(async () => button("Feishu options").click());
  await act(async () => document.querySelector<HTMLElement>('[data-menu-key="edit"]')!.click());
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-feishu-id="${id}"]`)!;
  expect(row("ou_owner").textContent).toContain("min left");
  expect(row("ou_past").textContent).toContain("Access expired");
  await act(async () => row("ou_owner").querySelector("button")!.click());
  await act(async () => button("Extend access").click());
  expect(fixture.api.mock.calls.find(([path]) => path.endsWith("/grant"))?.[1]?.body).toBe(JSON.stringify({ id: "ou_owner", duration: "30d" }));
  await act(async () => row("ou_past").querySelector("button")!.click());
  expect(button("Grant again")).toBeTruthy();
});
