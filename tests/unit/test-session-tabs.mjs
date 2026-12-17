import assert from "node:assert/strict";
import {
  createSessionTabs,
  getOwnedTabIds,
  normalizeVisitedTaskSites,
  normalizeWorkingTab,
} from "../../src/background/session/tabs.js";

const runtimes = new Map([
  ["a", { sessionId: "a", ownedTabIds: [1], workingTabId: 1 }],
  ["b", { sessionId: "b", ownedTabIds: [2], workingTabId: 2 }],
  ["child", { sessionId: "child", ownedTabIds: [3], workingTabId: 3 }],
]);
const tabs = new Map([
  [1, webTab(1, "https://a.example/page")],
  [2, webTab(2, "https://b.example/page")],
  [3, webTab(3, "https://child.example/page")],
  [4, webTab(4, "https://free.example/page")],
]);
const broadcasts = [];
const persisted = [];
const removed = [];
const created = [];
let guardrails = {};
let failPersist = false;
let clock = 0;
let nextTabId = 6;
const sessionRecords = {
  a: { id: "a", parentSessionId: "0" },
  b: { id: "b", parentSessionId: "0" },
  child: { id: "child", parentSessionId: "a" },
};

const supervisor = {
  getRuntime(sessionId) {
    return runtimes.get(sessionId) || null;
  },
  setRuntime(sessionId, runtime) {
    runtimes.set(sessionId, runtime);
    return runtime;
  },
  runtimeEntries() {
    return [...runtimes.entries()];
  },
};

const sessionTabs = createSessionTabs({
  supervisor,
  tabsApi: {
    async get(tabId) {
      const tab = tabs.get(Number(tabId));
      if (!tab) throw new Error(`missing tab ${tabId}`);
      return { ...tab };
    },
    async create({ windowId, url, active }) {
      const tab = webTab(nextTabId++, url);
      tab.windowId = windowId;
      tab.active = active;
      tab.status = "loading";
      tabs.set(tab.id, tab);
      created.push({ windowId, url, active, tabId: tab.id });
      return { ...tab };
    },
    async query({ active = false, windowId } = {}) {
      return [...tabs.values()].filter(tab => (!active || tab.active) && (windowId == null || tab.windowId === windowId));
    },
    async update(tabId, patch) {
      const next = { ...tabs.get(Number(tabId)), ...patch };
      tabs.set(Number(tabId), next);
      return { ...next };
    },
    async remove(tabId) {
      tabs.delete(Number(tabId));
      removed.push(Number(tabId));
    },
    async ungroup() {},
  },
  tabGroupsApi: { async get() { return {}; } },
  windowsApi: { async update() {} },
  windowTarget: { async resolveForNewTab() { return 7; } },
  storage: createMemoryStorage(),
  ready: async () => {},
  getSessions: async () => sessionRecords,
  isAutomationSessionFamily: () => false,
  setRuntime(sessionId, patch) {
    const next = { ...(runtimes.get(sessionId) || {}), ...patch };
    if (Object.hasOwn(patch, "ownedTabIds")) {
      next.ownedTabIds = getOwnedTabIds(patch);
      next.sessionTabIds = next.ownedTabIds;
    }
    runtimes.set(sessionId, next);
    return next;
  },
  async persistRuntime(sessionId = "") {
    if (failPersist) throw new Error("runtime persistence failed");
    persisted.push(sessionId);
  },
  broadcast(event) {
    broadcasts.push(event);
  },
  now: () => `t${++clock}`,
  ensureTabGroupForWindow: async tabIds => ({ groupId: 9, tabIds }),
  loadSecurityGuardrails: async () => guardrails,
  logger: { debug() {}, warn() {} },
  normalizeSessionId: value => String(value || "default"),
  rootSessionId: "0",
});

assert.equal(sessionTabs.owns("a", 1), true);
assert.equal(sessionTabs.owns("a", 2), false);
assert.equal(sessionTabs.findOwner(2)?.sessionId, "b");

