// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDelayScheduler, evaluateBranchCondition } from '../server/delay-scheduler.mjs';
import { auditLegacyPlanReferences } from '../server/legacy-compat.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('delay scheduler: dry-run is read-only, due-time branch eval, cancel, pause, and one-time once-only', async () => {
  const states = {
    'cover.demo_curtain': { state: 'open', attributes: { current_position: 75 } },
    'light.demo_lamp': { state: 'on' },
  };
  const executed = [];
  let paused = false;

  const sched = createDelayScheduler({
    getState: (id) => states[id],
    executeAction: (spec) => executed.push(`${spec.entityId}:${spec.action}`),
    canRun: () => !paused,
  });

  const dry = sched.dryRun('demo-r1', [
    { id: 'a1', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.2, branchIf: 'if current_position > 10' },
  ]);
  assert.equal(dry.mutatedDevices, false);
  assert.equal(executed.length, 0);

  sched.scheduleRule('demo-r1', [
    { id: 'a1', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.12, branchIf: 'if current_position > 10' },
  ]);
  assert.equal(executed.length, 0);
  await sleep(220);
  assert.deepEqual(executed, ['cover.demo_curtain:close']);

  executed.length = 0;
  sched.scheduleRule('demo-r2', [
    { id: 'a2', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.18, branchIf: 'if current_position > 10' },
  ]);
  await sleep(50);
  states['cover.demo_curtain'] = { state: 'closed', attributes: { current_position: 0 } };
  await sleep(200);
  assert.equal(executed.length, 0);

  states['cover.demo_curtain'] = { state: 'open', attributes: { current_position: 80 } };
  sched.scheduleRule('demo-r3', [
    { id: 'a3', label: 'Close demo curtain', entityId: 'cover.demo_curtain', action: 'close', delaySec: 0.2 },
  ]);
  const waiting = sched.runs.find((r) => r.ruleId === 'demo-r3' && r.status === 'waiting');
  assert.equal(sched.cancelRun(waiting.runId), true);
  await sleep(250);
  assert.equal(executed.length, 0);

  sched.scheduleRule('demo-r4', [
    { id: 'a4', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.2 },
  ]);
  paused = true;
  await sleep(250);
  assert.equal(executed.length, 0);
  paused = false;

  sched.scheduleRule('demo-task', [
    { id: 't1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.12 },
  ], { oneTime: true });
  await sleep(210);
  assert.deepEqual(executed, ['light.demo_lamp:turn_off']);
  assert.equal(sched.isOneTimeCompleted('demo-task'), true);
  assert.equal(
    sched.scheduleRule('demo-task', [
      { id: 't1', label: 'Turn off demo lamp', entityId: 'light.demo_lamp', action: 'turn_off', delaySec: 0.05 },
    ], { oneTime: true }).started,
    false,
  );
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
  assert.equal(report.manualReviewRequired, true);
});
