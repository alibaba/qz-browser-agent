import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { BrowserRegistry, browserName, isBrowserId, sameToken, pairingError } from "./browser-registry.mjs";
import { INSTALL_URL } from "./package-info.mjs";

export const PROTOCOL_VERSION = 1;
const now = () => Date.now() / 1000;
const rounded = value => Math.round(value * 1000) / 1000;
const bounded = (value, fallback, min, max) => Number.isFinite(Number(value))
  ? Math.max(min, Math.min(Number(value), max)) : fallback;

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = String(code || "BRIDGE_TOOL_ERROR").toUpperCase();
    const fields = ["tabRef", "target", "line", "column", "trace",
      ...(this.code === "DOWNLOAD_INTERRUPTED" ? ["downloadId", "filename", "reason"]
        : ["SKILL_NOT_FOUND", "SKILL_NAME_AMBIGUOUS"].includes(this.code) ? ["name"]
          : this.code === "SKILL_RESOURCE_NOT_FOUND" ? ["name", "path"] : [])];
    this.details = Object.fromEntries(fields.filter(key => details?.[key] !== undefined).map(key => [key, details[key]]));
    if (this.code === "SKILL_NAME_AMBIGUOUS" && Array.isArray(details?.candidates)) {
      this.details.candidates = details.candidates.map(({ name, displayName }) => ({ name: String(name || ""), displayName: String(displayName || "") }));
    }
    if (["SKILL_NOT_FOUND", "SKILL_RESOURCE_NOT_FOUND"].includes(this.code) && Array.isArray(details?.available)) {
      this.details.available = details.available.filter(value => typeof value === "string");
    }
  }

  toJSON() {
    return { code: this.code, message: this.message,
      ...(this.hint ? { hint: this.hint } : {}), ...(Object.keys(this.details).length ? { details: this.details } : {}) };
  }
}

const nonNegativeInt = value => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;

function normalizeClientProbe(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const blockedTabs = (Array.isArray(raw.blockedTabs) ? raw.blockedTabs : [])
    .filter(entry => entry && typeof entry === "object" && Number.isInteger(entry.tabId) && entry.tabId > 0)
    .slice(0, 50)
    .map(entry => {
      const reason = entry.reason === "main_thread_blocked" ? "main_thread_blocked" : "javascript_dialog";
      const blockedAt = Number.isFinite(Number(entry.blockedAt)) && Number(entry.blockedAt) > 0
        ? Number(entry.blockedAt) : Date.now();
      return {
        tabId: entry.tabId,
        sessionId: typeof entry.sessionId === "string" ? entry.sessionId.slice(0, 200) : "",
        reason,
        ...(typeof entry.dialogType === "string" && entry.dialogType ? { dialogType: entry.dialogType.slice(0, 40) } : {}),
        ...(typeof entry.message === "string" && entry.message ? { message: entry.message.slice(0, 500) } : {}),
        ...(typeof entry.url === "string" && entry.url ? { url: entry.url.slice(0, 500) } : {}),
        blockedAt,
        blockedSeconds: rounded(Math.max(0, (Date.now() - blockedAt) / 1000)),
      };
    });
  return {
    reportedAt: Number.isFinite(Number(raw.reportedAt)) && Number(raw.reportedAt) > 0 ? Number(raw.reportedAt) : Date.now(),
    openTabs: nonNegativeInt(raw.openTabs),
    ownedTabs: nonNegativeInt(raw.ownedTabs),
    debuggerAttachedTabs: nonNegativeInt(raw.debuggerAttachedTabs),
    activeDriveSessions: nonNegativeInt(raw.activeDriveSessions),
    totalDriveSessions: nonNegativeInt(raw.totalDriveSessions),
    activeTasks: nonNegativeInt(raw.activeTasks),
    waitingUserTasks: nonNegativeInt(raw.waitingUserTasks),
    blockedTabCount: blockedTabs.length,
    blockedTabs,
  };
}

function presentClientProbe(probe, clientId = "") {
  if (!probe) return null;
  const nowMs = Date.now();
  const blockedTabs = probe.blockedTabs.map(entry => ({
    ...(clientId ? { clientId } : {}),
    ...entry,
    blockedSeconds: rounded(Math.max(0, (nowMs - entry.blockedAt) / 1000)),
  }));
  return { ...probe, blockedTabCount: blockedTabs.length, blockedTabs };
}