const foreign = await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 2 });
assert.equal(foreign.ok, false);
assert.equal(foreign.code, "SESSION_TAB_FOREIGN");
assert.equal(runtimes.get("a").workingTabId, 1);

const readOnlyForeign = await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 2, readOnly: true });
assert.equal(readOnlyForeign.ok, true);
assert.equal(readOnlyForeign.readOnlyAccess, true);
assert.equal(readOnlyForeign.ownerSessionId, "b");

const checkOnlyFree = await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 4, checkOnly: true });
assert.equal(checkOnlyFree.claimRequired, true);
assert.equal(sessionTabs.findOwner(4), null);

const claimed = await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 4 });
assert.equal(claimed.claimed, true);
assert.deepEqual(getOwnedTabIds(runtimes.get("a")), [1, 4]);
assert.equal(runtimes.get("a").workingTabId, 4);
assert.equal(runtimes.get("a").visitedTaskSites[0].url, "https://free.example/page");

tabs.set(10, { id: 10, url: "about:blank", title: "", windowId: 1, active: false, pinned: false, groupId: -1 });
tabs.set(11, { id: 11, url: "about:blank", title: "", windowId: 1, active: false, pinned: false, groupId: -1 });
tabs.set(12, { id: 12, url: "chrome://settings", title: "Settings", windowId: 1, active: false, pinned: false, groupId: -1 });
runtimes.set("blank-owner", { sessionId: "blank-owner", ownedTabIds: [10, 12], workingTabId: 10 });

const ordinaryBlank = await sessionTabs.resolveTargetTab({
  sessionId: "blank-owner",
  tabId: 10,
  checkOnly: true,
});
assert.equal(ordinaryBlank.ok, false);
assert.equal(ordinaryBlank.code, "SESSION_TAB_NOT_WEB");

const ownedPreNavigationBlank = await sessionTabs.resolveTargetTab({
  sessionId: "blank-owner",
  tabId: 10,
  checkOnly: true,
  allowPreNavigationBlank: true,
});
assert.equal(ownedPreNavigationBlank.ok, true);
assert.equal(ownedPreNavigationBlank.ownedByCurrentTask, true);

const unownedPreNavigationBlank = await sessionTabs.resolveTargetTab({
  sessionId: "blank-owner",
  tabId: 11,
  checkOnly: true,
  allowPreNavigationBlank: true,
});
assert.equal(unownedPreNavigationBlank.ok, false);
assert.equal(unownedPreNavigationBlank.code, "SESSION_TAB_NOT_WEB");

const foreignPreNavigationBlank = await sessionTabs.resolveTargetTab({
  sessionId: "a",
  tabId: 10,
  checkOnly: true,
  allowPreNavigationBlank: true,
});
assert.equal(foreignPreNavigationBlank.ok, false);

const nonBlankInternalPage = await sessionTabs.resolveTargetTab({
  sessionId: "blank-owner",
  tabId: 12,
  checkOnly: true,
  allowPreNavigationBlank: true,
});
assert.equal(nonBlankInternalPage.ok, false);
assert.equal(nonBlankInternalPage.code, "SESSION_TAB_NOT_WEB");

// Readiness admission is limited to owned loading blanks and never replaces the
// working page. Strict resolution still rejects them before document commit.
const beforeLoadingAdmission = structuredClone(runtimes.get("blank-owner"));
for (const url of ["", "about:blank"]) {
  tabs.set(10, { ...tabs.get(10), url, status: "loading" });
  for (const readOnly of [false, true]) {
    const loading = await sessionTabs.resolveTargetTab({
      sessionId: "blank-owner", tabId: 10, readOnly, allowLoadingBlank: true,
    });
    assert.equal(loading.ok, true);
    assert.equal(loading.ownedByCurrentTask, true);
    assert.deepEqual(runtimes.get("blank-owner"), beforeLoadingAdmission);
    assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId: 10, readOnly })).code, "SESSION_TAB_NOT_WEB");
    assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 10, readOnly, allowLoadingBlank: true })).code, "SESSION_TAB_NOT_WEB");
    tabs.set(11, { ...tabs.get(11), url, status: "loading" });
    assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId: 11, readOnly, allowLoadingBlank: true })).code, "SESSION_TAB_NOT_WEB");
  }
}
tabs.set(10, { ...tabs.get(10), url: "about:blank", status: "complete" });
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId: 10, allowLoadingBlank: true })).code, "SESSION_TAB_NOT_WEB");
tabs.set(12, { ...tabs.get(12), status: "loading" });
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId: 12, allowLoadingBlank: true })).code, "SESSION_TAB_NOT_WEB");

