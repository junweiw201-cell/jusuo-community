// SPDX-License-Identifier: MPL-2.0
/**
 * Generic delayed-action scheduler with due-time condition evaluation,
 * read-only dry-run fast-forward, cancel/pause guards, and one-time execution.
 * Contains no private data, credentials, or device-specific identifiers.
 */

export function evaluateBranchCondition(expr, stateObj) {
  const raw = String(expr ?? '').trim();
  if (!raw) return { matched: true, reason: '' };
  if (!stateObj || typeof stateObj !== 'object') {
    return { matched: false, reason: 'missing target state; skipped for safety' };
  }
  const clean = raw.replace(/^if\s+/i, '').trim();
  const numMatch = clean.match(/^(\w+)\s*(>=|<=|>|<|==|!=)\s*(-?\d+(?:\.\d+)?)$/);
  if (numMatch) {
    const [, field, op, expectedRaw] = numMatch;
    const attrs = stateObj.attributes && typeof stateObj.attributes === 'object' ? stateObj.attributes : {};
    const val = stateObj[field] !== undefined ? stateObj[field] : attrs[field];
    const actual = Number(val);
    const expected = Number(expectedRaw);
    if (Number.isNaN(actual)) return { matched: false, reason: `${field} is not numeric` };
    const matched =
      op === '>' ? actual > expected :
      op === '<' ? actual < expected :
      op === '>=' ? actual >= expected :
      op === '<=' ? actual <= expected :
      op === '==' ? actual === expected :
      actual !== expected;
    return { matched, reason: `${field}=${actual} ${op} ${expected}` };
  }
  const strMatch = clean.match(/^(\w+)\s*(==|!=)\s*['"]?([\w-]+)['"]?$/);
  if (strMatch) {
    const [, field, op, expected] = strMatch;
    const attrs = stateObj.attributes && typeof stateObj.attributes === 'object' ? stateObj.attributes : {};
    const rawVal = stateObj[field] !== undefined ? stateObj[field] : attrs[field];
    const actual = String(rawVal ?? '');
    const matched = op === '==' ? actual === expected : actual !== expected;
    return { matched, reason: `${field}=${actual} ${op} ${expected}` };
  }
  return { matched: true, reason: `condition preserved: ${clean}` };
}

export function createDelayScheduler({ getState, executeAction, canRun, onUpdate }) {
  const runs = [];
  const timers = new Map();
  const completedOneTime = new Set();

  function emit(message) {
    if (typeof onUpdate === 'function') onUpdate([...runs], message);
  }

  function dryRun(ruleId, actions = []) {
    const steps = actions.map((a) => {
      const check = evaluateBranchCondition(a.branchIf, getState(a.entityId));
      const delay = a.delaySec > 0 ? `[fast-forward ${a.delaySec}s] ` : '';
      return `${delay}${a.label} (${check.matched ? 'would-run' : 'would-skip: ' + check.reason})`;
    });
    return { ruleId, readOnly: true, mutatedDevices: false, steps };
  }

  function scheduleRule(ruleId, actions = [], { oneTime = false } = {}) {
    if (!canRun(ruleId)) {
      emit('Rule paused or environment read-only; execution refused');
      return { started: false, scheduled: 0, reason: 'blocked' };
    }
    if (oneTime && completedOneTime.has(ruleId)) {
      emit('One-time task already completed; duplicate execution blocked');
      return { started: false, scheduled: 0, reason: 'already-completed' };
    }
    let scheduled = 0;
    const finalize = () => {
      if (!oneTime) return;
      if (!runs.some((r) => r.ruleId === ruleId && r.status === 'waiting')) {
        completedOneTime.add(ruleId);
        emit('One-time task archived after single execution');
      }
    };

    for (const a of actions) {
      const delaySec = a.delaySec > 0 ? Number(a.delaySec) : 0;
      const runId = `drun_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      if (delaySec === 0) {
        const check = evaluateBranchCondition(a.branchIf, getState(a.entityId));
        if (!check.matched) {
          runs.unshift({ runId, ruleId, actionId: a.id, label: a.label, entityId: a.entityId, delaySec: 0, status: 'skipped', reason: check.reason });
          continue;
        }
        executeAction(a);
        runs.unshift({ runId, ruleId, actionId: a.id, label: a.label, entityId: a.entityId, delaySec: 0, status: 'executed' });
        continue;
      }

      scheduled++;
      const entry = {
        runId,
        ruleId,
        actionId: a.id,
        label: a.label,
        entityId: a.entityId,
        delaySec,
        branchIf: a.branchIf,
        dueAtMs: Date.now() + delaySec * 1000,
        status: 'waiting',
      };
      runs.unshift(entry);
      const timer = setTimeout(() => {
        timers.delete(runId);
        if (entry.status !== 'waiting') return;
        if (!canRun(ruleId)) {
          entry.status = 'blocked';
          entry.reason = 'rule paused or unavailable at due time';
          emit(`Blocked delayed action ${a.label}`);
          return;
        }
        const check = evaluateBranchCondition(a.branchIf, getState(a.entityId));
        if (!check.matched) {
          entry.status = 'skipped';
          entry.reason = check.reason;
          emit(`Skipped delayed action ${a.label}: ${check.reason}`);
          finalize();
          return;
        }
        executeAction(a);
        entry.status = 'executed';
        emit(`Executed delayed action ${a.label}`);
        finalize();
      }, delaySec * 1000);
      timers.set(runId, timer);
    }

    if (scheduled === 0) finalize();
    return { started: true, scheduled, reason: 'ok' };
  }

  function cancelRun(runId) {
    const entry = runs.find((r) => r.runId === runId && r.status === 'waiting');
    if (!entry) return false;
    const timer = timers.get(runId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(runId);
    }
    entry.status = 'cancelled';
    entry.reason = 'cancelled';
    emit(`Cancelled delayed action ${entry.label}`);
    return true;
  }

  function cancelRule(ruleId) {
    const waiting = runs.filter((r) => r.ruleId === ruleId && r.status === 'waiting');
    for (const r of waiting) cancelRun(r.runId);
    return waiting.length;
  }

  function resetOneTime(ruleId) {
    cancelRule(ruleId);
    completedOneTime.delete(ruleId);
  }

  function isOneTimeCompleted(ruleId) {
    return completedOneTime.has(ruleId);
  }

  function dispose() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  return { runs, dryRun, scheduleRule, cancelRun, cancelRule, resetOneTime, isOneTimeCompleted, dispose };
}