function summarizeRequest(request, current) {
  const params = request.params && typeof request.params === "object" ? request.params : {};
  const sessionId = typeof params.sessionId === "string" && params.sessionId
    ? params.sessionId
    : typeof params.arguments?.sessionId === "string" ? params.arguments.sessionId : "";
  const toolName = request.method === "execute_tool" && typeof params.name === "string" ? params.name : "";
  return {
    requestId: request.id,
    clientId: request.clientId,
    method: request.method,
    ...(toolName ? { toolName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ageSeconds: rounded(Math.max(0, current - (request.startedAt || request.queuedAt || current))),
    timeoutSeconds: rounded(request.timeoutMs / 1000),
  };
}

export class BridgeState {
  constructor({ endpoint = "http://127.0.0.1:18765", requestTimeoutSeconds = 180, connectWaitMs = 2000, instanceId = randomUUID(), registry = new BrowserRegistry(), logStats = null } = {}) {
    this.endpoint = endpoint;
    this.instanceId = instanceId;
    this.registry = registry;
    this.logStats = typeof logStats === "function" ? logStats : null;
    this.registration = Promise.resolve();
    this.requestTimeoutSeconds = Math.max(1, requestTimeoutSeconds);
    this.connectWaitMs = connectWaitMs;
    this.clients = new Map();
    this.pending = new Map();
    this.inflight = new Map();
    this.jobs = new Map();
    this.startedAt = now();
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.closed = new AbortController();
  }

  liveClients() {
    return [...this.clients.values()].filter(client => client.pollLeaseSeconds > 0 && now() - client.lastSeenAt <= client.pollLeaseSeconds);
  }

  status() {
    const current = now();
    const live = this.liveClients();
    const clients = live.map(client => ({
      clientId: client.id,
      lastSeenAt: client.lastSeenAt,
      ageSeconds: rounded(current - client.lastSeenAt),
      extensionId: client.extensionId || "",
      name: client.name || "",
      capabilities: client.capabilities || {},
      paired: Boolean(client.connectionId),
      ...(client.probe ? { probe: presentClientProbe(client.probe) } : {}),
    })).sort((a, b) => a.clientId.localeCompare(b.clientId));
    const connecting = [...this.clients.values()].filter(client => client.reconnectUntil > current).map(client => ({
      clientId: client.id, name: client.name, retryAfterMs: Math.ceil((client.reconnectUntil - current) * 1000),
    }));
    let oldestPendingSeconds = 0;
    for (const request of this.pending.values()) {
      oldestPendingSeconds = Math.max(oldestPendingSeconds, rounded(Math.max(0, current - (request.queuedAt || current))));
    }
    let oldestInflightSeconds = 0;
    for (const request of this.inflight.values()) {
      oldestInflightSeconds = Math.max(oldestInflightSeconds, rounded(Math.max(0, current - (request.startedAt || request.queuedAt || current))));
    }
    const activeRequests = [...this.inflight.values()]
      .sort((a, b) => (a.startedAt || a.queuedAt || 0) - (b.startedAt || b.queuedAt || 0))
      .slice(0, 20)
      .map(request => summarizeRequest(request, current));
    let openTabs = 0, ownedTabs = 0, debuggerAttachedTabs = 0, activeDriveSessions = 0, totalDriveSessions = 0, activeTasks = 0, waitingUserTasks = 0;
    const blockedTabs = [];
    for (const client of live) {
      if (!client.probe) continue;
      const presented = presentClientProbe(client.probe, client.id);
      openTabs += presented.openTabs;
      ownedTabs += presented.ownedTabs;
      debuggerAttachedTabs += presented.debuggerAttachedTabs;
      activeDriveSessions += presented.activeDriveSessions;
      totalDriveSessions += presented.totalDriveSessions;
      activeTasks += presented.activeTasks;
      waitingUserTasks += presented.waitingUserTasks;
      blockedTabs.push(...presented.blockedTabs);
    }
    blockedTabs.sort((a, b) => b.blockedSeconds - a.blockedSeconds || a.tabId - b.tabId);
    const reasons = [];
    if (!clients.length) reasons.push("browser_disconnected");
    if (this.pending.size > 0 && oldestPendingSeconds >= 10) reasons.push("poll_stalled");
    for (const entry of blockedTabs) {
      if (!reasons.includes(entry.reason)) reasons.push(entry.reason);
    }
    const log = this.logStats ? this.logStats() : null;
    const probe = {
      healthy: clients.length > 0 && reasons.length === 0,
      reasons,
      oldestPendingSeconds,
      oldestInflightSeconds,
      activeRequests,
      openTabs,
      ownedTabs,
      debuggerAttachedTabs,
      activeDriveSessions,
      totalDriveSessions,
      activeTasks,
      waitingUserTasks,
      blockedTabCount: blockedTabs.length,
      blockedTabs,
      ...(log ? { log } : {}),
    };
    return {
      endpoint: this.endpoint, protocolVersion: PROTOCOL_VERSION, connected: clients.length > 0,
      clientCount: clients.length, clients, browsers: this.registry.list().map(entry => ({ ...entry, online: clients.some(client => client.clientId === entry.clientId) })), pending: this.pending.size, inflight: this.inflight.size,
      ...(connecting.length ? { connecting } : {}),
      probe,
      uptimeSeconds: rounded(current - this.startedAt),
    };
  }

  serializeRegistration(operation) {
    const result = this.registration.then(() => {
      this.closed.signal.throwIfAborted();
      return operation();
    });
    this.registration = result.catch(() => {});
    return result;
  }

  requireInstance(instanceId) {
    if (instanceId !== this.instanceId) throw pairingError("BRIDGE_INSTANCE_CHANGED", "The local service changed. Check its health and pair again.");
  }

  revokeClient(id, message = "The browser connection ended. Reconnect that browser before retrying.") {
    const client = this.clients.get(id);
    if (!client) return;
    const error = pairingError("BRIDGE_CLIENT_DISCONNECTED", message);
    this.clients.delete(id);
    client.controller.abort(error);
    for (const request of [...this.pending.values(), ...this.inflight.values()]) {
      if (request.client === client) request.finish(error);
    }
    this.events.emit("change");
  }

  pair(input) {
    return this.serializeRegistration(async () => {
      this.requireInstance(input.instanceId);
      if (!isBrowserId(input.clientId) || !isBrowserId(input.connectionId)) {
        throw pairingError("INVALID_ARGUMENTS", "clientId and connectionId must be UUIDs.");
      }
      const previous = this.clients.get(input.clientId);
      if (previous && this.liveClients().includes(previous) && previous.connectionId !== input.connectionId) {
        if (sameToken(input.pairingToken, this.registry.entries.get(input.clientId)?.pairingToken)) {
          previous.reconnectUntil = previous.lastSeenAt + previous.pollLeaseSeconds + 5;
          this.events.emit("change");
        }
        throw Object.assign(pairingError("BRIDGE_CLIENT_IN_USE", "This browser identity has an active connection. Wait for it to disconnect, or connect from a distinct browser profile."), {
          retryAfterMs: Math.max(1, Math.ceil((previous.lastSeenAt + previous.pollLeaseSeconds - now()) * 1000) + 1),
        });
      }
      const entry = await this.registry.pair(input);
      this.closed.signal.throwIfAborted();
      if (previous?.connectionId !== input.connectionId) this.revokeClient(input.clientId);
      const client = this.clients.get(input.clientId) || { id: input.clientId, connectionId: input.connectionId, controller: new AbortController(), cancellations: new Map() };
      Object.assign(client, { name: entry.name, lastSeenAt: now(), pollLeaseSeconds: 46, reconnectUntil: 0,
        leaseRevision: (client.leaseRevision || 0) + 1 });
      this.clients.set(client.id, client);
      this.events.emit("change");
      return { ok: true, ...entry, connectionId: input.connectionId, instanceId: this.instanceId };
    });
  }

  authenticatedClient(input) {
    this.requireInstance(input.instanceId);
    const id = input.clientId || input.id;
    const entry = this.registry.entries.get(id), client = this.clients.get(id);
    if (!entry || !sameToken(input.pairingToken, entry.pairingToken) || !client?.connectionId
      || client.connectionId !== input.connectionId) {
      throw pairingError("BRIDGE_PAIRING_REQUIRED", "This browser connection is no longer paired. Connect again from the extension settings.");
    }
    return client;
  }

  connectionInfo(input) {
    const client = this.authenticatedClient(input);
    return { clientId: client.id, name: client.name, connectionId: client.connectionId, instanceId: this.instanceId };
  }

  rename(input) {
    return this.serializeRegistration(async () => {
      const client = this.authenticatedClient(input);
      if (!this.liveClients().includes(client)) throw pairingError("BRIDGE_CLIENT_OFFLINE", "Reconnect this browser before renaming it.");
      const entry = await this.registry.pair({ ...input, name: browserName(input.name) });
      this.closed.signal.throwIfAborted();
      client.name = entry.name;
      return { ok: true, ...this.connectionInfo(input) };
    });
  }

  disconnect(input) {
    return this.serializeRegistration(() => {
      const client = this.authenticatedClient(input);
      this.revokeClient(client.id);
      return { ok: true, clientId: client.id };
    });
  }

  forgetBrowser(selector) {
    return this.serializeRegistration(async () => {
      const entry = this.registry.get(selector);
      if (!entry) throw pairingError("BRIDGE_CLIENT_NOT_FOUND", `No registered browser named ${selector}. Use qz browsers to list names and UUIDs.`);
      if (this.liveClients().some(client => client.id === entry.clientId)) {
        throw pairingError("BRIDGE_CLIENT_IN_USE", "Disconnect this browser in its extension settings before forgetting its registration.");
      }
      await this.registry.forget(entry.clientId);
      this.revokeClient(entry.clientId);
      return { forgotten: true, clientId: entry.clientId, name: entry.name };
    });
  }

  touchClient(info, client, timeoutMs) {
    const probe = normalizeClientProbe(client.probe);
    Object.assign(info, { lastSeenAt: now(), extensionId: client.extensionId || info.extensionId,
      capabilities: client.capabilities || info.capabilities,
      ...(probe ? { probe } : {}),
      pollLeaseSeconds: (bounded(timeoutMs, 30000, 100, 60000)
        + bounded(client.pollIntervalMs ?? 750, 750, 100, 60000)) / 1000 + 15 });
    this.clients.set(info.id, info);
    this.events.emit("change");
  }

  reportProbe(input = {}) {
    this.closed.signal.throwIfAborted();
    const clientPayload = input?.client && typeof input.client === "object" && !Array.isArray(input.client) ? input.client : input;
    if (clientPayload?.pairingVersion !== 1) throw pairingError("BRIDGE_PAIRING_REQUIRED", "Update qz to use the supported pairing protocol.");
    const info = this.authenticatedClient(clientPayload);
    info.lastSeenAt = now();
    const probe = normalizeClientProbe(input?.probe);
    if (probe) info.probe = probe;
    this.events.emit("change");
    return { ok: true, clientId: info.id, instanceId: this.instanceId };
  }

  signal(signal) {
    return signal ? AbortSignal.any([this.closed.signal, signal]) : this.closed.signal;
  }

  waitForChange(timeoutMs, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        this.events.off("change", changed);
        signal.removeEventListener("abort", aborted);
        error ? reject(error) : resolve();
      };
      const changed = () => finish();
      const aborted = () => finish(signal.reason);
      const timer = setTimeout(changed, Math.max(0, timeoutMs));
      this.events.once("change", changed);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  async resolveClient(clientId, timeoutMs, signal, returnConnection = false) {
    const registered = clientId && this.registry.get(clientId);
    const target = registered?.clientId || clientId;
    const deadline = Date.now() + Math.min(timeoutMs, this.connectWaitMs);
    while (true) {
      signal.throwIfAborted();
      const clients = this.liveClients();
      const selected = target && clients.find(client => client.id === target);
      if (selected) return returnConnection ? selected : selected.id;
      if (clientId && (registered || this.clients.has(target) || Date.now() >= deadline)) throw new BridgeError(registered || this.clients.has(target) ? "BRIDGE_CLIENT_OFFLINE" : "BRIDGE_CLIENT_NOT_FOUND",
        `Browser ${clientId} is ${registered || this.clients.has(target) ? "offline" : "not registered"}. Use qz browsers to inspect browser names and UUIDs.`);
      if (!clientId && clients.length === 1) return returnConnection ? clients[0] : clients[0].id;
      if (!clientId && clients.length > 1) throw new BridgeError("BRIDGE_CLIENT_REQUIRED",
        `Multiple qz browsers are connected. Pass clientId from qingzhou_bridge_status: ${clients.map(client => `${client.name || client.id} (${client.id})`).sort().join(", ")}`);
      if (Date.now() >= deadline) throw new BridgeError("BRIDGE_NOT_CONNECTED",
        `No active qz extension${clientId ? ` (${clientId})` : ""}. Run qz connect, then confirm the connection in the extension. Install qz: ${INSTALL_URL}`);
      await this.waitForChange(deadline - Date.now(), signal);
    }
  }

  async poll(client, { timeoutMs = 30000, maxBatch = 4, signal } = {}) {
    const { info, leaseRevision } = await this.serializeRegistration(() => {
      this.signal(signal).throwIfAborted();
      if (client.pairingVersion !== 1) throw pairingError("BRIDGE_PAIRING_REQUIRED", "Update qz to use the supported pairing protocol.");
      const info = this.authenticatedClient(client);
      info.pollCount = (info.pollCount || 0) + 1;
      this.touchClient(info, client, timeoutMs);
      return { info, leaseRevision: info.leaseRevision };
    });
    const activeSignal = AbortSignal.any([this.signal(signal), info.controller.signal]);
    try {
      activeSignal.throwIfAborted();
      const deadline = Date.now() + bounded(timeoutMs, 30000, 100, 60000);
      const limit = Math.floor(bounded(maxBatch, 4, 1, 16));
      while (true) {
        activeSignal.throwIfAborted();
        const requests = [];
        // Deliver cancellation before new work, on the connection that received the request.
        for (const [id, expiresAt] of info.cancellations) {
          if (expiresAt <= Date.now()) { info.cancellations.delete(id); continue; }
          if (requests.length >= limit) break;
          info.cancellations.delete(id);
          requests.push({ id, method: "cancel_request" });
        }
        for (const [id, request] of this.pending) {
          if (requests.length >= limit) break;
          if (request.client !== info) continue;
          this.pending.delete(id);
          request.startedAt = now();
          this.inflight.set(id, request);
          requests.push({ id, method: request.method, params: request.params, timeoutMs: request.timeoutMs });
        }
        if (requests.length || Date.now() >= deadline) {
          info.leaseRevision += 1;
          return requests;
        }
        await this.waitForChange(deadline - Date.now(), activeSignal);
      }
    } finally {
      info.pollCount -= 1;
      // A closed transport releases its lease, while issued work retains its result authority.
      if (signal?.aborted && this.clients.get(info.id) === info && !info.pollCount && info.leaseRevision === leaseRevision) {
        info.pollLeaseSeconds = 0;
        this.events.emit("change");
      }
    }
  }

  async callExtension(method, params = {}, { timeoutSeconds, clientId = "", signal, cancelOnAbort = false } = {}) {
    if (typeof method !== "string" || !method.trim()) throw new BridgeError("INVALID_ARGUMENTS", "method is required");
    const activeSignal = this.signal(signal);
    const seconds = bounded(timeoutSeconds || this.requestTimeoutSeconds, this.requestTimeoutSeconds, 1, 86400);
    const client = await this.resolveClient(String(clientId || "").trim(), seconds * 1000, activeSignal, true);
    activeSignal.throwIfAborted();
    const target = client.id;
    if (this.clients.get(target) !== client || !this.liveClients().includes(client)) throw pairingError("BRIDGE_CLIENT_OFFLINE", "The selected browser disconnected before the request could start.");
    client.controller.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const id = `qz_${Date.now()}_${randomUUID()}`;
      const finish = (error, result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        this.inflight.delete(id);
        activeSignal.removeEventListener("abort", aborted);
        error ? reject(error) : resolve(result);
      };
      const aborted = () => {
        if (cancelOnAbort && this.inflight.has(id) && !this.closed.signal.aborted && !client.controller.signal.aborted) {
          for (const [requestId, expiresAt] of client.cancellations) {
            if (expiresAt <= Date.now()) client.cancellations.delete(requestId);
          }
          client.cancellations.set(id, Date.now() + seconds * 1000);
        }
        finish(activeSignal.reason);
        this.events.emit("change");
      };
      const timer = setTimeout(() => finish(new BridgeError("BRIDGE_REQUEST_TIMEOUT",
        `Request timed out after ${seconds}s: ${method}. A started operation may still be running; check its state before retrying.`)), seconds * 1000);
      activeSignal.addEventListener("abort", aborted, { once: true });
      this.pending.set(id, { id, method, params, clientId: target, client, timeoutMs: seconds * 1000, queuedAt: now(), startedAt: 0, finish });
      this.events.emit("change");
    });
  }

  complete(requestId, payload) {
    const request = this.inflight.get(requestId);
    if (!request) return false;
    let client;
    try { client = this.authenticatedClient(payload); } catch { return false; }
    if (client !== request.client) return false;
    if (payload.ok === false) {
      const failure = typeof payload.error === "object" && payload.error ? payload.error : payload;
      request.finish(Object.assign(new BridgeError(failure.code || "BRIDGE_TOOL_ERROR",
        String(failure.message || payload.error || "qz bridge request failed"), failure.details),
        failure.hint ? { hint: failure.hint } : {}));
    }
    else request.finish(null, payload.result);
    return true;
  }

  startExtensionJob(method, params = {}, options = {}) {
    if (!method?.trim()) throw new BridgeError("INVALID_ARGUMENTS", "method is required");
    this.pruneJobs();
    const job = {
      id: `job_${Date.now()}_${randomUUID()}`, method, status: "queued", createdAt: now(), startedAt: 0, completedAt: 0,
      timeoutSeconds: bounded(options.timeoutSeconds || this.requestTimeoutSeconds, this.requestTimeoutSeconds, 1, 86400),
    };
    this.jobs.set(job.id, job);
    queueMicrotask(async () => {
      job.status = "running";
      job.startedAt = now();
      try {
        // Jobs outlive the initial MCP response, but retain that browser connection's authority.
        job.result = await this.callExtension(method, params, { ...options, signal: options.connectionSignal });
        job.status = "completed";
      } catch (error) {
        job.error = Object.assign(new BridgeError(error.code || "BRIDGE_TOOL_ERROR", error.message || String(error), error.details), { hint: error.hint }).toJSON();
        job.status = "failed";
      }
      job.completedAt = now();
    });
    return this.serializeJob(job, false);
  }

  getJob(jobId, includeResult = true) {
    this.pruneJobs();
    const job = this.jobs.get(String(jobId || "").trim());
    if (!job) throw new BridgeError("JOB_NOT_FOUND", `Unknown qz bridge job: ${jobId}`);
    return this.serializeJob(job, includeResult);
  }

  serializeJob(job, includeResult = true) {
    return {
      jobId: job.id, method: job.method, status: job.status,
      done: ["completed", "failed"].includes(job.status), createdAt: job.createdAt,
      startedAt: job.startedAt || null, completedAt: job.completedAt || null,
      ageSeconds: rounded(now() - job.createdAt), timeoutSeconds: job.timeoutSeconds,
      ...(job.completedAt && job.startedAt ? { durationSeconds: rounded(job.completedAt - job.startedAt) } : {}),
      ...(job.status === "failed" ? { error: job.error } : {}),
      ...(includeResult && job.status === "completed" ? { result: job.result } : {}),
    };
  }

  pruneJobs() {
    if (this.jobs.size <= 200) return;
    const completed = [...this.jobs.values()].filter(job => ["completed", "failed"].includes(job.status))
      .sort((a, b) => a.completedAt - b.completedAt);
    for (const job of completed.slice(0, this.jobs.size - 200)) this.jobs.delete(job.id);
  }

  close() {
    this.closed.abort(new BridgeError("BRIDGE_CLOSED", "The local bridge has stopped"));
  }
}
