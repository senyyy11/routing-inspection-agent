import { randomUUID } from 'node:crypto';
import { commandKey, prepareInspection } from '../core/workflow.js';
import { localDay, nextOccurrence, validateRecurrence } from './schedule-time.js';
import { scheduleAudit, transaction } from './schedule-store.js';
import { changedLocation } from '../core/location-resolver.js';
import { migrateRoute, pointLabel } from '../core/route-selector.js';
import { routeHash } from './operations.js';
import { priorities } from '../core/inspection-skill.js';

export const scheduleProblem = (status, message) => Object.assign(new Error(message), { status });
const limit = 30;
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function withRoutePreview(proposal, prepared) {
  const { startAt, ...command } = prepared.command;
  const { timing, ...params } = prepared.draft;
  const { locations, groups, notices, pointStates, routeDiff } = prepared;
  return { ...proposal,
    config: { ...proposal.config, params, command, routeSnapshot: {
      route: params.route, resolved_points: command.points.map(point => point.pointId), groups,
      notices: notices.map(item => item.code), names: locations.map(p => ({ id: p.point_id, name: p.name })),
      route_snapshot_hash: routeHash(commandKey(command, 'immediate'), pointStates), expanded_at: new Date().toISOString()
    } },
    details: { ...proposal.details, points: locations.map(point => point.name), locations, groups, notices, routeDiff,
      fixedRoute: params.routeState?.origin === 'edited',
      dynamicRoute: params.routeState?.origin !== 'edited' && params.route.selectors.some(selector => selector.mode !== 'explicit'), count: command.count, priority: command.priority,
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
    const fields = Object.fromEntries(['route', 'routeState', 'points', 'area', 'detection', 'count', 'priority', 'priority_source', 'routeBindings', 'routeScopeArea']
      .filter(key => Object.hasOwn(params, key)).map(key => [key, params[key]]));
    const prepared = prepareInspection({ ...fields, timing: 'immediate' }, catalog, deviceId, undefined, { displayScopeArea: uiScopeArea });
    let timing;
    try { timing = validateRecurrence(recurrence); }
    catch (error) {
      if (prepared.routeError) throw Object.assign(scheduleProblem(400, prepared.text), {
        routeError: prepared.routeError, candidateDraft: prepared.candidateDraft });
      const { timing: _, ...incompleteDraft } = prepared.draft ?? fields;
      throw Object.assign(scheduleProblem(400, error.message), { incompleteDraft });
    }
    if (!prepared.command) throw Object.assign(scheduleProblem(400, prepared.text), {
      routeError: prepared.routeError, candidateDraft: prepared.candidateDraft, ...(prepared.routeError ? {} : { incompleteDraft: fields })
    });
    if (!nextOccurrence(timing, new Date())) throw scheduleProblem(400, '规则有效期内没有未来的执行时间。');
    return withRoutePreview({
      scheduleId: rule?.id ?? randomUUID(), baseVersion: rule?.version ?? 0, deviceId, uiScopeArea,
      config: { timing, policy: { leadCalendarDays: 1, retries: 5,
        retryIntervalMinutes: 5, pauseAfterFailedRuns: 5, resultDeadlineMinutes: 30 } },
      details: {
        device: catalog.devices.find(device => device.id === deviceId).name, recurrence: timing.label,
        startsOn: timing.startsOn, endsOn: timing.endsOn,
        previousPoints: rule?.config.command.points.map(point => pointLabel(catalog.points.find(item => item.id === point.pointId)?.name ?? '已移除点位'))
      }
    }, prepared);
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
    if (baseVersion) {
      const current = await find(id, db);
      if (current.version !== baseVersion || current.state === 'updating') throw scheduleProblem(409, '规则已变化或正在替换任务。');
      await queueCancellation(db, id, 'updated');
      const { rows } = await db.query(
        `SELECT planned_at FROM inspection_schedule_runs WHERE schedule_id=$1
         AND (state='running' OR (state IN ('completed','skipped','unknown','dispatched') AND planned_at<=now()
           AND planned_at>=now()-interval '2 days'))`, [id]);
      const days = rows.map(row => localDay(config.timing, row.planned_at));
      await db.query(`UPDATE inspection_schedules SET version=version+1,state=$5,config=$2,
        next_planned_at=$3,failures=0,blocked_days=blocked_days || $4::text[] WHERE id=$1`,
      [id, config, next, days, current.state === 'paused' ? 'paused' : 'updating']);
    } else {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 4317))', ['schedule-limit:' + deviceId]);
      const { rows: [count] } = await db.query(
        "SELECT count(*)::int AS total FROM inspection_schedules WHERE device_id=$1 AND state NOT IN ('deleted','expired')", [deviceId]);
      if (count.total >= limit) throw scheduleProblem(409, '此设备已有 30 条规则，请先整理现有规则。');
      await db.query(`INSERT INTO inspection_schedules(id,device_id,version,state,config,next_planned_at)
        VALUES ($1,$2,1,'active',$3,$4)`, [id, deviceId, config, next]);
    }
    await db.query('INSERT INTO inspection_schedule_versions(schedule_id,version,config) VALUES ($1,$2,$3)',
      [id, baseVersion + 1, config]);
    await scheduleAudit(db, id, baseVersion ? 'rule_updated' : 'rule_created', { version: baseVersion + 1 });
  }

  return {
    enabled, siteTimeZone, propose, activate, recheck, get: find,
    async matchRuns(deviceId, runIds) {
      const { rows } = await pool.query(`SELECT r.id::text AS "platformRunId",r.command,r.state AS status,
        r.route_snapshot, r.updated_at AS "updatedAt", v.config FROM inspection_schedule_runs r
        JOIN inspection_schedules s ON s.id=r.schedule_id JOIN inspection_schedule_versions v
          ON v.schedule_id=r.schedule_id AND v.version=r.schedule_version
        WHERE s.device_id=$1 AND (r.id::text=ANY($2::text[]) OR (r.state='dispatched' AND r.planned_at>now()))`, [deviceId, runIds]);
      return rows.map(row => ({ ...row, schedule: true, summary: { route: row.config.params?.route,
        prioritySnapshot: { priority: row.command.priority, priority_source: row.config.params?.priority_source },
        points: row.route_snapshot?.points?.map((point, index) => ({ name: point.name, detection: row.command.points?.[index]?.detection }))
          ?? row.config.routeSnapshot?.names?.map((point, index) => ({ name: point.name, detection: row.command.points?.[index]?.detection })) } }));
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
    async runs(id) {
      if (!validId.test(id ?? '')) throw scheduleProblem(404, '未找到定时规则。');
      const { rows } = await pool.query(
        'SELECT * FROM inspection_schedule_runs WHERE schedule_id=$1 ORDER BY planned_at DESC, schedule_version DESC, updated_at DESC LIMIT 100', [id]);
      return rows;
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
          if (rows.length) throw scheduleProblem(409, '仍有待取消的任务，请先查看处理结果。');
          const next = nextOccurrence(rule.config.timing, new Date());
          if (!next) throw scheduleProblem(409, '规则已过期，请修改有效期并重新确认。');
          await db.query("UPDATE inspection_schedules SET state='active',next_planned_at=$2,failures=0 WHERE id=$1", [id, next]);
        } else {
          await queueCancellation(db, id, action === 'pause' ? 'paused' : 'deleted');
          await db.query('UPDATE inspection_schedules SET state=$2 WHERE id=$1', [id, action === 'pause' ? 'paused' : 'deleted']);
        }
        await scheduleAudit(db, id, 'rule_' + action, { version: rule.version });
      }));
    }
  };
}