tabs.set(13, {
  id: 13,
  url: "about:blank",
  pendingUrl: "https://pending.example/start",
  title: "",
  windowId: 1,
  active: false,
  pinned: false,
  groupId: -1,
});
await sessionTabs.updateWorkingTab({
  sessionId: "pending-owner",
  tab: { ...tabs.get(13), url: "https://pending.example/start" },
  source: "tool:open_tab:created",
  toolName: "open_tab",
  createdTab: true,
  claim: true,
});
await sessionTabs.syncGroup("pending-owner");
assert.equal(sessionTabs.owns("pending-owner", 13), true, "group reconciliation must retain a tab navigating away from about:blank");
const pendingWorking = await sessionTabs.getWorkingTabContext("pending-owner");
assert.equal(pendingWorking?.id, 13);
assert.equal(pendingWorking?.url, "https://pending.example/start");
const implicitPendingTarget = await sessionTabs.resolveTargetTab({ sessionId: "pending-owner" });
assert.equal(implicitPendingTarget.ok, false, "an omitted target never selects a recent or active tab");
assert.equal(implicitPendingTarget.code, "TAB_REF_REQUIRED");
assert.equal(implicitPendingTarget.tabId, null);
const explicitPendingTarget = await sessionTabs.resolveTargetTab({ sessionId: "pending-owner", tabId: 13 });
assert.equal(explicitPendingTarget.ok, true, "an explicitly selected navigating tab remains usable");
assert.equal(explicitPendingTarget.tabId, 13);

tabs.set(14, {
  id: 14,
  url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?https://example.test/file.pdf",
  title: "file.pdf",
  windowId: 1,
  active: false,
  pinned: false,
  groupId: -1,
});
tabs.set(15, {
  id: 15,
  url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
  title: "PDF",
  windowId: 1,
  active: false,
  pinned: false,
  groupId: -1,
});
runtimes.get("blank-owner").ownedTabIds.push(14, 15);
for (const tabId of [14, 15]) {
  await assert.rejects(sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId, checkOnly: true }),
    { code: "PDF_PAGE_UNSUPPORTED" });
  const tabOnly = await sessionTabs.resolveTargetTab({ sessionId: "blank-owner", tabId, tabOnly: true, checkOnly: true });
  assert.equal(tabOnly.ok, true, "PDF tabs still support navigation and closing");
}
const bareForeignPdf = await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 15, checkOnly: true });
assert.equal(bareForeignPdf.ok, false);
assert.equal(bareForeignPdf.code, "SESSION_TAB_NOT_WEB");

runtimes.delete("blank-owner");
runtimes.delete("pending-owner");
tabs.delete(10);
tabs.delete(11);
tabs.delete(12);
tabs.delete(13);
tabs.delete(14);
tabs.delete(15);

await sessionTabs.handleTabRemoved(4);
assert.equal(runtimes.get("a").workingTabId, null);
assert.deepEqual(getOwnedTabIds(runtimes.get("a")), [1]);
assert.equal(broadcasts.at(-1).action, "working_tab");
assert.equal(persisted.length > 0, true);

tabs.set(400, webTab(400, "https://screen-action.example/page"));
await sessionTabs.updateWorkingTab({
  sessionId: "a",
  tab: tabs.get(400),
  source: "tool:act_on_screen",
  toolName: "act_on_screen",
});
assert.equal(sessionTabs.owns("a", 400), true, "screen actions should claim a mutated tab for the current task");
await sessionTabs.handleTabRemoved(400);

