import { adaptDeviceSnapshot, unavailableSnapshot } from '../agent/query/device-snapshot.js';

export function deviceQuerySettings(env = {}) {
  const int = (name, fallback, min, max) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} 必须是 ${min} 至 ${max} 的整数。`);
    return value;
  };
  return { timeoutMs: int('DEVICE_QUERY_TIMEOUT_MS', 2000, 100, 10_000),
    retries: int('DEVICE_QUERY_RETRIES', 1, 0, 3), ttlMs: int('DEVICE_QUERY_CACHE_TTL_MS', 2000, 0, 60_000) };
}

export function createDeviceQueryService(call, config = deviceQuerySettings(), clock = Date.now) {
  const cache = new Map(), inflight = new Map(), revisions = new Map();
  async function fetch(deviceId, revision) {
    const events = [];
    for (let attempt = 0; attempt <= config.retries; attempt++) {
      let timer;
      try {
        const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), config.timeoutMs); });
        const raw = await Promise.race([call(deviceId, 'device_status', undefined, { timeoutMs: config.timeoutMs }), deadline]);
        events.push(['device_response', { deviceId, attempt: attempt + 1, raw }]);
        const snapshot = adaptDeviceSnapshot(deviceId, raw, clock(), (...event) => events.push(event));
        if ((revisions.get(deviceId) ?? 0) === revision) cache.set(deviceId, { snapshot, raw });
        return { snapshot, events };
      } catch (error) {
        events.push(['device_read_failed', { deviceId, attempt: attempt + 1, reason: error.message }]);
      } finally { clearTimeout(timer); }
    }
    return { snapshot: unavailableSnapshot(deviceId, clock(), cache.get(deviceId)?.snapshot), events };
  }
  return {
    invalidate(deviceId) {
      revisions.set(deviceId, (revisions.get(deviceId) ?? 0) + 1);
      const previous = cache.get(deviceId);
      if (previous) cache.set(deviceId, { ...previous, invalidated: true });
      inflight.delete(deviceId);
    },
    async read(deviceId, trace) {
      const previous = cache.get(deviceId);
      let snapshot;
      if (config.ttlMs > 0 && previous && !previous.invalidated && clock() - Date.parse(previous.snapshot.fetched_at) < config.ttlMs) {
        trace?.('device_response', { deviceId, cached: true, raw: previous.raw });
        snapshot = { ...previous.snapshot, freshness: 'cached' };
      } else {
        let pending = inflight.get(deviceId);
        if (!pending) {
          pending = fetch(deviceId, revisions.get(deviceId) ?? 0).finally(() => { if (inflight.get(deviceId) === pending) inflight.delete(deviceId); });
          inflight.set(deviceId, pending);
        }
        const value = await pending;
        for (const event of value.events) trace?.(...event);
        snapshot = value.snapshot;
      }
      trace?.('device_snapshot', snapshot);
      return snapshot;
    }
  };
}
