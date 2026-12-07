import { randomUUID } from 'node:crypto';
import { commandKey, prepareInspection } from '../../agent/draft/workflow.js';
import { localDay, nextOccurrence, occurrenceOn, validateRecurrence, isDailyRecurrence } from './schedule-time.js';
import { recordDailyExecution, scheduleAudit, transaction } from './schedule-store.js';
import { generateAgentTaskId } from '../../agent/task-id.js';
import { changedLocation } from '../../agent/semantic/location-resolver.js';
import { migrateRoute, pointLabel } from '../../agent/route/route-selector.js';
import { routeHash } from '../../harness/confirmation-guard.js';
import { priorities } from '../../agent/inspection-skill.js';

export const scheduleProblem = (status, message) => Object.assign(new Error(message), { status });
const limit = 30;
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function withRoutePreview(proposal, prepared) {
  const { startAt, ...command } = prepared.command;
  const { timing, ...params } = prepared.draft;
  const { locations, groups, pointStates, routeDiff } = prepared;
  const global_detections = prepared.global_detections ?? command.global_detections ?? [];
  const globalDetectionLabels = prepared.globalDetectionLabels ?? [];
  const notices = [...prepared.notices];
  const daily = Boolean(proposal.config?.is_daily);
  if (daily) notices.push({ code: 'DAILY_STATIC_ROUTE',
    text: '每日任务将在规则生效时一次性下发至设备，后续由设备每日自动执行，不再每日重算点位路线。' });
  return { ...proposal,
    config: { ...proposal.config, params, command: { ...command, global_detections }, routeSnapshot: {
      route: params.route, resolved_points: command.points.map(point => point.pointId), groups,
      notices: prepared.notices.map(item => item.code), names: locations.map(p => ({ id: p.point_id, name: p.name })),
      route_snapshot_hash: routeHash(commandKey(command, 'immediate'), pointStates), expanded_at: new Date().toISOString()
    } },
    details: { ...proposal.details, points: locations.map(point => point.name), locations, global_detections, globalDetectionLabels, groups, notices, routeDiff,
      fixedRoute: params.routeState?.origin === 'edited',
      dynamicRoute: !daily && params.routeState?.origin !== 'edited' && params.route.selectors.some(selector => selector.mode !== 'explicit'), count: command.count, priority: command.priority,
      priority_source: params.priority_source }
  };
}

export function scheduledRoute(config, catalog, deviceId) {
  const params = migrateRoute(config.params ?? {});
  // Older rules already authorized an exact command, so migrate its IDs as a fixed selection.
  const draft = params.route?.selectors && config.routeSnapshot ? params : migrateRoute({ ...config.params, route: 'custom',
    points: config.command.points.map(point => ({ point: point.pointId, pointId: point.pointId })) });
  return prepareInspection({ ...draft, timing: 'immediate' }, catalog, deviceId, undefined, { dynamic: true, warn: false });
}

