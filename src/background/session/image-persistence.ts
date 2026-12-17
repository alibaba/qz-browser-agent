import { SESSIONS_KEY } from "../../shared/session/session-store.js";
import type { StorageAdapter } from "../internal/storage.js";
import { deleteHistoryImages, listHistoryImageKeys } from "../../shared/asset-store.js";
import { collectSessionImageReferences, persistSessionImages } from "../../shared/session/session-image-assets.js";

const DEFERRED_SWEEP_DELAY_MS = 300;
const owners = new WeakMap<StorageAdapter, ReturnType<typeof createOwner>>();

/** Background repositories are the sole writers of persisted Session image references.
 * Writes run concurrently across Sessions; only mark-and-sweep takes an exclusive barrier.
 */
export function sessionImagePersistence(storage: StorageAdapter) {
  let owner = owners.get(storage);
  if (!owner) owners.set(storage, owner = createOwner(storage));
  return owner;
}

function createOwner(storage: StorageAdapter) {
  let barrier: Promise<unknown> = Promise.resolve();
  const active = new Set<Promise<unknown>>();
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledSweepPromise: Promise<unknown> | null = null;
  let scheduledSweepPending = false;
  // prepareConversation can finish before writeActiveConversation starts. Pin its
  // identifiers (not payloads) until Session deletion; persisted history normally
  // references these too. Retaining ambiguous prepared writes is intentional.
  const prepared = new Map<string, Set<string>>();

  function write<T>(operation: () => Promise<T>): Promise<T> {
    const running = barrier.then(operation);
    active.add(running);
    void running.then(() => active.delete(running), () => active.delete(running));
    return running;
  }

  function sweep(deletingSessionId = "") {
    if (sweepTimer) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
    const preceding = [barrier, ...active];
    let release!: () => void;
    barrier = new Promise<void>(resolve => { release = resolve; });
    return Promise.allSettled(preceding).then(async () => {
      // Missing IndexedDB is possible in non-browser hosts. Never infer absence
      // of assets from an unavailable store or a failed storage read.
      if (typeof indexedDB === "undefined") return [];
      const storedKeys = await listHistoryImageKeys();
      if (!storedKeys.length) return [];
      const wanted = new Set(storedKeys);
      const references = new Set<string>();
      for (const ids of prepared.values()) {
        for (const id of ids) {
          if (wanted.has(id)) references.add(id);
        }
      }
      if (references.size < wanted.size) {
        const stored = await storage.get(null);
        if (deletingSessionId && stored[SESSIONS_KEY] && typeof stored[SESSIONS_KEY] === "object") {
          const metadata = { ...stored[SESSIONS_KEY] as Record<string, unknown> };
          delete metadata[deletingSessionId];
          stored[SESSIONS_KEY] = metadata;
        }
        // Mark ALL keys, including records, active/current checkpoints, runtime
        // queues, drafts and unknown future keys. Uncertainty keeps the image.
        collectSessionImageReferences(stored, references, wanted);
      }
      const stale = storedKeys.filter(key => !references.has(key));
      if (!stale.length) return [];
      const deleted = await deleteHistoryImages(stale);
      // Weak holder entries and the bounded string memo must not reuse an ID
      // whose Blob was swept (e.g. a later clone of a deleted Session).
      if (deleted.length) persistSessionImages.clear();
      return deleted;
    }).finally(release);
  }

  function runScheduledSweep() {
    if (scheduledSweepPromise) {
      scheduledSweepPending = true;
      return scheduledSweepPromise;
    }
    const current = sweep("")
      .catch(error => console.warn("[轻舟] deleted Session image cleanup failed", error))
      .finally(() => {
        scheduledSweepPromise = null;
        if (scheduledSweepPending) {
          scheduledSweepPending = false;
          scheduleSweep(0);
        }
      });
    scheduledSweepPromise = current;
    return current;
  }

  function scheduleSweep(delayMs = DEFERRED_SWEEP_DELAY_MS) {
    if (typeof indexedDB === "undefined") return;
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      void runScheduledSweep();
    }, Math.max(0, delayMs));
    (sweepTimer as unknown as { unref?: () => void }).unref?.();
  }

  async function flush() {
    while (sweepTimer || scheduledSweepPromise || scheduledSweepPending) {
      if (sweepTimer) {
        clearTimeout(sweepTimer);
        sweepTimer = null;
        scheduledSweepPending = false;
        await runScheduledSweep();
      } else if (scheduledSweepPromise) {
        await scheduledSweepPromise;
      }
    }
    await Promise.allSettled([barrier, ...active]);
  }

  return {
    write,
    pinPrepared(sessionId: string, snapshot: unknown) {
      let ids = prepared.get(sessionId);
      if (!ids) prepared.set(sessionId, ids = new Set());
      collectSessionImageReferences(snapshot, ids);
    },
    forgetSession(sessionId: string) { prepared.delete(sessionId); },
    sweep,
    scheduleSweep,
    flush,
  };
}
