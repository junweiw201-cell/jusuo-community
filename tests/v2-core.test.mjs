// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDelayScheduler, evaluateBranchCondition } from '../server/delay-scheduler.mjs';
import { auditLegacyPlanReferences } from '../server/legacy-compat.mjs';
import { createApp } from '../server/app.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('delay scheduler: cancel during await getState prevents execution and preserves terminal cancelled', async () => {
  const gate = deferred();
  let executed = 0;
  const sched = createDelayScheduler({
    getState: async () => await gate.promise,
    executeAction: async () => { executed++; return { ok: true }; },
    canRun: () => true,
  });

  await sched.scheduleRule('r-cancel-read', [
    { id: 'a1', label: 'Close lamp', entityId: 'light.a', action: 'turn_off', delaySec: 0.03 },
  ]);
  const entry = sched.runs[0];
  await sleep(60); // Now inside await getState()!
  const cancelRes = sched.cancelRun(entry.runId);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.status, 'cancelled');

  // Now release getState() — scheduler MUST NOT execute or overwrite 'cancelled'!
  gate.resolve({ online: true, state: 'on' });
  await sleep(40);
  assert.equal(executed, 0);
  assert.equal(entry.status, 'cancelled');
  sched.dispose();
});

test('delay scheduler: cancel during executing returns already-executing, blocks duplicate, preserves outcome', async () => {
  const execGate = deferred();
  let execCalls = 0;
  const sched = createDelayScheduler({
    getState: async () => ({ online: true, state: 'on' }),
    executeAction: async () => { execCalls++; return await execGate.promise; },
    canRun: () => true,
  });

  await sched.scheduleRule('r-exec-race', [
    { id: 'e1', label: 'Toggle lamp', entityId: 'light.b', action: 'turn_off', delaySec: 0.03 },
  ]);
  const entry = sched.runs[0];
  await sleep(70); // Now inside await executeAction() -> status MUST be 'executing'!
  assert.equal(entry.status, 'executing');

  // Cancel during irreversible executing phase MUST refuse!
  const cancelRes = sched.cancelRun(entry.runId);
  assert.equal(cancelRes.cancelled, false);
  assert.equal(cancelRes.status, 'executing');
  assert.equal(cancelRes.reason, 'already-executing');

  // Duplicate trigger while executing MUST be rejected!
  const dup = await sched.scheduleRule('r-exec-race', [
    { id: 'e2', label: 'Toggle lamp', entityId: 'light.b', action: 'turn_off', delaySec: 0.03 },
  ]);
  assert.equal(dup.started, false);
  assert.equal(dup.reason, 'already-active');

  // Resolve with non-throwing { ok: false } receipt -> MUST record status='failed'!
  execGate.resolve({ ok: false, error: 'device rejected command' });
  await sleep(40);
  assert.equal(execCalls, 1);
  assert.equal(entry.status, 'failed');
  assert.match(entry.reason, /device rejected command/);
  sched.dispose();
});

test('delay scheduler: dry-run read-only, fresh due-time skip, pause guard, and one-time once-only', async () => {
  const states = {
    'cover.demo': { state: 'open', online: true, attributes: { current_position: 75 } },
    'light.demo': { state: 'on', online: true },
  };
  const executed = [];
  let paused = false;

  const sched = createDelayScheduler({
    getState: async (id) => states[id],
    executeAction: async (spec) => { executed.push(`${spec.entityId}:${spec.action}`); return { verified: true }; },
    canRun: () => !paused,
  });

  const dry = await sched.dryRun('d1', [
    { id: 'a1', label: 'Close', entityId: 'cover.demo', action: 'close', delaySec: 0.1, branchIf: 'if current_position > 10' },
  ]);
  assert.equal(dry.mutatedDevices, false);
  assert.equal(dry.steps[0].wouldRun, true);
  assert.equal(executed.length, 0);

  await sched.scheduleRule('d2', [
    { id: 'a2', label: 'Close', entityId: 'cover.demo', action: 'close', delaySec: 0.14, branchIf: 'if current_position > 10' },
  ]);
  await sleep(40);
  states['cover.demo'] = { state: 'closed', online: true, attributes: { current_position: 0 } };
  await sleep(160);
  assert.equal(executed.length, 0);
  assert.equal(sched.runs[0].status, 'skipped');

  await sched.scheduleRule('d3', [{ id: 'a3', label: 'Off', entityId: 'light.demo', action: 'turn_off', delaySec: 0.12 }]);
  paused = true;
  await sleep(180);
  assert.equal(executed.length, 0);
  assert.equal(sched.runs[0].status, 'blocked');
  paused = false;

  await sched.scheduleRule('task1', [{ id: 't1', label: 'Off', entityId: 'light.demo', action: 'turn_off', delaySec: 0.08 }], { oneTime: true });
  await sleep(150);
  assert.deepEqual(executed, ['light.demo:turn_off']);
  assert.equal(sched.isOneTimeCompleted('task1'), true);
  assert.equal((await sched.scheduleRule('task1', [{ id: 't1', label: 'Off', entityId: 'light.demo', action: 'turn_off', delaySec: 0.05 }], { oneTime: true })).reason, 'already-completed');
  assert.equal(evaluateBranchCondition('if state == on', states['light.demo']).matched, true);
  sched.dispose();
});