for (const action of ["hover", "double_click", "drag"]) {
  tabs.set(401, webTab(401, "https://element-action.example/page"));
  await sessionTabs.updateWorkingTab({ sessionId: "a", tab: tabs.get(401),
    source: "tool:act_on_element", toolName: "act_on_element", action });
  assert.equal(sessionTabs.owns("a", 401), true, `${action} should claim the page for its task`);
  await sessionTabs.handleTabRemoved(401);
}

tabs.set(5, webTab(5, "https://contended.example/page"));
const contended = await Promise.all([
  sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 5 }),
  sessionTabs.resolveTargetTab({ sessionId: "b", tabId: 5 }),
]);
assert.equal(contended.filter(result => result.ok && result.claimed).length, 1);
assert.equal(contended.filter(result => !result.ok && result.code === "SESSION_TAB_FOREIGN").length, 1);
const contendedOwners = ["a", "b"].filter(sessionId => getOwnedTabIds(runtimes.get(sessionId)).includes(5));
assert.equal(contendedOwners.length, 1, "a contended tab must have exactly one linearized owner");
await sessionTabs.handleTabRemoved(5);

const createdBeforeRestore = created.length;
const restored = await sessionTabs.restoreOwnedTabs({
  sessionId: "imported",
  tabs: [
    { title: "Search", url: "https://restore.example/search?q=work", working: false },
    { title: "Imported workspace", url: "https://restore.example/work#state", working: true },
    { title: "Second copy", url: "https://restore.example/search?q=work", working: false },
  ],
});
assert.equal(restored.restored, true);
assert.equal(restored.restoredCount, 3);
assert.equal(restored.failedCount, 0);
assert.equal(restored.workingTabRestored, true);
assert.ok(restored.tabs.every(tab => tab.url), "restore should finish from created tab ids without waiting for page load");
assert.deepEqual(
  created.slice(createdBeforeRestore).map(item => ({ windowId: item.windowId, url: item.url, active: item.active })),
  [
    { windowId: 7, url: "https://restore.example/search?q=work", active: false },
    { windowId: 7, url: "https://restore.example/work#state", active: false },
    { windowId: 7, url: "https://restore.example/search?q=work", active: false },
  ],
  "all owned tabs, including duplicate URLs, should be reopened as inactive tabs",
);
assert.equal(runtimes.get("imported").workingTabId, restored.tabs[1].id);
assert.deepEqual(getOwnedTabIds(runtimes.get("imported")), restored.tabs.map(tab => tab.id));
assert.equal(runtimes.get("imported").workingUrl, "https://restore.example/work#state");

const createdBeforeCappedRestore = created.length;
const cappedRestore = await sessionTabs.restoreOwnedTabs({
  sessionId: "capped-import",
  tabs: Array.from({ length: 35 }, (_item, index) => ({
    title: `Page ${index + 1}`,
    url: `https://capped.example/page/${index + 1}`,
    working: index === 34,
  })),
});
assert.equal(cappedRestore.restored, true);
assert.equal(cappedRestore.requested, 30);
assert.equal(cappedRestore.restoredCount, 30);
assert.equal(created.length - createdBeforeCappedRestore, 30, "restore must create at most 30 browser tabs");
assert.equal(runtimes.get("capped-import").workingUrl, "https://capped.example/page/35");
await sessionTabs.closeOwnedTabs("capped-import", { source: "test_cleanup" });

const tabCountBeforeBlockedRestore = tabs.size;
guardrails = {
  rules: [{
    id: "block-private",
    action: "block",
    type: "domain",
    value: "blocked.example",
  }],
};
const blockedRestore = await sessionTabs.restoreOwnedTabs({
  sessionId: "blocked-import",
  tabs: [{ title: "Blocked", url: "https://blocked.example/private", working: true }],
});
assert.equal(blockedRestore.restored, false);
assert.equal(blockedRestore.code, "SECURITY_GUARDRAIL_BLOCKED");
assert.equal(tabs.size, tabCountBeforeBlockedRestore);
assert.equal(runtimes.has("blocked-import"), false);

