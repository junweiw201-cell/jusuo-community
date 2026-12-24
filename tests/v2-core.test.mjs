// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDelayScheduler, evaluateBranchCondition } from '../server/delay-scheduler.mjs';
import { auditLegacyPlanReferences } from '../server/legacy-compat.mjs';
import { createApp } from '../server/app.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('delay scheduler: dry-run read-only, fresh due-time state, failure propagation, duplicate guard, cancel, pause, one-time', async () => {
  const states = {
    'cover.demo_curtain': { state: 'open', online: true, attributes: { current_position: 75 } },
    'light.demo_lamp': { state: 'on', online: true },
  };
  const executed = [];
  let paused = false;
  let shouldFail = false;

  const sched = createDelayScheduler({
    getState: async (id) => states[id],
    executeAction: async (spec) => {
      if (shouldFail) throw new Error('gateway timeout');
      executed.push(`${spec.entityId}:${spec.action}`);
    },
    canRun: () => !paused,
  });

  // 1) Read-only dry-run
  const dry = await sched.dryRun('demo-r1', [
    { id: 'a1', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.2, branchIf: 'if current_position > 10' },
  ]);
  assert.equal(dry.mutatedDevices, false);
  assert.equal(dry.steps[0].wouldRun, true);
  assert.equal(executed.length, 0);

  // 2) Real delay fires after due time
  await sched.scheduleRule('demo-r1', [
    { id: 'a1', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.12, branchIf: 'if current_position > 10' },
  ]);
  // 3) Duplicate trigger while waiting MUST be rejected
  const dup = await sched.scheduleRule('demo-r1', [
    { id: 'a1', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.12 },
  ]);
  assert.equal(dup.started, false);
  assert.equal(dup.reason, 'already-waiting');
  await sleep(220);
  assert.deepEqual(executed, ['cover.demo_curtain:close']);

  // 4) Mid-flight state change causes due-time skip
  executed.length = 0;
  await sched.scheduleRule('demo-r2', [
    { id: 'a2', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.18, branchIf: 'if current_position > 10' },
  ]);
  await sleep(50);
  states['cover.demo_curtain'] = { state: 'closed', online: true, attributes: { current_position: 0 } };
  await sleep(220);
  assert.equal(executed.length, 0);
  assert.equal(sched.runs[0].status, 'skipped');

  // 5) Execution failure MUST report status='failed', NEVER 'executed'
  shouldFail = true;
  await sched.scheduleRule('demo-fail', [
    { id: 'f1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.1 },
  ]);
  await sleep(200);
  assert.equal(sched.runs[0].status, 'failed');
  assert.match(sched.runs[0].reason, /gateway timeout/);
  shouldFail = false;

  // 6) Cancel prevents execution
  await sched.scheduleRule('demo-cancel', [
    { id: 'c1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.25 },
  ]);
  const waiting = sched.runs.find((r) => r.ruleId === 'demo-cancel' && r.status === 'waiting');
  assert.equal(sched.cancelRun(waiting.runId), true);
  await sleep(300);
  assert.equal(executed.length, 0);
  assert.equal(waiting.status, 'cancelled');

  // 7) Pause blocks at due time
  await sched.scheduleRule('demo-pause', [
    { id: 'p1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.2 },
  ]);
  paused = true;
  await sleep(260);
  assert.equal(executed.length, 0);
  assert.equal(sched.runs.find((r) => r.ruleId === 'demo-pause').status, 'blocked');
  paused = false;

  // 8) One-time task archives after single success
  await sched.scheduleRule('demo-task', [
    { id: 't1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.1 },
  ], { oneTime: true });
  await sleep(190);
  assert.deepEqual(executed, ['light.demo_lamp:turn_off']);
  assert.equal(sched.isOneTimeCompleted('demo-task'), true);
  assert.equal((await sched.scheduleRule('demo-task', [{ id: 't1', label: 'Turn off', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.05 }], { oneTime: true })).reason, 'already-completed');
  assert.equal(evaluateBranchCondition('if state == on', states['light.demo_lamp']).matched, true);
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
  assert.equal(report.matchedRooms, 1);
  assert.equal(report.matchedDevices, 1);
  assert.equal(report.matchedPins, 1);
  assert.equal(report.unmappedFurniture, 2);
  assert.ok(report.issues.some((i) => i.kind === 'name_collision_no_auto_bind'));
});

test('HTTP v2 routes: explicit ID only (no fallback), offline reject, no-light reject, failure propagation, duplicate block, cancel & mid-flight change', async () => {
  let devices = [
    { device_key: 'demo-light', name: '客厅灯', room: '客厅', type: 'light', online: true, state: 'on' },
    { device_key: 'offline-light', name: '离线灯', room: '书房', type: 'light', online: false, state: 'off' },
    { device_key: 'demo-sensor', name: '温度计', room: '客厅', type: 'sensor', online: true, state: '25' },
  ];
  let failControl = false;
  const fakeAdapter = {
    snapshot: async () => ({ updated_at: new Date().toISOString(), devices: devices.map((d) => ({ ...d })) }),
    control: async (key, cmd) => {
      if (failControl) throw new Error('simulated adapter error');
      const d = devices.find((x) => x.device_key === key);
      if (!d || !d.online) throw new Error('offline');
      d.state = cmd.action === 'turn_on' ? 'on' : 'off';
      return { ...d };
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

    // Missing device_key -> 400 (NO fallback to devices[0]!)
    assert.equal((await post('/api/v2/rules/run', { action: 'turn_off', delaySec: 1 })).status, 400);
    // Non-existent device -> 404
    assert.equal((await post('/api/v2/rules/run', { device_key: 'ghost-light', action: 'turn_off', delaySec: 1 })).status, 404);
    // Unsupported type (sensor) -> 400
    assert.equal((await post('/api/v2/rules/run', { device_key: 'demo-sensor', action: 'turn_off', delaySec: 1 })).status, 400);
    // Offline light -> 409
    assert.equal((await post('/api/v2/rules/run', { device_key: 'offline-light', action: 'turn_on', delaySec: 1 })).status, 409);

    // Dry-run matches same explicit target and does not mutate
    const dry = await (await post('/api/v2/rules/dry-run', { device_key: 'demo-light', action: 'turn_off', delaySec: 1, branchIf: 'if state == on' })).json();
    assert.equal(dry.target.device_key, 'demo-light');
    assert.equal(dry.readOnly, true);
    assert.equal(devices[0].state, 'on');

    // Duplicate trigger rejected with 409
    const run1 = await post('/api/v2/rules/run', { ruleId: 'dup-check', device_key: 'demo-light', action: 'turn_off', delaySec: 2 });
    assert.equal(run1.status, 200);
    const run2 = await post('/api/v2/rules/run', { ruleId: 'dup-check', device_key: 'demo-light', action: 'turn_off', delaySec: 2 });
    assert.equal(run2.status, 409);
    const cancel = await (await post('/api/v2/rules/cancel', { ruleId: 'dup-check' })).json();
    assert.equal(cancel.cancelled, 1);

    // Mid-flight state change causes due-time skip using FRESH snapshot
    await post('/api/v2/rules/run', { ruleId: 'midflight', device_key: 'demo-light', action: 'turn_off', delaySec: 0.2, branchIf: 'if state == on' });
    await sleep(60);
    devices[0].state = 'off';
    await sleep(220);
    const stMid = await (await fetch(`${base}/api/v2/status`, { headers: { Cookie: cookie } })).json();
    assert.equal(stMid.delayRuns.find((r) => r.ruleId === 'midflight').status, 'skipped');

    // Adapter failure accurately reported as status='failed' (NOT 'executed'!)
    devices[0].state = 'on';
    failControl = true;
    await post('/api/v2/rules/run', { ruleId: 'fail-check', device_key: 'demo-light', action: 'turn_off', delaySec: 0.1 });
    await sleep(200);
    const stFail = await (await fetch(`${base}/api/v2/status`, { headers: { Cookie: cookie } })).json();
    const failRun = stFail.delayRuns.find((r) => r.ruleId === 'fail-check');
    assert.equal(failRun.status, 'failed');
    assert.match(failRun.reason, /simulated adapter error/);

    // Strict compat audit rejects same-name collision
    const audit = await (await post('/api/v2/compat/audit', {})).json();
    assert.equal(audit.autoBindByNameDisabled, true);
    assert.ok(audit.issues.some((i) => i.kind === 'name_collision_no_auto_bind'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
