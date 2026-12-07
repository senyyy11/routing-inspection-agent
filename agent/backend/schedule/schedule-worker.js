import { randomUUID } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { dailyActivationTime, isDailyRecurrence, localDay, nextOccurrence, occurrenceOn, sendTime } from './schedule-time.js';
import { recordDailyExecution, scheduleAudit, transaction } from './schedule-store.js';
import { changedLocation } from '../../agent/semantic/location-resolver.js';
import { scheduledRoute } from './schedules.js';
import { pointLabel } from '../../agent/route/route-selector.js';
import { AGENT_SOURCE_ID, generateAgentTaskId } from '../../agent/task-id.js';

const queue = 'inspection-schedule-tick';
const retryMs = 5 * 60_000;
const settleMs = 30 * 60_000;
const retryLimit = 6;
const terminal = new Set(['completed', 'failed', 'skipped', 'cancelled', 'superseded', 'missed']);
const resultLabels = { running: '已开始', completed: '已完成', skipped: '已跳过', failed: '执行失败', cancelled: '已取消' };
const createdStatuses = ['accepted', 'queued', 'running', 'completed', 'skipped', 'failed', 'canceled', 'cancelled', 'conflict_cancelled'];
const receiptTaskId = receipt => receipt?.taskId ?? receipt?.task_id;
const textList = value => Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;