test('legacy compat auditor: matches stable IDs only and never auto-binds by display name', () => {
  const report = auditLegacyPlanReferences(
    {
      regions: [{ id: 'fictional-lounge', name: 'Lounge' }, { id: 'old-attic', name: 'Attic' }],
      cards: [
        { id: 'dev-1', entityId: 'light.fictional_main', name: 'Main Lamp' },
        { id: 'dev-old', entityId: 'light.renamed_main', name: 'Main Lamp' },
      ],
      pins: [{ cardId: 'dev-1' }, { cardId: 'dev-missing' }],
      furnitureCount: 2,
    },
    {
      regions: [{ id: 'fictional-lounge', name: 'Lounge' }],
      cards: [{ id: 'dev-1', entityId: 'light.fictional_main', name: 'Main Lamp' }],
      pins: [{ cardId: 'dev-1' }],
      furnitureCount: 1,
    },
  );
  assert.equal(report.autoBindByNameDisabled, true);
  assert.equal(report.issues.some((i) => i.kind === 'name_collision_no_auto_bind'), true);
});

test('HTTP v2 routes: explicit ID, offline/non-light reject, non-throwing failure receipt, duplicate 409, and cancel during executing 409', async () => {
  let devices = [
    { device_key: 'demo-light', name: '客厅灯', room: '客厅', type: 'light', online: true, state: 'on' },
    { device_key: 'offline-light', name: '离线灯', room: '书房', type: 'light', online: false, state: 'off' },
    { device_key: 'demo-sensor', name: '温度计', room: '客厅', type: 'sensor', online: true, state: '25' },
  ];
  let returnNonThrowFail = false;
  let slowExecGate = null;
  const fakeAdapter = {
    snapshot: async () => ({ updated_at: new Date().toISOString(), devices: devices.map((d) => ({ ...d })) }),
    control: async (key, cmd) => {
      if (slowExecGate) return await slowExecGate.promise;
      if (returnNonThrowFail) return { ok: false, error: 'non-throwing adapter reject' };
      const d = devices.find((x) => x.device_key === key);
      if (!d || !d.online) throw new Error('offline');
      d.state = cmd.action === 'turn_on' ? 'on' : 'off';
      return { ok: true, verified: true, device: { ...d } };
    },
  };

  const server = createApp({ mode: 'demo', adapter: fakeAdapter });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const sessRes = await fetch(`${base}/api/session`);
    const cookie = sessRes.headers.get('set-cookie').split(';')[0];
    const { csrf } = await sessRes.json();
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, Origin: base, 'X-CE-CSRF': csrf };
    const post = (p, b) => fetch(`${base}${p}`, { method: 'POST', headers, body: JSON.stringify(b) });

    assert.equal((await post('/api/v2/rules/run', { action: 'turn_off', delaySec: 1 })).status, 400);
    assert.equal((await post('/api/v2/rules/run', { device_key: 'ghost-light', action: 'turn_off', delaySec: 1 })).status, 404);
    assert.equal((await post('/api/v2/rules/run', { device_key: 'demo-sensor', action: 'turn_off', delaySec: 1 })).status, 400);
    assert.equal((await post('/api/v2/rules/run', { device_key: 'offline-light', action: 'turn_on', delaySec: 1 })).status, 409);

    // Non-throwing { ok: false } receipt MUST surface as status='failed'
    returnNonThrowFail = true;
    await post('/api/v2/rules/run', { ruleId: 'nonthrow-fail', device_key: 'demo-light', action: 'turn_off', delaySec: 0.05 });
    await sleep(160);
    const st1 = await (await fetch(`${base}/api/v2/status`, { headers: { Cookie: cookie } })).json();
    const fRun = st1.delayRuns.find((r) => r.ruleId === 'nonthrow-fail');
    assert.equal(fRun.status, 'failed');
    assert.match(fRun.reason, /non-throwing adapter reject/);
    returnNonThrowFail = false;

    // Cancel while executing -> HTTP 409 already-executing
    slowExecGate = deferred();
    const runSlow = await (await post('/api/v2/rules/run', { ruleId: 'slow-exec', device_key: 'demo-light', action: 'turn_off', delaySec: 0.04 })).json();
    await sleep(100);
    const cancelDuringExec = await post('/api/v2/rules/cancel', { runId: runSlow.runs[0].runId });
    assert.equal(cancelDuringExec.status, 409);
    const dupDuringExec = await post('/api/v2/rules/run', { ruleId: 'slow-exec', device_key: 'demo-light', action: 'turn_off', delaySec: 0.04 });
    assert.equal(dupDuringExec.status, 409);
    slowExecGate.resolve({ ok: true, verified: true });
    await sleep(60);
    slowExecGate = null;

    // Strict compat audit
    const audit = await (await post('/api/v2/compat/audit', {})).json();
    assert.equal(audit.autoBindByNameDisabled, true);
    assert.ok(audit.issues.some((i) => i.kind === 'name_collision_no_auto_bind'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
