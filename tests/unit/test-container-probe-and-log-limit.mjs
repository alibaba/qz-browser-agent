import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createCdpRuntime } from "../../src/background/tools/cdp-runtime.js";
import { createBrowserProbeCollector } from "../../src/background/mcp/browser-probe.js";
import { cleanupDaemons, daemonPaths, rotateDaemonLog, startManagedBridge } from "../../services/mcp-bridge/src/daemon.mjs";
import { startBridge } from "../../services/mcp-bridge/src/server.mjs";
import { renderResult } from "../../services/mcp-bridge/src/terminal.mjs";

class ToolExecutionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test("CDP dialog and main-thread freeze probes track blocked tabs and clear on session/tab cleanup", async () => {
  const detachListeners = [];
  const eventListeners = [];
  let freezeGate = null;
  const debuggerApi = {
    onDetach: { addListener(fn) { detachListeners.push(fn); } },
    onEvent: { addListener(fn) { eventListeners.push(fn); } },
    async attach() {},
    async detach() {},
    async sendCommand(target) {
      if (target?.tabId === 22 && freezeGate) return freezeGate;
      return {};
    },
  };
  const activeRuns = new Set(["sess-1:run-1", "sess-2:run-2"]);
  const runtime = createCdpRuntime({
    ToolExecutionError,
    debuggerApi,
    idleMs: 40,
    freezeTimeoutMs: 60,
    isRunCurrent: ({ sessionId, runId }) => activeRuns.has(`${sessionId}:${runId}`),
  });

  let notifications = 0;
  const unsubscribe = runtime.onDebuggerBlockedChanged(() => { notifications += 1; });

  await runtime.sendCdp(10, "Runtime.enable", {}, { sessionId: "sess-1", runId: "run-1" });
  assert.equal(runtime.getDebuggerProbeSnapshot().attachedTabs, 1);
  assert.equal(runtime.getDebuggerProbeSnapshot().blockedTabs.length, 0);

  for (const listener of eventListeners) {
    listener({ tabId: 10 }, "Page.javascriptDialogOpening", {
      type: "alert",
      message: "Unsaved changes",
      url: "https://example.com/edit",
    });
  }
  let snap = runtime.getDebuggerProbeSnapshot();
  assert.equal(notifications, 1);
  assert.equal(snap.blockedTabs.length, 1);
  assert.equal(snap.blockedTabs[0].tabId, 10);
  assert.equal(snap.blockedTabs[0].sessionId, "sess-1");
  assert.equal(snap.blockedTabs[0].reason, "javascript_dialog");
  assert.equal(snap.blockedTabs[0].dialogType, "alert");
  assert.equal(snap.blockedTabs[0].message, "Unsaved changes");

  // Passive idle detach after a script timeout must retain unresolved dialog block visibility.
  await delay(70);
  snap = runtime.getDebuggerProbeSnapshot();
  assert.equal(snap.attachedTabs, 0);
  assert.equal(snap.blockedTabs.length, 1, "unresolved dialog survives passive idle detach");

  // Deleting/releasing the session clears the blocked tab immediately.
  await runtime.releaseSession("sess-1");
  assert.equal(runtime.getDebuggerProbeSnapshot().blockedTabs.length, 0);

  // Pre-existing main-thread freeze (e.g. onload alert opened before debugger attach) trips freezeTimeoutMs.
  let unfreeze;
  freezeGate = new Promise(resolve => { unfreeze = resolve; });
  const pendingEval = runtime.sendCdp(22, "Runtime.evaluate", {}, { sessionId: "sess-2", runId: "run-2" });
  await delay(85);
  snap = runtime.getDebuggerProbeSnapshot();
  assert.equal(snap.blockedTabs.length, 1);
  assert.equal(snap.blockedTabs[0].tabId, 22);
  assert.equal(snap.blockedTabs[0].sessionId, "sess-2");
  assert.equal(snap.blockedTabs[0].reason, "main_thread_blocked");

  freezeGate = null;
  unfreeze({});
  await pendingEval;
  await delay(10);
  assert.equal(runtime.getDebuggerProbeSnapshot().blockedTabs.length, 0, "unfreezing main thread clears main_thread_blocked");

  // Re-open dialog and verify dialogClosed event clears it.
  for (const listener of eventListeners) {
    listener({ tabId: 22 }, "Page.javascriptDialogOpening", { type: "confirm", message: "Proceed?" });
  }
  assert.equal(runtime.getDebuggerProbeSnapshot().blockedTabs.length, 1);
  for (const listener of eventListeners) {
    listener({ tabId: 22 }, "Page.javascriptDialogClosed", { result: false });
  }
  assert.equal(runtime.getDebuggerProbeSnapshot().blockedTabs.length, 0);

  unsubscribe();
  await runtime.releaseSession("sess-2");
});