export function scheduleService(store, defaultCatalog, enabled, siteTimeZone = 'Asia/Shanghai', loadCatalog = () => defaultCatalog) {
  const { pool } = store;
  async function find(id, db = pool) {
    if (!validId.test(id ?? '')) throw scheduleProblem(404, '未找到定时规则。');
    const { rows: [rule] } = await db.query('SELECT * FROM inspection_schedules WHERE id=$1', [id]);
    if (!rule || rule.state === 'deleted') throw scheduleProblem(404, '未找到定时规则。');
    return rule;
  }

  async function propose({ deviceId, recurrence, params, scheduleId, baseVersion, uiScopeArea }) {
    const catalog = await loadCatalog();
    if (!catalog.devices.some(device => device.id === deviceId)) throw scheduleProblem(400, '请选择已配置设备。');
    if (!params || typeof params !== 'object' || Array.isArray(params)
      || (params.count != null && (!Number.isInteger(params.count) || params.count < 1 || params.count > 20))
      || (params.priority != null && !priorities.includes(params.priority))
      || (params.points != null && (!Array.isArray(params.points)
        || params.points.some(point => !point || typeof point.point !== 'string')))) {
      throw scheduleProblem(400, '请核对点位、执行次数和优先级。');
    }
    const rule = scheduleId ? await find(scheduleId) : null;
    if (rule && (rule.device_id !== deviceId || rule.version !== baseVersion)) {
      throw scheduleProblem(409, '规则已变化，请刷新后重新编辑。');
    }
    if (rule && !params.route && !params.points) params = { ...rule.config.params, ...params };
    else if (rule && params.priority == null) params = { ...params, priority: rule.config.command.priority,
      priority_source: rule.config.params?.priority_source ?? 'unknown' };
    const fields = Object.fromEntries([
      'route', 'routeState', 'points', 'area', 'detection', 'detections', 'global_detections', 'point_assignments', 'disable_fire', 'taskDetections', 'defaultNotices',
      'count', 'priority', 'priority_source', 'routeBindings', 'routeScopeArea'
    ].filter(key => Object.hasOwn(params, key)).map(key => [key, params[key]]));
    const prepared = prepareInspection({ ...fields, timing: 'immediate' }, catalog, deviceId, undefined, { displayScopeArea: uiScopeArea });
    let timing;
    try { timing = validateRecurrence(recurrence, { defaultTimeZone: siteTimeZone }); }
    catch (error) {
      if (prepared.routeError) throw Object.assign(scheduleProblem(400, prepared.text), {
        routeError: prepared.routeError, candidateDraft: prepared.candidateDraft });
      const { timing: _, ...incompleteDraft } = prepared.draft ?? fields;
      throw Object.assign(scheduleProblem(400, error.message), {
        incompleteDraft,
        ...(Array.isArray(error.missingFields) && { missingFields: error.missingFields })
      });
    }
    if (!prepared.command) throw Object.assign(scheduleProblem(400, prepared.text), {
      routeError: prepared.routeError, candidateDraft: prepared.candidateDraft, ...(prepared.routeError ? {} : { incompleteDraft: fields })
    });
    if (!nextOccurrence(timing, new Date())) throw scheduleProblem(400, '规则有效期内没有未来的执行时间。');
    const isDaily = Boolean(timing.isDaily);
    const preview = withRoutePreview({
      scheduleId: rule?.id ?? randomUUID(), baseVersion: rule?.version ?? 0, deviceId, uiScopeArea,
      config: { timing, is_daily: isDaily, policy: { dispatchMode: isDaily ? 'device_daily' : 'platform_pre_dispatch',
        leadCalendarDays: isDaily ? 0 : 1, retries: 5,
        retryIntervalMinutes: 5, pauseAfterFailedRuns: 5, resultDeadlineMinutes: 30 } },
      details: {
        device: catalog.devices.find(device => device.id === deviceId).name, recurrence: timing.label,
        startsOn: timing.startsOn, endsOn: timing.endsOn, isDaily,
        previousPoints: rule?.config.command.points.map(point => pointLabel(catalog.points.find(item => (item.point_id ?? item.id) === point.pointId)?.name ?? '已移除点位'))
      }
    }, prepared);
    if (isDaily) {
      preview.details = { ...preview.details, dynamicRoute: false };
    }
    return preview;
  }

  function recheck(proposal, catalog) {
    const { config, deviceId, uiScopeArea } = proposal;
    if (!config.routeSnapshot) return changedLocation(config.command.points, catalog.points, deviceId)
      ? { error: '巡检点位已变化，请重新核对规则。' } : {};
    const prepared = prepareInspection({ ...config.params, timing: 'immediate' }, catalog, deviceId, undefined,
      { warn: false, displayScopeArea: uiScopeArea });
    if (!prepared.command) return { error: `点位发生变化。${prepared.text}` };
    if (routeHash(commandKey(prepared.command, 'immediate'), prepared.pointStates) !== config.routeSnapshot.route_snapshot_hash) {
      return { refresh: withRoutePreview(proposal, prepared) };
    }
    return {};
  }

  async function queueCancellation(db, id, reason) {
    await db.query(`UPDATE inspection_schedule_runs SET state='cancelled', reason=$2, cancel_reason=$2, updated_at=now()
      WHERE schedule_id=$1 AND state='pending_dispatch' AND attempts=0`, [id, reason]);
    await db.query(`UPDATE inspection_schedule_runs SET state='cancel_pending', cancel_reason=$2,
      cancel_attempts=0, next_action_at=now(), updated_at=now()
      WHERE schedule_id=$1 AND planned_at>now()
        AND state IN ('pending_dispatch','dispatching','dispatched','unknown','cancel_pending')`, [id, reason]);
  }

  async function activate(db, proposal) {
    if (!enabled) throw scheduleProblem(409, '当前设备连接未启用定时任务协议。');
    const { scheduleId: id, baseVersion, deviceId, config } = proposal;
    const checked = recheck(proposal, await loadCatalog(db));
    if (checked.error || checked.refresh) throw scheduleProblem(409, checked.error ?? '点位发生变化，请重新确认。');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 4317))', [id]);
    const next = nextOccurrence(config.timing, new Date());
    if (!next) throw scheduleProblem(409, '规则有效期内已没有未来的执行时间。');
    const isDaily = Boolean(config.is_daily ?? isDailyRecurrence(config.timing));
    if (baseVersion) {
      const current = await find(id, db);
      if (current.version !== baseVersion || current.state === 'updating') throw scheduleProblem(409, '规则已变化或正在替换任务。');
      const nextState = current.state === 'paused' ? 'paused' : 'updating';
      const newTaskId = isDaily ? generateAgentTaskId() : null;
      const cancelNative = current.is_daily && current.device_task_id && !['cancelled', 'failed'].includes(current.device_sync_state);
      if (!current.is_daily) await queueCancellation(db, id, 'updated');
      const { rows } = await db.query(
        `SELECT planned_at FROM inspection_schedule_runs WHERE schedule_id=$1
         AND (state='running' OR (state IN ('completed','skipped','unknown','dispatched') AND planned_at<=now()
           AND planned_at>=now()-interval '2 days'))`, [id]);
      const days = rows.map(row => localDay(config.timing, row.planned_at));
      await db.query(`UPDATE inspection_schedules SET version=version+1,state=$5,config=$2,
        next_planned_at=$3,failures=0,blocked_days=blocked_days || $4::text[],is_daily=$6,device_task_id=$7,
        device_sync_state=$8,pending_cancel_task_id=CASE WHEN $9 THEN device_task_id ELSE pending_cancel_task_id END,
        pending_cancel_reason=CASE WHEN $9 THEN 'updated' ELSE pending_cancel_reason END,pending_skip_days='{}' WHERE id=$1`,
      [id, config, next, days, nextState, isDaily, newTaskId, cancelNative ? 'cancel_pending' : isDaily ? 'pending_sync' : null, cancelNative]);
    } else {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 4317))', ['schedule-limit:' + deviceId]);
      const { rows: [count] } = await db.query(
        "SELECT count(*)::int AS total FROM inspection_schedules WHERE device_id=$1 AND state NOT IN ('deleted','expired')", [deviceId]);
      if (count.total >= limit) throw scheduleProblem(409, '此设备已有 30 条规则，请先整理现有规则。');
      await db.query(`INSERT INTO inspection_schedules(id,device_id,version,state,config,next_planned_at,is_daily,device_task_id,device_sync_state)
        VALUES ($1,$2,1,'active',$3,$4,$5,$6,$7)`,
      [id, deviceId, config, next, isDaily, isDaily ? generateAgentTaskId() : null, isDaily ? 'pending_sync' : null]);
    }
    await db.query('INSERT INTO inspection_schedule_versions(schedule_id,version,config) VALUES ($1,$2,$3)',
      [id, baseVersion + 1, config]);
    await scheduleAudit(db, id, baseVersion ? 'rule_updated' : 'rule_created', { version: baseVersion + 1 });
  }

  return {
    enabled, siteTimeZone, occurrenceOn, propose, activate, recheck, get: find,
    async matchRuns(deviceId, runIds) {
      const { rows } = await pool.query(`SELECT r.id::text AS "platformRunId",r.device_task_id AS "deviceTaskId",
        COALESCE(r.device_task_id, r.id::text) AS "taskId",r.command,r.state AS status,
        r.route_snapshot, r.updated_at AS "updatedAt", v.config FROM inspection_schedule_runs r
        JOIN inspection_schedules s ON s.id=r.schedule_id JOIN inspection_schedule_versions v
          ON v.schedule_id=r.schedule_id AND v.version=r.schedule_version
        WHERE s.device_id=$1 AND (r.id::text=ANY($2::text[]) OR r.device_task_id=ANY($2::text[])
          OR (r.state='dispatched' AND r.planned_at>now()))`, [deviceId, runIds]);
      const { rows: dailies } = await pool.query(`SELECT s.id::text AS "scheduleId",s.device_task_id AS "deviceTaskId",
        s.device_task_id AS "taskId",s.config,s.state AS "ruleState",now() AS "updatedAt"
        FROM inspection_schedules s
        WHERE s.device_id=$1 AND s.is_daily AND s.device_task_id=ANY($2::text[])`, [deviceId, runIds]);
      const summary = (config, command, names) => ({
        route: config.params?.route,
        global_detections: command?.global_detections ?? [],
        prioritySnapshot: { priority: command?.priority, priority_source: config.params?.priority_source },
        points: names?.map((point, index) => ({
          name: point.name,
          detections: command?.points?.[index]?.detections ?? [],
          detection: command?.points?.[index]?.detection
        }))
      });
      return [...rows.map(row => ({ ...row, schedule: true, summary: summary(row.config, row.command,
        row.route_snapshot?.points ?? row.config.routeSnapshot?.names) })),
      ...dailies.map(row => ({ ...row, platformRunId: row.deviceTaskId, command: row.config.command, status: 'dispatched',
        schedule: true, isDaily: true, summary: summary(row.config, row.config.command, row.config.routeSnapshot?.names) }))];
    },
    async cancelOccurrence(id, dayInput) {
      return store.locked(id, db => transaction(db, async () => {
        const rule = await find(id, db);
        const timing = rule.config.timing;
        const day = dayInput ?? localDay(timing, new Date());
        if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw scheduleProblem(400, '请提供有效的日期。');
        if (!['active', 'updating', 'paused'].includes(rule.state)) throw scheduleProblem(409, '该规则当前不能取消单次执行。');
        await db.query('UPDATE inspection_schedules SET blocked_days=array_append(blocked_days,$2) WHERE id=$1 AND NOT ($2=ANY(blocked_days))', [id, day]);
        if (rule.is_daily) {
          const key = `${rule.device_task_id ?? rule.id}:skip:${day}`;
          const planned = occurrenceOn(timing, day) ?? new Date();
          const native = rule.device_task_id && rule.device_sync_state === 'synced';
          if (native) {
            await db.query(`UPDATE inspection_schedules SET pending_skip_days=array_append(pending_skip_days,$2)
              WHERE id=$1 AND NOT ($2=ANY(pending_skip_days))`, [id, day]);
          }
          await db.query(`INSERT INTO inspection_schedule_runs(id,schedule_id,schedule_version,planned_at,slot_key,state,command,
              next_action_at,reason,cancel_reason,device_task_id,execution_key)
            VALUES ($1,$2,$3,$4,$5,$8,$6,now(),'仅取消本次（当天）','skip_once',$7,$5)
            ON CONFLICT DO NOTHING`, [randomUUID(), id, rule.version, planned, key, rule.config.command, rule.device_task_id,
            native ? 'cancel_pending' : 'cancelled']);
        } else {
          const { rows } = await db.query(`SELECT id,planned_at,state,attempts FROM inspection_schedule_runs
            WHERE schedule_id=$1 AND state IN ('pending_dispatch','dispatching','dispatched','running','unknown')`, [id]);
          for (const run of rows.filter(item => localDay(timing, item.planned_at) === day)) {
            if (run.state === 'pending_dispatch' && run.attempts === 0) {
              await db.query(`UPDATE inspection_schedule_runs SET state='cancelled',reason='仅取消本次（当天）',cancel_reason='skip_once',
                updated_at=now() WHERE id=$1`, [run.id]);
            } else {
              await db.query(`UPDATE inspection_schedule_runs SET state='cancel_pending',cancel_reason='skip_once',cancel_attempts=0,
                next_action_at=now(),updated_at=now() WHERE id=$1`, [run.id]);
            }
          }
        }
        await scheduleAudit(db, id, 'rule_skip_once', { day, isDaily: Boolean(rule.is_daily) });
        return { scheduleId: id, day, isDaily: Boolean(rule.is_daily) };
      }));
    },
    async list(includeDeleted = false) {
      const { rows } = await pool.query("SELECT * FROM inspection_schedules WHERE $1 OR state<>'deleted' ORDER BY created_at DESC", [includeDeleted]);
      const catalog = await loadCatalog();
      const { rows: changes } = await pool.query(`SELECT DISTINCT ON (schedule_id) schedule_id,detail
        FROM inspection_schedule_audit WHERE event='run_route_changed' ORDER BY schedule_id,id DESC`);
      const latest = new Map(changes.map(row => [row.schedule_id, row.detail]));
      return rows.map(rule => {
        const timing = rule.config.timing;
        let next = ['active', 'updating'].includes(rule.state) ? nextOccurrence(timing, new Date()) : null;
        while (next && rule.blocked_days.includes(localDay(timing, next))) next = nextOccurrence(timing, next);
        const currentRoute = scheduledRoute(rule.config, catalog, rule.device_id);
        return { ...rule, nextExecutionAt: next, currentPoints: currentRoute.locations?.map(point => point.name) ?? [],
          latestRouteChange: latest.get(rule.id) };
      });
    },
    async runs(id, { limit: max = 400, from, to } = {}) {
      if (!validId.test(id ?? '')) throw scheduleProblem(404, '未找到定时规则。');
      const count = Number.isInteger(max) ? Math.min(Math.max(max, 1), 500) : 400;
      const { rows } = await pool.query(
        `SELECT * FROM inspection_schedule_runs WHERE schedule_id=$1 AND ($3::timestamptz IS NULL OR planned_at>=$3)
         AND ($4::timestamptz IS NULL OR planned_at<=$4)
         ORDER BY planned_at DESC, schedule_version DESC, updated_at DESC LIMIT $2`, [id, count, from ?? null, to ?? null]);
      return rows;
    },
    async syncDailyExecutions(scheduleId, deviceTaskId, executions) {
      const list = Array.isArray(executions) ? executions : [];
      if (!validId.test(scheduleId ?? '') || !deviceTaskId || !list.length) return 0;
      return store.locked(scheduleId, db => transaction(db, async () => {
        const rule = await find(scheduleId, db);
        let saved = 0;
        for (const entry of list) saved += await recordDailyExecution(db, rule, entry, deviceTaskId) ? 1 : 0;
        return saved;
      }));
    },
    async notifications() {
      const { rows } = await pool.query(`SELECT id,schedule_id,run_id,event,detail,created_at
        FROM inspection_schedule_audit WHERE event IN ('run_notice','rule_paused_on_failures')
        ORDER BY id DESC LIMIT 30`);
      return rows;
    },
    async makeProposal(input) {
      const { routeBindings, routeScopeArea, priority_source, ...params } = input.params ?? {};
      if (Object.hasOwn(params, 'priority')) params.priority_source = 'user';
      const proposal = await propose({ ...input, params });
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + 60_000);
      await pool.query('INSERT INTO inspection_schedule_proposals(id,payload,expires_at) VALUES ($1,$2,$3)',
        [id, proposal, expiresAt]);
      return { id, details: proposal.details, expiresAt };
    },
    async confirm(id) {
      if (!validId.test(id ?? '')) throw scheduleProblem(404, '未找到确认卡片。');
      const db = await pool.connect();
      try {
        return await transaction(db, async () => {
          const { rows: [row] } = await db.query(`SELECT payload FROM inspection_schedule_proposals
            WHERE id=$1 AND confirmed_at IS NULL AND expires_at>now() FOR UPDATE`, [id]);
          if (!row) throw scheduleProblem(409, '确认卡片已过期或已处理。');
          const checked = recheck(row.payload, await loadCatalog(db));
          if (checked.error) {
            await db.query('UPDATE inspection_schedule_proposals SET confirmed_at=now() WHERE id=$1', [id]);
            return { error: checked.error };
          }
          if (checked.refresh) {
            const fresh = randomUUID(), expiresAt = new Date(Date.now() + 60_000);
            await db.query('UPDATE inspection_schedule_proposals SET confirmed_at=now() WHERE id=$1', [id]);
            await db.query('INSERT INTO inspection_schedule_proposals(id,payload,expires_at) VALUES ($1,$2,$3)',
              [fresh, checked.refresh, expiresAt]);
            return { preview: { id: fresh, details: checked.refresh.details, expiresAt }, message: '点位发生变化，请重新确认。' };
          }
          await activate(db, row.payload);
          await db.query('UPDATE inspection_schedule_proposals SET confirmed_at=now() WHERE id=$1', [id]);
          return { scheduleId: row.payload.scheduleId };
        });
      } finally { db.release(); }
    },
    async dismiss(id) {
      if (!validId.test(id ?? '')) throw scheduleProblem(404, '未找到确认卡片。');
      await pool.query('DELETE FROM inspection_schedule_proposals WHERE id=$1 AND confirmed_at IS NULL', [id]);
    },
    async change(id, action) {
      if (!['pause', 'resume', 'delete'].includes(action)) throw scheduleProblem(400, '不支持的规则操作。');
      return store.locked(id, db => transaction(db, async () => {
        const rule = await find(id, db);
        if (action === 'resume') {
          if (rule.state !== 'paused') throw scheduleProblem(409, '只有已暂停的规则可以恢复。');
          const { rows } = await db.query(
            "SELECT 1 FROM inspection_schedule_runs WHERE schedule_id=$1 AND state='cancel_pending' LIMIT 1", [id]);
          if (rows.length || rule.device_sync_state === 'cancel_pending') throw scheduleProblem(409, '仍有待取消的任务，请先查看处理结果。');
          const next = nextOccurrence(rule.config.timing, new Date());
          if (!next) throw scheduleProblem(409, '规则已过期，请修改有效期并重新确认。');
          if (rule.is_daily) {
            await db.query(`UPDATE inspection_schedules SET state='active',next_planned_at=$2,failures=0,device_task_id=$3,
              device_sync_state='pending_sync',pending_cancel_task_id=NULL,pending_cancel_reason=NULL,pending_skip_days='{}' WHERE id=$1`,
            [id, next, generateAgentTaskId()]);
          } else await db.query("UPDATE inspection_schedules SET state='active',next_planned_at=$2,failures=0 WHERE id=$1", [id, next]);
        } else {
          const nextState = action === 'pause' ? 'paused' : 'deleted';
          await queueCancellation(db, id, nextState);
          if (rule.is_daily) {
            const native = rule.device_task_id && !['cancelled', 'failed', 'pending_sync'].includes(rule.device_sync_state);
            await db.query(`UPDATE inspection_schedules SET state=$2,device_sync_state=$3,
              pending_cancel_task_id=CASE WHEN $4 THEN COALESCE(pending_cancel_task_id,device_task_id) ELSE pending_cancel_task_id END,
              pending_cancel_reason=CASE WHEN $4 THEN $2 ELSE pending_cancel_reason END,pending_skip_days='{}' WHERE id=$1`,
            [id, nextState, native ? 'cancel_pending' : 'cancelled', Boolean(native)]);
          } else await db.query('UPDATE inspection_schedules SET state=$2 WHERE id=$1', [id, nextState]);
        }
        await scheduleAudit(db, id, 'rule_' + action, { version: rule.version });
      }));
    }
  };
}