const partialRestore = await sessionTabs.restoreOwnedTabs({
  sessionId: "partial-import",
  tabs: [
    { title: "Blocked working page", url: "https://blocked.example/work", working: true },
    { title: "Safe page", url: "https://safe.example/reference", working: false },
  ],
});
assert.equal(partialRestore.restored, true);
assert.equal(partialRestore.restoredCount, 1);
assert.equal(partialRestore.failedCount, 1);
assert.equal(partialRestore.workingTabRestored, false);
assert.deepEqual(getOwnedTabIds(runtimes.get("partial-import")), [partialRestore.tabs[0].id]);
assert.equal(runtimes.get("partial-import").workingTabId, undefined);

guardrails = {};
failPersist = true;
const tabCountBeforeFailedCommit = tabs.size;
const failedCommit = await sessionTabs.restoreOwnedTabs({
  sessionId: "failed-import",
  tabs: [
    { title: "Rollback one", url: "https://rollback.example/work", working: true },
    { title: "Rollback two", url: "https://rollback.example/reference", working: false },
  ],
});
failPersist = false;
assert.equal(failedCommit.restored, false);
assert.equal(failedCommit.code, "SESSION_OWNED_TABS_RESTORE_FAILED");
assert.equal(tabs.size, tabCountBeforeFailedCommit, "tabs opened before a failed ownership commit must be closed");
assert.equal(runtimes.get("failed-import").workingTabId, null);
assert.deepEqual(getOwnedTabIds(runtimes.get("failed-import")), []);

const rootClose = await sessionTabs.closeOwnedTabsAfterTerminal("a");
assert.deepEqual(rootClose, { closed: [], skipped: true });
const childClose = await sessionTabs.closeOwnedTabsAfterTerminal("child");
assert.equal(childClose.skipped, false);
assert.deepEqual(childClose.closed, [3]);
assert.equal(removed.at(-1), 3);
assert.deepEqual(getOwnedTabIds(runtimes.get("child")), []);

sessionRecords.drive = { id: "drive", source: "external-drive", parentSessionId: "0" };
tabs.set(10, webTab(10, "https://created.example/a"));
tabs.set(11, webTab(11, "https://claimed.example/b"));
tabs.set(12, webTab(12, "https://handoff.example/c"));
runtimes.set("drive", {
  sessionId: "drive",
  ownedTabIds: [10, 11, 12],
  createdTabIds: [10, 12],
  driveHandoffTabIds: [12],
  workingTabId: 11,
});
const driveClose = await sessionTabs.closeOwnedTabs("drive", { source: "test_cleanup" });
assert.deepEqual(driveClose.closed, [10]);
assert.equal(tabs.has(11), true);
assert.equal(tabs.has(12), true);
assert.deepEqual(getOwnedTabIds(runtimes.get("drive")), []);
assert.deepEqual(runtimes.get("drive").createdTabIds, []);
assert.deepEqual(runtimes.get("drive").driveHandoffTabIds, []);

tabs.set(20, webTab(20, "https://kept.example/a"));
tabs.set(21, webTab(21, "https://kept.example/b"));
tabs.set(22, webTab(22, "https://next.example/c"));
runtimes.set("drive-keep", {
  sessionId: "drive-keep",
  ownedTabIds: [20, 21, 22],
  createdTabIds: [20, 21, 22],
  driveHandoffTabIds: [],
  workingTabId: 20,
});
sessionRecords["drive-keep"] = { id: "drive-keep", source: "external-drive", parentSessionId: "0" };
const handed = await sessionTabs.settleStoppedDriveTabs("drive-keep", {
  keepTabs: true,
  source: "stop_session",
  ownedTabIds: [20, 21],
  createdTabIds: [20, 21],
  driveHandoffTabIds: [],
  runIds: ["drive-old"],
});
assert.deepEqual(handed.closed, []);
assert.equal(tabs.has(20), true);
assert.equal(tabs.has(21), true);
assert.equal(tabs.has(22), true);
assert.deepEqual(getOwnedTabIds(runtimes.get("drive-keep")), [22]);
assert.deepEqual(runtimes.get("drive-keep").createdTabIds, [22]);
assert.equal(runtimes.get("drive-keep").workingTabId, null);