test("createBrowserProbeCollector enriches tab ownership, drive sessions, and blocked tab durations", async () => {
  const collect = createBrowserProbeCollector({
    now: () => 10_000,
    queryTabs: async () => [
      { id: 10, url: "https://example.com/a" },
      { id: 11, url: "https://example.com/b" },
      { id: 12, url: "https://example.com/c" },
    ],
    listMetadata: async () => ({
      "drive-1": { id: "drive-1", source: "external-drive", title: "Batch 1", createdAt: 1, updatedAt: 2 },
      "drive-2": { id: "drive-2", source: "external-drive", title: "Batch 2", createdAt: 1, updatedAt: 2 },
      "drive-deleted": { id: "drive-deleted", source: "external-drive", driveRetentionPending: true, title: "Old", createdAt: 1, updatedAt: 2 },
      "task-1": { id: "task-1", source: "user", title: "Agent task", createdAt: 1, updatedAt: 2 },
      "task-2": { id: "task-2", source: "user", title: "Waiting task", createdAt: 1, updatedAt: 2 },
    }),
    runtimeEntries: () => [
      ["drive-1", { ownedTabIds: [10] }],
      ["task-1", { status: "running", running: true, ownedTabIds: [11] }],
      ["task-2", { status: "waiting_user", waitId: "w-1", ownedTabIds: [] }],
    ],
    isDriveBusy: id => id === "drive-1",
    findTabOwner: tabId => (tabId === 10 ? { sessionId: "drive-1" } : null),
    getDebuggerSnapshot: () => ({
      attachedTabs: 1,
      blockedTabs: [
        { tabId: 10, sessionId: "", reason: "javascript_dialog", dialogType: "prompt", message: "Enter OTP", blockedAt: 6500 },
        { tabId: 999, sessionId: "closed", reason: "javascript_dialog", blockedAt: 5000 },
      ],
    }),
  });

  const probe = await collect();
  assert.equal(probe.openTabs, 3);
  assert.equal(probe.ownedTabs, 2);
  assert.equal(probe.debuggerAttachedTabs, 1);
  assert.equal(probe.totalDriveSessions, 2);
  assert.equal(probe.activeDriveSessions, 1);
  assert.equal(probe.activeTasks, 1);
  assert.equal(probe.waitingUserTasks, 1);
  assert.equal(probe.blockedTabCount, 1);
  assert.deepEqual(probe.blockedTabs, [{
    tabId: 10,
    sessionId: "drive-1",
    reason: "javascript_dialog",
    dialogType: "prompt",
    message: "Enter OTP",
    url: "https://example.com/a",
    blockedAt: 6500,
    blockedSeconds: 3.5,
  }]);

  // Verify pre-CDP onload freeze detection (e.g. open_tab stuck on inline <script>alert()</script>).
  let pingCalls = 0;
  let releasePing;
  const hungPing = new Promise(resolve => { releasePing = resolve; });
  let clock = 20_000;
  const collectFrozen = createBrowserProbeCollector({
    now: () => clock,
    pingTimeoutMs: 60,
    pingTab: async tabId => {
      pingCalls += 1;
      if (tabId === 55) return hungPing;
      return true;
    },
    queryTabs: async () => [
      { id: 55, url: "about:blank", pendingUrl: "https://example.com/onload-alert" },
      { id: 56, url: "about:blank", pendingUrl: "https://slow.example/" },
      { id: 57, url: "about:blank" },
    ],
    listMetadata: async () => ({
      "drive-frozen": { id: "drive-frozen", source: "external-drive", title: "Frozen", createdAt: 1, updatedAt: 2 },
    }),
    runtimeEntries: () => [],
    findTabOwner: tabId => ([55, 56, 57].includes(tabId) ? { sessionId: "drive-frozen" } : null),
    isDriveBusy: () => true,
  });

  const frozen1 = await collectFrozen();
  assert.equal(pingCalls, 2, "web tabs (including pendingUrl mid-openTab) are pinged; pure about:blank is skipped");
  assert.equal(frozen1.blockedTabCount, 1, "responsive slow-network tab 56 is not flagged; frozen tab 55 is flagged");
  assert.equal(frozen1.blockedTabs[0].tabId, 55);
  assert.equal(frozen1.blockedTabs[0].sessionId, "drive-frozen");
  assert.equal(frozen1.blockedTabs[0].reason, "main_thread_blocked");
  assert.equal(frozen1.blockedTabs[0].url, "https://example.com/onload-alert");

  clock = 23_000;
  const frozen2 = await collectFrozen();
  assert.equal(pingCalls, 3, "frozen tab 55 reuses its single in-flight ping while responsive tab 56 completes immediately");
  assert.equal(frozen2.blockedTabs[0].blockedSeconds, 3);

  releasePing(true);
  await delay(10);
});