export function scheduleWorker(store, device, clock = () => new Date(), loadCatalog) {
  async function notice(db, rule, run, text) {
    await scheduleAudit(db, rule.id, 'run_notice', { text, plannedAt: run.planned_at, timeZone: rule.config.timing.timeZone }, run.id);
  }
  async function mark(db, run, state, reason = null, next = clock()) {
    await db.query(`UPDATE inspection_schedule_runs SET state=$2, reason=$3, next_action_at=$4, updated_at=now()
      WHERE id=$1`, [run.id, state, reason, next]);
    await scheduleAudit(db, run.schedule_id, 'run_' + state, { reason }, run.id);
  }
  async function saveDetails(db, run, state, receipt) {
    const progress = Number.isInteger(receipt.progress) && receipt.progress >= 0 && receipt.progress <= 100 ? receipt.progress : null;
    const results = textList(receipt.results), alarms = textList(receipt.alarms);
    await db.query(`UPDATE inspection_schedule_runs SET progress=COALESCE($2,progress),results=COALESCE($3,results),
      alarms=COALESCE($4,alarms),started_at=CASE WHEN $5='running' THEN COALESCE(started_at,now()) ELSE started_at END,
      finished_at=CASE WHEN $6 THEN COALESCE(finished_at,now()) ELSE finished_at END WHERE id=$1`,
    [run.id, progress, results && JSON.stringify(results), alarms && JSON.stringify(alarms), state,
      ['completed', 'failed', 'skipped', 'cancelled'].includes(state)]);
  }

  async function confirmDispatch(db, run) {
    await db.query('UPDATE inspection_schedule_runs SET dispatched_at=COALESCE(dispatched_at, now()),uncertain=false WHERE id=$1', [run.id]);
    const { rows } = await db.query(`UPDATE inspection_schedule_runs SET state='superseded',updated_at=now()
      WHERE superseded_by=$1 AND state='cancelled' RETURNING id`, [run.id]);
    for (const old of rows) await scheduleAudit(db, run.schedule_id, 'run_superseded', { supersededBy: run.id }, old.id);
  }
  async function result(db, rule, run, receipt) {
    const state = { canceled: 'cancelled', conflict_cancelled: 'cancelled' }[receipt.status] ?? receipt.status;
    if (!Object.hasOwn(resultLabels, state)) return false;
    if (terminal.has(run.state)) {
      if (run.state !== state) {
        const late = { state, reason: typeof receipt.reason === 'string' ? receipt.reason : null };
        await db.query('UPDATE inspection_schedule_runs SET late_result=$2 WHERE id=$1', [run.id, late]);
        await scheduleAudit(db, rule.id, 'run_late_result', late, run.id);
      }
      return true;
    }
    if (run.state === state) {
      await db.query('UPDATE inspection_schedule_runs SET next_action_at=$2 WHERE id=$1',
        [run.id, new Date(+clock() + retryMs)]);
      await saveDetails(db, run, state, receipt);
      return true;
    }
    if (!run.dispatched_at && run.attempts > 0 && ['dispatching', 'pending_dispatch', 'unknown'].includes(run.state)) {
      await confirmDispatch(db, run);
      await db.query('UPDATE inspection_schedules SET failures=0 WHERE id=$1', [rule.id]);
    }
    if (run.state === 'cancel_pending' && ['running', 'completed'].includes(state)) {
      await blockDay(db, rule, run);
      await notice(db, rule, run, '旧任务已开始或已完成，本时段不下发替代任务。');
    }
    const reason = typeof receipt.reason === 'string' ? receipt.reason : null;
    await mark(db, run, state, reason, new Date(+clock() + retryMs));
    await saveDetails(db, run, state, receipt);
    await notice(db, rule, run, resultLabels[state] + (reason ? ' · ' + reason : ''));
    return true;
  }
  async function generate(db, rule, now) {
    let next = rule.next_planned_at;
    for (let index = 0; next && index < 12 && sendTime(rule.config.timing, next) <= now; index++) {
      const day = localDay(rule.config.timing, next);
      const id = randomUUID();
      const deviceTaskId = generateAgentTaskId();
      const slot = rule.id + ':' + next.toISOString();
      const missed = next <= now;
      const planned = next;
      next = nextOccurrence(rule.config.timing, next);
      await transaction(db, async () => {
        if (!rule.blocked_days.includes(day)) {
          const catalog = !missed && loadCatalog ? await loadCatalog(db) : null;
          const prepared = catalog ? scheduledRoute(rule.config, catalog, rule.device_id) : null;
          const skipped = prepared && !prepared.command;
          const command = prepared ? (prepared.command ?? { ...rule.config.command, points: [] }) : rule.config.command;
          const { startAt, ...payload } = command;
          let snapshot = null;
          if (prepared) {
            const { rows: [previous] } = await db.query(`SELECT route_snapshot FROM inspection_schedule_runs
              WHERE schedule_id=$1 AND route_snapshot IS NOT NULL AND planned_at<$2
              ORDER BY planned_at DESC, schedule_version DESC LIMIT 1`, [rule.id, planned]);
            const before = previous?.route_snapshot?.points ?? rule.config.routeSnapshot?.names
              ?? rule.config.command.points.map(point => ({ id: point.pointId, name: catalog.points.find(item => (item.point_id ?? item.id) === point.pointId)?.name ?? '已移除点位' }));
            const points = (prepared.locations ?? []).map(point => ({ id: point.point_id, name: point.name }));
            const beforeIds = new Set(before.map(point => point.id));
            const currentIds = new Set(points.map(point => point.id));
            const added = points.filter(point => !beforeIds.has(point.id)).map(point => point.name);
            const removed = before.filter(point => !currentIds.has(point.id))
              .map(point => pointLabel(catalog.points.find(item => (item.point_id ?? item.id) === point.id)?.name ?? point.name));
            const notices = (prepared.notices ?? []).filter(item => item.code !== 'PART_EMPTY');
            const summary = [added.length && `新增点位：${added.join('、')}`, removed.length && `移除点位：${removed.join('、')}`]
              .filter(Boolean).join('；');
            if (summary) notices.push({ code: 'ROUTE_CHANGED', text: `本次${summary}。` });
            snapshot = { resolved_points: points.map(point => point.id), points, added, removed, notices };
          }
          const reason = missed ? '已过计划执行时间' : skipped
            ? prepared.routeError?.code === 'EMPTY_SELECTION' ? '当前没有可用点位' : prepared.text : null;
          const { rows: [inserted] } = await db.query(`INSERT INTO inspection_schedule_runs
            (id,schedule_id,schedule_version,planned_at,slot_key,state,command,next_action_at,reason,route_snapshot,device_task_id)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
            WHERE NOT EXISTS (SELECT 1 FROM inspection_schedule_runs WHERE slot_key=$5
              AND state IN ('completed','failed','skipped','missed'))
            ON CONFLICT DO NOTHING RETURNING id`, [id, rule.id, rule.version, planned, slot,
            missed ? 'missed' : skipped ? 'skipped' : 'pending_dispatch', payload, now, reason, snapshot, deviceTaskId]);
          if (inserted) {
            await scheduleAudit(db, rule.id, 'run_generated', { version: rule.version, planned }, id);
            const run = { id, planned_at: planned };
            if (snapshot?.added.length || snapshot?.removed.length) {
              const text = snapshot.notices.find(item => item.code === 'ROUTE_CHANGED').text;
              await scheduleAudit(db, rule.id, 'run_route_changed', { added: snapshot.added, removed: snapshot.removed, text }, id);
              await notice(db, rule, run, skipped ? `${text} ${reason}，任务未下发。` : text);
            } else if (skipped) await notice(db, rule, run, `${reason}，任务未下发。`);
            if (missed) await notice(db, rule, { id, planned_at: planned }, '已错过计划执行时间，任务未下发。');
            else if (!skipped && rule.version > 1) {
              const { rows } = await db.query(`SELECT id,planned_at FROM inspection_schedule_runs
                WHERE schedule_id=$1 AND schedule_version<$2 AND state='cancelled' AND cancel_reason='updated'`,
              [rule.id, rule.version]);
              for (const old of rows.filter(row => localDay(rule.config.timing, row.planned_at) === day)) {
                await db.query('UPDATE inspection_schedule_runs SET superseded_by=$2,updated_at=now() WHERE id=$1', [old.id, id]);
                await scheduleAudit(db, rule.id, 'run_replacement_planned', { replacementId: id }, old.id);
              }
            }
          }
        }
        await db.query('UPDATE inspection_schedules SET next_planned_at=$2 WHERE id=$1', [rule.id, next]);
      });
    }
  }
  async function blockDay(db, rule, run) {
    const day = localDay(rule.config.timing, run.planned_at);
    await db.query('UPDATE inspection_schedules SET blocked_days=array_append(blocked_days,$2) WHERE id=$1 AND NOT ($2=ANY(blocked_days))',
      [rule.id, day]);
    if (!rule.blocked_days.includes(day)) rule.blocked_days.push(day);
  }
  async function cancelPending(db, rule, run, now) {
    if (now >= run.planned_at) {
      await transaction(db, async () => {
        await mark(db, run, 'unknown', '取消未确认，旧任务可能按原参数执行', now);
        await blockDay(db, rule, run);
        await notice(db, rule, run, '取消未确认，设备可能仍按旧内容执行。');
      });
      return;
    }
    await db.query('UPDATE inspection_schedule_runs SET cancel_attempts=cancel_attempts+1 WHERE id=$1', [run.id]);
    let receipt;
    const taskId = run.device_task_id ?? run.id;
    try { receipt = await device.call(rule.device_id, 'cancel', { taskId, cancel_scope: 'once' }); }
    catch { /* Keep the slot reserved until the device confirms cancellation. */ }
    const echoed = receiptTaskId(receipt) ?? receipt?.run_id;
    const sameTask = echoed === undefined || echoed === taskId || echoed === run.id;
    if (receipt && sameTask && ['cancelled', 'canceled'].includes(receipt.status)) {
      await transaction(db, () => mark(db, run, 'cancelled', run.cancel_reason));
      return;
    }
    if (receipt && sameTask && ['already_started', 'running', 'completed'].includes(receipt.status)) {
      await transaction(db, () => result(db, rule, run, {
        ...receipt, status: receipt.status === 'completed' ? 'completed' : 'running'
      }));
      return;
    }
    if (run.planned_at - now <= retryMs || run.cancel_attempts === 4) {
      await notice(db, rule, run, '尚未确认旧任务取消，设备可能仍按旧内容执行。');
    }
    await db.query('UPDATE inspection_schedule_runs SET reason=$2,next_action_at=$3,updated_at=now() WHERE id=$1',
      [run.id, typeof receipt?.reason === 'string' ? receipt.reason : '取消待核实', new Date(Math.min(+run.planned_at, +now + retryMs))]);
  }
  async function failDispatch(db, rule, run, reason) {
    await transaction(db, async () => {
      const state = run.uncertain ? 'unknown' : 'failed';
      await mark(db, run, state, reason, new Date(+clock() + retryMs));
      const { rows: [updated] } = await db.query(
        'UPDATE inspection_schedules SET failures=failures+1 WHERE id=$1 RETURNING failures', [rule.id]);
      const { rows } = await db.query('SELECT 1 FROM inspection_schedule_runs WHERE superseded_by=$1 LIMIT 1', [run.id]);
      await notice(db, rule, run, run.uncertain ? '下发结果待核实，设备可能已收到任务。'
        : rows.length ? '巡检更新失败，旧任务已取消，当前没有待执行任务。' : '巡检未能下发。');
      if (updated.failures >= 5) {
        await db.query("UPDATE inspection_schedules SET state='paused' WHERE id=$1", [rule.id]);
        rule.state = 'paused';
        await scheduleAudit(db, rule.id, 'rule_paused_on_failures', { text: '连续 5 次下发失败，规则已自动暂停。' });
      }
    });
  }
  async function dispatch(db, rule, run, now) {
    if (rule.state !== 'active' || run.schedule_version !== rule.version) return;
    if (now >= run.planned_at || run.attempts >= retryLimit) {
      await failDispatch(db, rule, run, now >= run.planned_at ? '已过计划时间' : '已用完重试次数');
      return;
    }
    if (!run.route_snapshot && loadCatalog && changedLocation(run.command.points, (await loadCatalog(db)).points, rule.device_id)) {
      await transaction(db, async () => {
        const reason = '点位坐标、检测能力或可用状态已变化，请重新核对定时规则。';
        await mark(db, run, run.uncertain ? 'unknown' : 'skipped', reason, new Date(+now + retryMs));
        await notice(db, rule, run, reason);
      });
      return;
    }
    // Save before sending so a crash retries the same device idempotency key (the platform-minted taskId).
    const taskId = run.device_task_id ?? generateAgentTaskId();
    await db.query(`UPDATE inspection_schedule_runs SET state='dispatching',uncertain=true,device_task_id=$3,
      attempts=attempts+1,next_action_at=$2,updated_at=now() WHERE id=$1`, [run.id, new Date(+now + retryMs), taskId]);
    run.device_task_id = taskId;
    await scheduleAudit(db, rule.id, 'run_dispatch_attempt', { attempt: run.attempts + 1 }, run.id);
    let receipt;
    let uncertain = run.uncertain;
    let reason;
    try {
      if (!device.isReady()) {
        reason = '下发连接不可用';
      } else {
        receipt = await device.call(rule.device_id, 'create', {
          ...run.command,
          global_detections: Array.isArray(run.command.global_detections) ? run.command.global_detections : [],
          taskId,
          startAt: run.planned_at.toISOString(),
          is_daily: false,
          source_id: AGENT_SOURCE_ID
        });
        if (receipt.status !== 'rejected' && (receiptTaskId(receipt) ?? receipt.run_id) === taskId
          && createdStatuses.includes(receipt.status)) {
          await transaction(db, async () => {
            await confirmDispatch(db, run);
            await db.query('UPDATE inspection_schedules SET failures=0 WHERE id=$1', [rule.id]);
            if (!await result(db, rule, run, receipt)) await mark(db, run, 'dispatched', null, run.planned_at);
          });
          return;
        }
        uncertain ||= receipt.status !== 'rejected';
        reason = receipt.reason ?? '未收到可确认的任务回执';
      }
    } catch (error) {
      uncertain ||= !error.notSent;
      reason = '设备回执未确认';
    }
    run.uncertain = uncertain;
    await db.query('UPDATE inspection_schedule_runs SET uncertain=$2 WHERE id=$1', [run.id, uncertain]);
    if (run.attempts + 1 >= retryLimit) await failDispatch(db, rule, run, reason);
    else await mark(db, run, 'pending_dispatch', reason, new Date(Math.min(+run.planned_at, +now + retryMs)));
  }
  async function reconcile(db, rule, run, now) {
    try {
      const taskId = run.device_task_id ?? run.id;
      const receipt = await device.call(rule.device_id, 'status', { taskId, limit: 1 });
      if (await transaction(db, () => result(db, rule, run, receipt))) return;
      if (run.state === 'unknown' && !run.cancel_reason && now < run.planned_at
        && (receiptTaskId(receipt) ?? receipt.run_id) === taskId && ['accepted', 'queued'].includes(receipt.status)) {
        await transaction(db, async () => {
          await confirmDispatch(db, run);
          await db.query('UPDATE inspection_schedules SET failures=0 WHERE id=$1', [rule.id]);
          await mark(db, run, 'dispatched', null, run.planned_at);
        });
        return;
      }
    } catch { /* Use the same reconciliation deadline after a transport failure. */ }
    if (now - run.planned_at >= settleMs && run.state !== 'unknown') {
      await mark(db, run, 'unknown', '超过结果核对时间，尚未取得设备结果', new Date(+now + retryMs));
      await notice(db, rule, run, '超过结果核对时间，任务状态未知。');
    } else {
      await db.query('UPDATE inspection_schedule_runs SET next_action_at=$2 WHERE id=$1', [run.id, new Date(+now + retryMs)]);
    }
  }
  async function nativeCancelOutcome(db, rule, taskId, scope, date) {
    let receipt;
    try {
      receipt = await device.call(rule.device_id, 'cancel', { taskId, cancel_scope: scope, ...(date && { date }) });
    } catch { return null; }
    return receipt;
  }
  // Category 1: one create(is_daily=true) per rule; the dog repeats it, so only cancellation/skip/archive remain here.
  async function tickNativeCancel(db, rule) {
    if (rule.device_sync_state !== 'cancel_pending' || !rule.pending_cancel_task_id) return;
    const receipt = await nativeCancelOutcome(db, rule, rule.pending_cancel_task_id, 'all');
    if (!receipt || !['canceled', 'cancelled', 'unknown', 'completed'].includes(receipt.status)) return;
    const updating = rule.state === 'updating';
    const next = updating ? (rule.is_daily ? 'pending_sync' : null) : 'cancelled';
    await db.query(`UPDATE inspection_schedules SET pending_cancel_task_id=NULL,pending_cancel_reason=NULL,device_sync_state=$2 WHERE id=$1`,
      [rule.id, next]);
    rule.device_sync_state = next;
    rule.pending_cancel_task_id = null;
    await scheduleAudit(db, rule.id, 'daily_rule_cancelled', { taskId: receipt.taskId ?? receipt.task_id ?? null });
  }
  async function tickNativeSkips(db, rule) {
    if (!rule.pending_skip_days?.length || !rule.device_task_id || rule.device_sync_state !== 'synced') return;
    for (const day of [...rule.pending_skip_days]) {
      const receipt = await nativeCancelOutcome(db, rule, rule.device_task_id, 'once', day);
      if (!receipt) continue;
      const done = ['canceled', 'cancelled', 'skipped'].includes(receipt.status);
      const started = ['already_started', 'running', 'completed'].includes(receipt.status);
      if (!done && !started) continue;
      await db.query('UPDATE inspection_schedules SET pending_skip_days=array_remove(pending_skip_days,$2) WHERE id=$1', [rule.id, day]);
      const text = done ? `仅取消 ${day} 当次巡检，后续每日继续执行。` : `${day} 的巡检已开始或已完成，未能取消本次。`;
      await scheduleAudit(db, rule.id, 'run_notice', { text, plannedAt: null, timeZone: rule.config.timing.timeZone });
      if (done) {
        await db.query(`UPDATE inspection_schedule_runs SET state='cancelled',updated_at=now() WHERE schedule_id=$1 AND execution_key=$2`,
          [rule.id, `${rule.device_task_id}:skip:${day}`]);
      }
      if (started) {
        await db.query(`UPDATE inspection_schedule_runs SET state=$3,reason=$4,updated_at=now() WHERE schedule_id=$1 AND execution_key=$2`,
          [rule.id, `${rule.device_task_id}:skip:${day}`, receipt.status === 'completed' ? 'completed' : 'running', '取消时设备已开始执行']);
      }
    }
  }
  async function tickNativeActivation(db, rule, now) {
    if (rule.state !== 'active' || rule.device_sync_state !== 'pending_sync') return;
    if (+dailyActivationTime(rule.config.timing, now) > +now) return;
    const taskId = rule.device_task_id ?? generateAgentTaskId();
    if (taskId !== rule.device_task_id) await db.query('UPDATE inspection_schedules SET device_task_id=$2 WHERE id=$1', [rule.id, taskId]);
    const first = occurrenceOn(rule.config.timing, rule.config.timing.startsOn) ?? nextOccurrence(rule.config.timing, now);
    let receipt, reason;
    try {
      if (!device.isReady()) reason = '下发连接不可用';
      else {
        const timing = rule.config.timing;
        const executeTime = timing.executeTime ?? `${String(timing.hour).padStart(2, '0')}:${String(timing.minute).padStart(2, '0')}`;
        receipt = await device.call(rule.device_id, 'create', {
          ...rule.config.command,
          global_detections: Array.isArray(rule.config.command.global_detections) ? rule.config.command.global_detections : [],
          taskId,
          startAt: (first ?? now).toISOString(),
          is_daily: true,
          execute_time: executeTime,
          source_id: AGENT_SOURCE_ID
        });
        if (receipt.status !== 'rejected' && (receiptTaskId(receipt) ?? taskId) === taskId && createdStatuses.includes(receipt.status)) {
          await db.query(`UPDATE inspection_schedules SET device_task_id=$2,device_sync_state='synced',failures=0 WHERE id=$1`, [rule.id, taskId]);
          rule.device_sync_state = 'synced';
          await scheduleAudit(db, rule.id, 'daily_rule_synced', { taskId });
          return;
        }
        reason = receipt.reason ?? '未收到可确认的任务回执';
      }
    } catch { reason = '设备回执未确认'; }
    const { rows: [updated] } = await db.query('UPDATE inspection_schedules SET failures=failures+1 WHERE id=$1 RETURNING failures', [rule.id]);
    await scheduleAudit(db, rule.id, 'daily_rule_sync_failed', { reason, failures: updated.failures });
    if (updated.failures >= 5) {
      await db.query("UPDATE inspection_schedules SET state='paused',device_sync_state='failed' WHERE id=$1", [rule.id]);
      rule.state = 'paused';
      await scheduleAudit(db, rule.id, 'rule_paused_on_failures', { text: '每日任务连续 5 次下发失败，规则已自动暂停。' });
    }
  }
  async function tickRule(db, ruleId) {
    const { rows: [rule] } = await db.query('SELECT * FROM inspection_schedules WHERE id=$1', [ruleId]);
    if (!rule) return;
    const now = clock();
    const daily = Boolean(rule.is_daily ?? isDailyRecurrence(rule.config?.timing));
    await tickNativeCancel(db, rule);
    const { rows: cancelling } = await db.query(`SELECT * FROM inspection_schedule_runs
      WHERE schedule_id=$1 AND state='cancel_pending' AND execution_key IS NULL AND next_action_at<=$2 ORDER BY planned_at LIMIT 12`, [ruleId, now]);
    for (const run of cancelling) await cancelPending(db, rule, run, clock());
    if (rule.state === 'updating') {
      const { rows } = await db.query("SELECT 1 FROM inspection_schedule_runs WHERE schedule_id=$1 AND state='cancel_pending' AND execution_key IS NULL LIMIT 1", [ruleId]);
      if (!rows.length && rule.device_sync_state !== 'cancel_pending') {
        await db.query("UPDATE inspection_schedules SET state='active' WHERE id=$1", [ruleId]);
        rule.state = 'active';
        await scheduleAudit(db, ruleId, 'rule_update_effective', { version: rule.version });
      }
    }
    if (rule.state === 'active' && rule.config.timing.endsOn && localDay(rule.config.timing, now) > rule.config.timing.endsOn) {
      await db.query("UPDATE inspection_schedules SET state='expired' WHERE id=$1", [ruleId]);
      rule.state = 'expired';
      await scheduleAudit(db, ruleId, 'rule_expired', { version: rule.version });
    }
    if (daily) {
      await tickNativeSkips(db, rule);
      await tickNativeActivation(db, rule, now);
      return;
    }
    if (rule.state === 'active') await generate(db, rule, now);
    const { rows: runs } = await db.query(`SELECT * FROM inspection_schedule_runs WHERE schedule_id=$1 AND next_action_at<=$2
      AND execution_key IS NULL AND state IN ('pending_dispatch','dispatching','dispatched','running','unknown') ORDER BY next_action_at LIMIT 12`, [ruleId, now]);
    for (const run of runs) {
      if (['pending_dispatch','dispatching'].includes(run.state)) await dispatch(db, rule, run, clock());
      else await reconcile(db, rule, run, clock());
    }
  }
  let lastCleanupAt = 0;
  async function cleanupExpired(now) {
    if (+now - lastCleanupAt < 24 * 60 * 60 * 1000) return;
    lastCleanupAt = +now;
    await store.pool.query("DELETE FROM inspection_schedule_proposals WHERE expires_at < $1::timestamptz - interval '1 day'", [now]).catch(() => {});
    await store.pool.query("DELETE FROM inspection_requests WHERE updated_at < $1::timestamptz - interval '30 days' AND record->>'state' NOT IN ('pending','queued')", [now]).catch(() => {});
  }
  return {
    async tick() {
      const now = clock();
      const { rows } = await store.pool.query(`SELECT id FROM inspection_schedules s
        WHERE state IN ('active','updating') OR device_sync_state='cancel_pending' OR cardinality(pending_skip_days)>0
          OR EXISTS (SELECT 1 FROM inspection_schedule_runs r
          WHERE r.schedule_id=s.id AND r.execution_key IS NULL AND r.state IN ('dispatched','running','cancel_pending','unknown') AND r.next_action_at<=$1)`, [now]);
      for (const { id: ruleId } of rows) await store.locked(ruleId, db => tickRule(db, ruleId), true);
      await cleanupExpired(now);
    },
    async onResult(deviceId, receipt) {
      const taskId = receiptTaskId(receipt);
      const legacyRun = typeof receipt?.run_id === 'string' && /^[a-f0-9-]{36}$/.test(receipt.run_id) ? receipt.run_id : null;
      if (typeof taskId !== 'string' && !legacyRun) return;
      const { rows: [target] } = await store.pool.query(`SELECT r.schedule_id,r.id FROM inspection_schedule_runs r
        JOIN inspection_schedules s ON s.id=r.schedule_id WHERE s.device_id=$1 AND r.execution_key IS NULL
          AND (r.device_task_id=$2 OR r.id::text=$3) LIMIT 1`, [deviceId, taskId ?? null, legacyRun]);
      if (target) {
        await store.locked(target.schedule_id, async db => {
          const { rows: [run] } = await db.query('SELECT * FROM inspection_schedule_runs WHERE id=$1', [target.id]);
          const { rows: [rule] } = await db.query('SELECT * FROM inspection_schedules WHERE id=$1', [target.schedule_id]);
          await transaction(db, () => result(db, rule, run, receipt));
        });
        return;
      }
      if (typeof taskId !== 'string') return;
      const { rows: [daily] } = await store.pool.query(`SELECT id FROM inspection_schedules
        WHERE device_id=$1 AND is_daily AND device_task_id=$2`, [deviceId, taskId]);
      if (!daily) return;
      await store.locked(daily.id, async db => {
        const { rows: [rule] } = await db.query('SELECT * FROM inspection_schedules WHERE id=$1', [daily.id]);
        await transaction(db, () => recordDailyExecution(db, rule, receipt, taskId));
      });
    }
  };
}

export async function startScheduleQueue(connectionString, worker) {
  const boss = new PgBoss({ connectionString, schema: 'inspection_jobs' });
  boss.on('error', error => console.error('Schedule queue:', error.code ?? error.name));
  try {
    await boss.start();
    await boss.createQueue(queue, { policy: 'singleton', retryLimit: 2, retryDelay: 30 });
    await boss.schedule(queue, '* * * * *');
    await boss.work(queue, async () => worker.tick());
    await boss.send(queue, {});
    return () => boss.stop();
  } catch (error) {
    await boss.stop();
    throw error;
  }
}