for (const id of [23, 24, 25, 26, 27]) tabs.set(id, webTab(id, `https://selective.example/${id}`));
runtimes.set("drive-selective", {
  sessionId: "drive-selective", ownedTabIds: [23, 24, 25, 26, 27], createdTabIds: [23, 24, 25, 27],
  driveHandoffTabIds: [25], tabAliases: { result: 23, intermediate: 24 }, workingTabId: 23,
});
const selective = await sessionTabs.settleStoppedDriveTabs("drive-selective", {
  keepTabIds: [23], ownedTabIds: [23, 24, 25, 26], createdTabIds: [23, 24, 25], driveHandoffTabIds: [25],
});
assert.deepEqual(selective.closed, [24]);
for (const id of [23, 25, 26, 27]) assert.equal(tabs.has(id), true, "selected, handed-back, user, and later-run tabs remain open");
assert.deepEqual(getOwnedTabIds(runtimes.get("drive-selective")), [27]);
assert.deepEqual(runtimes.get("drive-selective").createdTabIds, [27]);
assert.deepEqual(runtimes.get("drive-selective").tabAliases, {}, "kept pages are released from the ended session");

tabs.set(30, webTab(30, "https://old.example/a"));
tabs.set(31, webTab(31, "https://new.example/b"));
runtimes.set("drive-next", {
  sessionId: "drive-next",
  ownedTabIds: [30, 31],
  createdTabIds: [30, 31],
  workingTabId: 31,
});
const closedRound = await sessionTabs.settleStoppedDriveTabs("drive-next", {
  keepTabs: false,
  source: "stop_session",
  ownedTabIds: [30],
  createdTabIds: [30],
  driveHandoffTabIds: [],
  runIds: ["drive-old"],
});
assert.deepEqual(closedRound.closed, [30]);
assert.equal(tabs.has(30), false);
assert.equal(tabs.has(31), true);
assert.deepEqual(runtimes.get("drive-next").createdTabIds, [31]);

tabs.set(40, webTab(40, "https://live.example/a"));
runtimes.set("drive-live", {
  sessionId: "drive-live",
  ownedTabIds: [40],
  createdTabIds: [40],
  workingTabId: 40,
});
const spared = await sessionTabs.settleStoppedDriveTabs("drive-live", {
  keepTabs: false,
  source: "stop_session",
  ownedTabIds: [40],
  createdTabIds: [40],
  driveHandoffTabIds: [],
  runIds: ["drive-old"],
  blocked: () => true,
});
assert.deepEqual(spared, { closed: [], released: false });
assert.equal(tabs.has(40), true);
assert.deepEqual(runtimes.get("drive-live").createdTabIds, [40]);
assert.equal(runtimes.get("drive-live").workingTabId, 40);

tabs.set(45, webTab(45, "https://deleting-drive.example/created"));
tabs.set(46, webTab(46, "https://deleting-drive.example/kept"));
tabs.set(47, webTab(47, "https://deleting-drive.example/user"));
runtimes.set("drive-deleting", {
  sessionId: "drive-deleting",
  ownedTabIds: [45, 46, 47],
  createdTabIds: [45, 46],
  workingTabId: 45,
});
const broadcastsBeforeDelete = broadcasts.length;
const persistedBeforeDelete = persisted.length;
runtimes.delete("drive-deleting");
const settledDeleting = await sessionTabs.settleStoppedDriveTabs("drive-deleting", {
  deleting: true,
  keepTabIds: [46],
  ownedTabIds: [45, 46, 47],
  createdTabIds: [45, 46],
  driveHandoffTabIds: [],
});
assert.deepEqual(settledDeleting.closed, [45]);
assert.equal(tabs.has(45), false);
assert.equal(tabs.has(46), true);
assert.equal(tabs.has(47), true);
assert.equal(runtimes.has("drive-deleting"), false, "deleting tab settlement must not recreate runtime state");
assert.equal(broadcasts.length, broadcastsBeforeDelete);
assert.equal(persisted.length, persistedBeforeDelete);