test("bridge /v1/qingzhou/probe, /health, and qz status expose stuck sessions without leaking script source", async t => {
  const dir = await mkdtemp(join(tmpdir(), "qz-probe-bridge-"));
  const bridge = await startBridge({ host: "127.0.0.1", port: 0, registryPath: join(dir, "browsers.json") });
  t.after(async () => { await bridge.close(); await rm(dir, { recursive: true, force: true }); });

  const clientId = randomUUID();
  const connectionId = randomUUID();
  const pairingToken = randomBytes(32).toString("base64url");
  await bridge.state.pair({ instanceId: bridge.instanceId, clientId, connectionId, pairingToken, name: "worker-1" });

  // Unauthenticated /v1/qingzhou/probe is rejected.
  const unauthorized = await fetch(`${bridge.endpoint}/v1/qingzhou/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client: { id: clientId, pairingVersion: 1, pairingToken: "wrong-token", instanceId: bridge.instanceId, connectionId },
      probe: { openTabs: 1 },
    }),
  });
  assert.equal(unauthorized.status, 409);

  // Initial poll reports healthy browser probe.
  const poll1 = await fetch(`${bridge.endpoint}/v1/qingzhou/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client: {
        id: clientId,
        pairingVersion: 1,
        pairingToken,
        instanceId: bridge.instanceId,
        connectionId,
        pollTimeoutMs: 120,
        probe: { openTabs: 2, ownedTabs: 1, debuggerAttachedTabs: 1, activeDriveSessions: 1, totalDriveSessions: 1, blockedTabs: [] },
      },
    }),
  });
  assert.equal(poll1.status, 200);

  let health = await (await fetch(`${bridge.endpoint}/health`)).json();
  assert.equal(health.status.probe.healthy, true);
  assert.deepEqual(health.status.probe.reasons, []);
  assert.equal(health.status.probe.openTabs, 2);

  // Dispatch a script execution that becomes inflight and triggers a blocking dialog push.
  const sessionId = "6e400001-b5a3-4f93-e0a9-e50e24dcca9e";
  const secretCode = "const SECRET_TOKEN_XYZ = 'do-not-leak'; await page.click('e1');";
  const inflightCall = bridge.state.callExtension("execute_tool", {
    name: "run_script",
    sessionId,
    args: { code: secretCode, timeout: 120 },
  }, { clientId, timeoutSeconds: 10 });

  const poll2 = await (await fetch(`${bridge.endpoint}/v1/qingzhou/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client: { id: clientId, pairingVersion: 1, pairingToken, instanceId: bridge.instanceId, connectionId, pollTimeoutMs: 120 },
    }),
  })).json();
  assert.equal(poll2.requests.length, 1);

  const push = await fetch(`${bridge.endpoint}/v1/qingzhou/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client: { id: clientId, pairingVersion: 1, pairingToken, instanceId: bridge.instanceId, connectionId },
      probe: {
        openTabs: 2,
        ownedTabs: 1,
        debuggerAttachedTabs: 1,
        activeDriveSessions: 1,
        totalDriveSessions: 1,
        blockedTabs: [{
          tabId: 42,
          sessionId,
          reason: "javascript_dialog",
          dialogType: "alert",
          message: "Confirm order submission\x1b]52;c;ATTACK\x07",
          url: "https://shop.example/checkout",
          blockedAt: Date.now() - 4000,
        }],
      },
    }),
  });
  assert.equal(push.status, 200);

  health = await (await fetch(`${bridge.endpoint}/health`)).json();
  assert.equal(health.status.probe.healthy, false);
  assert.deepEqual(health.status.probe.reasons, ["javascript_dialog"]);
  assert.equal(health.status.probe.blockedTabCount, 1);
  assert.equal(health.status.probe.blockedTabs[0].clientId, clientId);
  assert.equal(health.status.probe.blockedTabs[0].sessionId, sessionId);
  assert.ok(health.status.probe.blockedTabs[0].blockedSeconds >= 3.5);
  assert.equal(health.status.probe.activeRequests.length, 1);
  assert.equal(health.status.probe.activeRequests[0].toolName, "run_script");
  assert.equal(health.status.probe.activeRequests[0].sessionId, sessionId);
  assert.equal(JSON.stringify(health).includes("SECRET_TOKEN_XYZ"), false, "probe never leaks script source");

  for (const width of [40, 80]) {
    const rendered = renderResult({ command: "status" }, { running: true, endpoint: bridge.endpoint, ...health.status }, { width });
    assert.match(rendered, /Connected to qz · 1 blocked tab/);
    assert.match(rendered, /Blocked tab #42/);
    assert.match(rendered, /alert/);
    assert.ok(rendered.replace(/\s/g, "").includes(sessionId));
    assert.ok(rendered.includes(`  qz session delete ${sessionId}`));
    assert.doesNotMatch(rendered, /ATTACK|\x1b/);
    for (const line of stripVTControlCharacters(rendered).trimEnd().split("\n")) {
      if (line.startsWith("  qz ")) continue;
      assert.ok(line.length <= width, `line exceeded width ${width}: ${JSON.stringify(line)}`);
    }
  }

  bridge.state.complete(poll2.requests[0].id, {
    clientId,
    connectionId,
    pairingToken,
    instanceId: bridge.instanceId,
    ok: true,
    result: { done: true },
  });
  await inflightCall;
});

