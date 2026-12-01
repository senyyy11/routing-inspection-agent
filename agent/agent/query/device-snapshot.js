export const notProvided = Object.freeze({ kind: 'not_provided' });
const absent = Object.freeze({ kind: 'absent' });
const known = value => ({ kind: 'known', value });
const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
const enumeration = values => value => values.includes(value);
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const date = value => typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value));
const object = value => value && typeof value === 'object' && !Array.isArray(value);

const snake = { state: 'state', battery: 'battery', current: 'current_task', pending: 'pending_tasks', position: 'position',
  id: 'device_task_id', run: 'platform_run_id', origin: 'origin', name: 'name', priority: 'priority', status: 'status',
  progress: 'progress', started: 'started_at', route: 'route_points', pointName: 'name', detection: 'detection', source: 'source_id' };
const camel = { ...snake, state: 'deviceState', battery: 'batteryPercent', current: 'currentTask', pending: 'pendingTasks',
  id: 'taskId', run: 'runId', name: 'taskName', started: 'startedAt', route: 'routePoints', source: 'sourceId' };

// The MQTT demo has a legacy flat status payload and two structured fixture profiles.
export function adaptDeviceSnapshot(deviceId, raw, fetchedAt = Date.now(), trace) {
  if (!object(raw)) throw new TypeError('设备状态回执不是对象。');
  const fields = Object.hasOwn(raw, 'deviceState') || Object.hasOwn(raw, 'currentTask') ? camel : snake;
  const invalid = [];
  const bad = (field, value) => { invalid.push(field); trace?.('device_field_invalid', { deviceId, field, value }); return notProvided; };
  function field(row, key, validate, nullable = true) {
    if (!Object.hasOwn(row, key)) return notProvided;
    const value = row[key];
    if (value === null && nullable) return absent;
    return validate(value) ? known(value) : bad(key, value);
  }
  function task(row) {
    if (!object(row) || !validText(row[fields.id])) return null;
    const path = field(row, fields.route, value => Array.isArray(value) && value.every(point => object(point) && validText(point[fields.pointName])
      && (point[fields.detection] == null || validText(point[fields.detection]))));
    return { device_task_id: row[fields.id], platform_run_id: field(row, fields.run, validText), source_id: field(row, fields.source, validText),
      origin: field(row, fields.origin, enumeration(['platform', 'external', 'schedule'])), name: field(row, fields.name, validText),
      priority: field(row, fields.priority, enumeration(['low', 'normal', 'high'])),
      status: field(row, fields.status, enumeration(['queued', 'running', 'paused', 'cancelling'])),
      progress: field(row, fields.progress, percent), started_at: field(row, fields.started, date),
      route_points: path.kind === 'known' ? known(path.value.map(point => ({ name: point[fields.pointName], detection: point[fields.detection] }))) : path };
  }
  const state = field(raw, fields.state, enumeration(['idle', 'busy', 'returning', 'charging']), false);
  let current = field(raw, fields.current, object);
  if (current.kind === 'known') {
    const parsed = task(current.value);
    current = parsed ? known(parsed) : bad(fields.current, current.value);
  } else if (!Object.hasOwn(raw, fields.current) && fields === snake && validText(raw.taskId)) {
    const legacy = { ...raw, device_task_id: raw.taskId, ...(raw.taskName !== undefined && { name: raw.taskName }),
      ...(raw.run_id !== undefined && { platform_run_id: raw.run_id }) };
    current = known(task(legacy));
  } else if (!Object.hasOwn(raw, fields.current) && fields === snake && Object.hasOwn(raw, 'taskId')) {
    current = raw.taskId === null ? absent : bad('taskId', raw.taskId);
  }
  let pending = field(raw, fields.pending, Array.isArray);
  if (pending.kind === 'known') {
    const parsed = pending.value.map(task);
    pending = parsed.some(value => !value) ? bad(fields.pending, pending.value) : parsed.length ? known(parsed) : absent;
  }
  return { device_id: deviceId, reachable: true, freshness: 'live', fetched_at: new Date(fetchedAt).toISOString(), state,
    battery: field(raw, Object.hasOwn(raw, 'batteryPercent') ? 'batteryPercent' : fields.battery, percent),
    current_task: current, pending_tasks: pending, position: field(raw, fields.position, value => object(value)
      && (validText(value.label) || (Number.isFinite(value.lat) && Number.isFinite(value.lng)))), invalid };
}

export function unavailableSnapshot(deviceId, fetchedAt = Date.now(), lastKnown) {
  return { device_id: deviceId, reachable: false, freshness: 'last_known', fetched_at: new Date(fetchedAt).toISOString(),
    state: notProvided, battery: notProvided, current_task: notProvided, pending_tasks: notProvided, position: notProvided,
    ...(lastKnown && { lastKnown }) };
}

export const triValue = field => field?.kind === 'known' ? field.value : undefined;
