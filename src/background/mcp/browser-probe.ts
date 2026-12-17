import type { SessionMetadata } from "../../shared/session/session-store.js";
import { isActiveSessionRuntimeStatus } from "../../shared/session/session-runtime-status.js";
import { getEffectiveTabUrl } from "../../shared/tab-utils.js";
import type { BlockedDebuggerTab } from "../tools/cdp-runtime.js";
import { getOwnedTabIds } from "../session/tabs.js";

export interface BrowserProbeBlockedTab {
  tabId: number;
  sessionId: string;
  reason: "javascript_dialog" | "main_thread_blocked";
  dialogType?: string;
  message?: string;
  url?: string;
  blockedAt: number;
  blockedSeconds: number;
}

export interface BrowserProbeSnapshot {
  reportedAt: number;
  openTabs: number;
  ownedTabs: number;
  debuggerAttachedTabs: number;
  activeDriveSessions: number;
  totalDriveSessions: number;
  activeTasks: number;
  waitingUserTasks: number;
  blockedTabCount: number;
  blockedTabs: BrowserProbeBlockedTab[];
}

export function createBrowserProbeCollector({
  queryTabs = async () => [] as chrome.tabs.Tab[],
  listMetadata = async () => ({}) as Record<string, SessionMetadata>,
  runtimeEntries = () => [] as [string, Record<string, unknown>][],
  isDriveBusy = () => false,
  findTabOwner = () => null as { sessionId: string; url?: string } | null,
  getDebuggerSnapshot = () => ({ attachedTabs: 0, blockedTabs: [] as BlockedDebuggerTab[] }),
  pingTab = async (tabId: number) => {
    if (!globalThis.chrome?.scripting?.executeScript) return true;
    await globalThis.chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      injectImmediately: true,
      func: () => true,
    });
    return true;
  },
  pingTimeoutMs = 400,
  now = () => Date.now(),
}: {
  queryTabs?(): Promise<chrome.tabs.Tab[]>;
  listMetadata?(): Promise<Record<string, SessionMetadata>>;
  runtimeEntries?(): [string, Record<string, unknown>][];
  isDriveBusy?(sessionId: string): boolean;
  findTabOwner?(tabId: number): { sessionId: string; url?: string } | null;
  getDebuggerSnapshot?(): { attachedTabs: number; blockedTabs: BlockedDebuggerTab[] };
  pingTab?(tabId: number): Promise<unknown>;
  pingTimeoutMs?: number;
  now?(): number;
} = {}) {
  const pendingPings = new Map<number, { startedAt: number; settled: Promise<boolean> }>();

  return async function collectBrowserProbe(): Promise<BrowserProbeSnapshot> {
    const timestamp = now();
    const [tabs, metadata] = await Promise.all([
      Promise.resolve().then(queryTabs).catch(() => [] as chrome.tabs.Tab[]),
      Promise.resolve().then(listMetadata).catch(() => ({}) as Record<string, SessionMetadata>),
    ]);
    const liveTabById = new Map<number, chrome.tabs.Tab>();
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      const id = Number(tab?.id);
      if (Number.isInteger(id) && id > 0) liveTabById.set(id, tab);
    }
    for (const tabId of pendingPings.keys()) {
      if (liveTabById.size && !liveTabById.has(tabId)) pendingPings.delete(tabId);
    }

    const busySessions = new Set<string>();
    let totalDriveSessions = 0;
    let activeDriveSessions = 0;
    for (const [id, session] of Object.entries(metadata || {})) {
      if (session?.source !== "external-drive" || session.driveRetentionPending === true) continue;
      totalDriveSessions++;
      if (isDriveBusy(id)) {
        activeDriveSessions++;
        busySessions.add(id);
      }
    }

    const ownedTabSet = new Set<number>();
    const busyTabOwners = new Map<number, string>();
    let activeTasks = 0;
    let waitingUserTasks = 0;
    for (const [sessionId, runtime] of runtimeEntries()) {
      const meta = metadata?.[sessionId];
      let sessionBusy = busySessions.has(sessionId);
      if (meta?.source === "external-drive") {
        if (!totalDriveSessions && isDriveBusy(sessionId)) {
          activeDriveSessions++;
          sessionBusy = true;
        }
      } else {
        const status = String(runtime?.status || "");
        if (Boolean(runtime?.waitId) || status === "waiting_user" || status === "paused") {
          waitingUserTasks++;
        } else if (isActiveSessionRuntimeStatus(status) && runtime?.running !== false) {
          activeTasks++;
          sessionBusy = true;
        }
      }
      for (const tabId of getOwnedTabIds(runtime)) {
        if (!liveTabById.size || liveTabById.has(tabId)) {
          ownedTabSet.add(tabId);
          if (sessionBusy) busyTabOwners.set(tabId, sessionId);
        }
      }
    }
    const pendingTabUrls = new Map<number, string>();
    for (const tabId of liveTabById.keys()) {
      if (busyTabOwners.has(tabId)) continue;
      const owner = findTabOwner(tabId);
      const ownerId = owner?.sessionId || "";
      if (!ownerId) continue;
      ownedTabSet.add(tabId);
      if (owner?.url) pendingTabUrls.set(tabId, owner.url);
      if (busySessions.has(ownerId) || isDriveBusy(ownerId)) busyTabOwners.set(tabId, ownerId);
    }

    const debuggerSnapshot = getDebuggerSnapshot();
    const blockedTabs: BrowserProbeBlockedTab[] = [];
    const recordedTabIds = new Set<number>();
    for (const entry of debuggerSnapshot.blockedTabs || []) {
      if (liveTabById.size && !liveTabById.has(entry.tabId)) continue;
      const tab = liveTabById.get(entry.tabId);
      const owner = entry.sessionId ? null : findTabOwner(entry.tabId);
      const sessionId = entry.sessionId || owner?.sessionId || "";
      const url = entry.url || (tab ? getEffectiveTabUrl(tab) : "") || owner?.url || "";
      const blockedSeconds = Math.max(0, Math.round(((timestamp - entry.blockedAt) / 1000) * 1000) / 1000);
      recordedTabIds.add(entry.tabId);
      blockedTabs.push({
        tabId: entry.tabId,
        sessionId,
        reason: entry.reason,
        ...(entry.dialogType ? { dialogType: entry.dialogType } : {}),
        ...(entry.message ? { message: entry.message } : {}),
        ...(url ? { url: url.slice(0, 500) } : {}),
        blockedAt: entry.blockedAt,
        blockedSeconds,
      });
    }

    // Detect pre-CDP onload dialogs / main-thread freezes on web tabs of currently busy sessions.
    const candidates: Array<{ tabId: number; sessionId: string; url: string }> = [];
    for (const [tabId, sessionId] of busyTabOwners) {
      if (recordedTabIds.has(tabId)) continue;
      const tab = liveTabById.get(tabId);
      const rawTabUrl = tab ? getEffectiveTabUrl(tab) : "";
      const effectiveUrl = /^https?:|^file:/i.test(rawTabUrl) ? rawTabUrl : (pendingTabUrls.get(tabId) || "");
      if (!/^https?:|^file:/i.test(effectiveUrl)) continue;
      candidates.push({ tabId, sessionId, url: effectiveUrl });
    }
    if (candidates.length) {
      await Promise.all(candidates.map(async ({ tabId, sessionId, url }) => {
        let pending = pendingPings.get(tabId);
        if (!pending) {
          const startedAt = now();
          const entry = {
            startedAt,
            settled: Promise.resolve().then(() => pingTab(tabId)).then(() => true, () => true).finally(() => {
              if (pendingPings.get(tabId) === entry) pendingPings.delete(tabId);
            }),
          };
          pendingPings.set(tabId, entry);
          pending = entry;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const responsive = await Promise.race([
          pending.settled,
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), Math.max(50, pingTimeoutMs));
            (timer as unknown as { unref?: () => void }).unref?.();
          }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (!responsive) {
          const currentNow = now();
          blockedTabs.push({
            tabId,
            sessionId,
            reason: "main_thread_blocked",
            url: url.slice(0, 500),
            blockedAt: pending.startedAt,
            blockedSeconds: Math.max(0, Math.round(((currentNow - pending.startedAt) / 1000) * 1000) / 1000),
          });
        }
      }));
    }

    return {
      reportedAt: now(),
      openTabs: liveTabById.size,
      ownedTabs: ownedTabSet.size,
      debuggerAttachedTabs: Math.max(0, Number(debuggerSnapshot.attachedTabs) || 0),
      activeDriveSessions,
      totalDriveSessions,
      activeTasks,
      waitingUserTasks,
      blockedTabCount: blockedTabs.length,
      blockedTabs,
    };
  };
}