tabs.set(48, webTab(48, "https://deleting-ui.example/popup"));
sessionRecords["drive-ui-delete"] = { id: "drive-ui-delete", parentSessionId: "0", source: "external-drive" };
runtimes.set("drive-ui-delete", {
  sessionId: "drive-ui-delete",
  ownedTabIds: [48],
  createdTabIds: [],
  workingTabId: 48,
});
const closedDeletingUi = await sessionTabs.closeOwnedTabsAfterTerminal("drive-ui-delete", "delete_session", [48], { deleting: true });
assert.deepEqual(closedDeletingUi.closed, [48]);
assert.equal(tabs.has(48), false);
assert.equal(broadcasts.length, broadcastsBeforeDelete, "deleting closeOwnedTabs must suppress orphan runtime broadcasts");

tabs.set(49, webTab(49, "https://resumed.example/page"));
runtimes.set("resumed-keep", {
  sessionId: "resumed-keep",
  ownedTabIds: [],
  createdTabIds: [],
  driveKeepTabs: true,
  driveKeepTabIds: [46],
  driveRespectHandoff: false,
});
await sessionTabs.updateWorkingTab({ sessionId: "resumed-keep", tab: tabs.get(49), claim: true, createdTab: true });
assert.equal(runtimes.get("resumed-keep").driveKeepTabs, null);
assert.equal(runtimes.get("resumed-keep").driveKeepTabIds, null);
assert.equal(runtimes.get("resumed-keep").driveRespectHandoff, null);

assert.equal(normalizeWorkingTab({ id: 0, url: "https://invalid.example" }), null);
assert.equal(normalizeWorkingTab({ id: 5, url: "chrome://settings" }), null);
assert.deepEqual(
  normalizeVisitedTaskSites([
    { id: 1, url: "https://example.com/a#one" },
    { id: 2, url: "https://example.com/a#two" },
  ]).map(item => item.url),
  ["https://example.com/a"],
);

console.log("session tabs ownership tests passed");

function webTab(id, url) {
  return { id, url, title: `Tab ${id}`, windowId: 1, active: id === 1, pinned: false, groupId: -1 };
}

function createMemoryStorage() {
  const values = {};
  return {
    async get(key) {
      if (typeof key === "string") return { [key]: values[key] };
      return { ...values };
    },
    async set(patch) {
      Object.assign(values, patch);
    },
    async remove(key) {
      delete values[key];
    },
  };
}

// File content needs Chrome's toggle; tab management only needs task ownership.
const localUrl = "file:///tmp/local%20report.html";
tabs.set(80, webTab(80, localUrl));
runtimes.set("local", { sessionId: "local", workingTabId: 80, ownedTabIds: [80] });
let fileAllowed = false;
globalThis.chrome = { extension: { isAllowedFileSchemeAccess: async () => fileAllowed } };
assert.equal(normalizeWorkingTab(tabs.get(80)).url, localUrl);
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "local", tabId: 80 })).code, "FILE_ACCESS_REQUIRED");
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "local", tabId: 80, tabOnly: true })).ok, true);
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 80, tabOnly: true })).code, "SESSION_TAB_FOREIGN");
fileAllowed = true;
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "local", tabId: 80 })).ok, true);
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 80 })).code, "SESSION_TAB_FOREIGN");
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "a", tabId: 80, readOnly: true })).ok, true);
chrome.extension.isAllowedFileSchemeAccess = async () => { throw new Error("unavailable"); };
assert.equal((await sessionTabs.resolveTargetTab({ sessionId: "local", tabId: 80 })).code, "FILE_ACCESS_REQUIRED");