test("O_APPEND daemon log rotation caps disk usage without sparse holes and qz cleanup removes .log.1", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "qz-log-limit-"));
  const scopeId = "abcdef0123456789abcdef01";
  const paths = daemonPaths({ stateDir, scopeId, buildId: "log-test" });

  // Open an O_APPEND descriptor just like ensureDaemonLocked spawns daemon stderr.
  const fd = openSync(paths.log, "a", 0o600);
  const managed = await startManagedBridge({
    stateFile: paths.state,
    scopeId,
    buildId: "log-test",
    port: 0,
    maxLogBytes: 4096,
    logRotateIntervalMs: 120,
  });
  let closedFd = false;
  t.after(async () => {
    if (!closedFd) closeSync(fd);
    await managed.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // Write 6000 bytes (> 4096 maxLogBytes) ending with a known tail marker.
  const payload = `${"A".repeat(5980)}TAIL_MARKER_01234567`;
  writeSync(fd, payload);
  assert.equal(statSync(paths.log).size, 6000);

  // Wait for periodic rotation (or trigger rotateDaemonLog) and verify truncation + tail preservation.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const health = await (await fetch(`${managed.endpoint}/health`)).json();
    if (health.status.probe.log?.rotations >= 1) break;
    await delay(40);
  }

  const healthAfterRotate = await (await fetch(`${managed.endpoint}/health`)).json();
  assert.ok(healthAfterRotate.status.probe.log.rotations >= 1);
  assert.equal(healthAfterRotate.status.probe.log.maxBytes, 4096);
  assert.equal(healthAfterRotate.status.probe.log.rotatedBytes, 4096);
  assert.equal(statSync(paths.log).size, 0);
  const rotatedContent = await readFile(`${paths.log}.1`, "utf8");
  assert.equal(rotatedContent.length, 4096);
  assert.ok(rotatedContent.endsWith("TAIL_MARKER_01234567"));

  // Next write to the same O_APPEND fd must write at offset 0 (no sparse hole at offset 6000!).
  writeSync(fd, "FRESH_LINE\n");
  assert.equal(statSync(paths.log).size, 11);
  assert.equal(await readFile(paths.log, "utf8"), "FRESH_LINE\n");

  // Direct rotateDaemonLog when <= maxBytes is a no-op.
  const noop = await rotateDaemonLog(paths.log, { maxLogBytes: 4096 });
  assert.equal(noop.rotated, false);
  assert.equal(noop.bytes, 11);
  assert.equal(noop.rotatedBytes, 4096);

  // Close managed bridge and verify cleanupDaemons removes both .log and .log.1 while keeping .browsers.json.
  closeSync(fd);
  closedFd = true;
  await managed.close();
  await writeFile(join(stateDir, `${scopeId}.browsers.json`), "{}");
  const cleaned = await cleanupDaemons({ stateDir });
  assert.equal(cleaned.skipped, 0);
  assert.ok(cleaned.removedFiles >= 2);
  const remaining = await readdir(stateDir);
  assert.deepEqual(remaining, [`${scopeId}.browsers.json`]);
});
