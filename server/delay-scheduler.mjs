// SPDX-License-Identifier: MPL-2.0
/**
 * Generic delayed-action scheduler with an airtight async state machine:
 *   waiting -> (re-check after async getState) -> executing (irreversible commit) -> executed | failed
 *   waiting -> cancelled | skipped | blocked (terminal; never overwritten)
 *
 * Guarantees:
 * - Cancelling while getState() is awaiting prevents execution and preserves 'cancelled'.
 * - Cancelling while executeAction() is in-flight is rejected as 'already-executing'.
 * - Duplicate triggers are blocked while an action for the same rule is 'waiting' or 'executing'.
 * - Both thrown errors and non-throwing { ok: false } / { verified: false } receipts mark 'failed'.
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
  return { matched: false, reason: `unsupported condition syntax: ${clean}` };
}

export function createDelayScheduler({ getState, executeAction, canRun, onUpdate }) {
  const runs = [];
  const timers = new Map();
  const completedOneTime = new Set();

  function emit(message) {
    if (typeof onUpdate === 'function') onUpdate([...runs], message);
  }

  function isActive(status) {
    return status === 'waiting' || status === 'executing';
  }

  function interpretFailure(outcome) {
    if (outcome && typeof outcome === 'object') {
      if (outcome.ok === false) return String(outcome.error || 'execution returned ok=false');
      if (outcome.verified === false) return String(outcome.error || 'execution readback unverified');
    }
    return null;
  }

  async function commitAndExecute(entry, a, finalize) {
    // Re-check terminal status immediately before crossing the irreversible commit boundary.
    if (entry.status !== 'waiting' && entry.status !== 'pending') return;
    entry.status = 'executing';
    entry.reason = '已进入执行阶段（不可取消）';
    emit(`Executing action ${a.label}`);

    try {
      const outcome = await executeAction(a);
      const failure = interpretFailure(outcome);
      if (failure) {
        entry.status = 'failed';
        entry.reason = failure;
        emit(`Failed action ${a.label}: ${failure}`);
      } else {
        entry.status = 'executed';
        entry.reason = '';
        emit(`Executed action ${a.label}`);
      }
    } catch (error) {
      entry.status = 'failed';
      entry.reason = String(error?.message || error || 'execution failed');
      emit(`Failed action ${a.label}: ${entry.reason}`);
    } finally {
      finalize();
    }
  }

  async function executeWithFreshChecks(entry, a, ruleId, finalize) {
    if (entry.status !== 'waiting' && entry.status !== 'pending') return;
    if (!canRun(ruleId)) {
      entry.status = 'blocked';
      entry.reason = 'rule paused or mode changed before state read';
      emit(`Blocked action ${a.label}`);
      return;
    }

    let liveState;
    try {
      liveState = await getState(a.entityId);
    } catch (err) {
      // Never overwrite a terminal 'cancelled' status that happened during async read.
      if (entry.status !== 'waiting' && entry.status !== 'pending') return;
      entry.status = 'failed';
      entry.reason = String(err?.message || 'failed to read target state');
      emit(`Failed state read for ${a.label}: ${entry.reason}`);
      return;
    }

    // CRITICAL POST-AWAIT RE-CHECK: if cancelled or paused while awaiting getState(), DO NOT EXECUTE!
    if (entry.status !== 'waiting' && entry.status !== 'pending') return;
    if (!canRun(ruleId)) {
      entry.status = 'blocked';
      entry.reason = 'rule paused or mode changed during state read';
      emit(`Blocked action ${a.label}`);
      return;
    }
    if (!liveState || liveState.online === false) {
      entry.status = 'failed';
      entry.reason = 'target device unavailable or offline';
      emit(`Failed action ${a.label}: ${entry.reason}`);
      return;
    }
    const check = evaluateBranchCondition(a.branchIf, liveState);
    if (!check.matched) {
      entry.status = 'skipped';
      entry.reason = check.reason;
      emit(`Skipped action ${a.label}: ${check.reason}`);
      finalize();
      return;
    }

    await commitAndExecute(entry, a, finalize);
  }

  async function dryRun(ruleId, actions = []) {
    const steps = [];
    for (const a of actions) {
      const liveState = await getState(a.entityId);
      const check = evaluateBranchCondition(a.branchIf, liveState);
      const delay = a.delaySec > 0 ? `[fast-forward ${a.delaySec}s] ` : '';
      steps.push({
        actionId: a.id,
        label: a.label,
        entityId: a.entityId,
        delaySec: Number(a.delaySec || 0),
        wouldRun: check.matched,
        reason: check.reason || 'unconditional',
        summary: `${delay}${a.label} (${check.matched ? 'would-run' : 'would-skip: ' + check.reason})`,
      });
    }
    return { ruleId, readOnly: true, mutatedDevices: false, steps };
  }

  async function scheduleRule(ruleId, actions = [], { oneTime = false } = {}) {
    if (!Array.isArray(actions) || actions.length === 0) {
      return { started: false, scheduled: 0, reason: 'no-actions' };
    }
    if (!canRun(ruleId)) {
      emit('Rule paused or environment read-only; execution refused');
      return { started: false, scheduled: 0, reason: 'blocked' };
    }
    if (oneTime && completedOneTime.has(ruleId)) {
      emit('One-time task already completed; duplicate execution blocked');
      return { started: false, scheduled: 0, reason: 'already-completed' };
    }
    if (runs.some((r) => r.ruleId === ruleId && isActive(r.status))) {
      emit('Rule already has an active waiting or executing action; duplicate trigger rejected');
      return { started: false, scheduled: 0, reason: 'already-active' };
    }

    let scheduled = 0;
    const finalize = () => {
      if (!oneTime) return;
      if (!runs.some((r) => r.ruleId === ruleId && isActive(r.status))) {
        const hadSuccess = runs.some((r) => r.ruleId === ruleId && r.status === 'executed');
        if (hadSuccess) {
          completedOneTime.add(ruleId);
          emit('One-time task archived after single execution');
        }
      }
    };

    for (const a of actions) {
      const delaySec = a.delaySec > 0 ? Number(a.delaySec) : 0;
      const runId = `drun_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const entry = {
        runId,
        ruleId,
        actionId: a.id,
        label: a.label,
        entityId: a.entityId,
        delaySec,
        branchIf: a.branchIf || '',
        dueAtMs: Date.now() + delaySec * 1000,
        status: delaySec > 0 ? 'waiting' : 'pending',
        reason: '',
      };
      runs.unshift(entry);
      if (runs.length > 50) runs.pop();

      if (delaySec === 0) {
        await executeWithFreshChecks(entry, a, ruleId, finalize);
        continue;
      }

      scheduled++;
      const timer = setTimeout(() => {
        timers.delete(runId);
        void executeWithFreshChecks(entry, a, ruleId, finalize);
      }, delaySec * 1000);
      timers.set(runId, timer);
    }

    if (scheduled === 0) finalize();
    return { started: true, scheduled, reason: 'ok' };
  }

  function cancelRun(runId) {
    const entry = runs.find((r) => r.runId === runId);
    if (!entry) return { cancelled: false, status: 'missing', reason: 'not-found' };
    if (entry.status === 'executing') {
      return { cancelled: false, status: 'executing', reason: 'already-executing' };
    }
    if (entry.status !== 'waiting') {
      return { cancelled: false, status: entry.status, reason: 'already-finished' };
    }
    const timer = timers.get(runId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(runId);
    }
    entry.status = 'cancelled';
    entry.reason = 'cancelled';
    emit(`Cancelled delayed action ${entry.label}`);
    return { cancelled: true, status: 'cancelled', reason: 'ok' };
  }

  function cancelRule(ruleId) {
    const targets = runs.filter((r) => r.ruleId === ruleId && isActive(r.status));
    let cancelledCount = 0;
    let executingCount = 0;
    for (const r of targets) {
      const res = cancelRun(r.runId);
      if (res.cancelled) cancelledCount++;
      else if (res.reason === 'already-executing') executingCount++;
    }
    return { cancelledCount, executingCount };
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
