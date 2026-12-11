import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DeviceError,
  MAX_REPLY_BYTES,
  RESERVED_ACTIONS,
  SUPPORTED_ACTIONS,
  createProtocolAdapter,
  decodeReply,
  deviceTopics,
  encodeRequest,
  openDevice,
  qosForAction
} from '../backend/protocol/adapter.js';
import {
  MQTT_V1_MODE,
  MQTT_V1_PROTOCOL_VERSION,
  createMqttV1Adapter,
  mqttV1Topics,
  openMqttV1Device
} from '../backend/protocol/mqtt-v1-adapter.js';
import {
  DEMO_MODE,
  DEMO_PROTOCOL_VERSION,
  createDemoAdapter,
  demoTopics,
  openDemoDevice
} from '../backend/protocol/demo-adapter.js';

function topicMatches(filter, topic) {
  const fParts = filter.split('/');
  const tParts = topic.split('/');
  if (fParts.length !== tParts.length) return false;
  return fParts.every((part, idx) => part === '+' || part === tParts[idx]);
}

function createInMemoryBroker() {
  const clients = new Set();
  const published = [];
  const connectCalls = [];

  function dispatch(topic, bytes, packet) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    for (const client of clients) {
      if (!client.connected) continue;
      if (client.subscriptions.some(filter => topicMatches(filter, topic))) {
        client.emit('message', topic, buffer, packet);
      }
    }
  }

  function connect(url, options = {}) {
    connectCalls.push({ url, options });
    const client = new EventEmitter();
    client.connected = false;
    client.subscriptions = [];
    client.subscribeCalls = [];

    client.subscribe = (filters, opts, cb) => {
      const list = Array.isArray(filters) ? filters : [filters];
      client.subscribeCalls.push({ filters: list, opts });
      client.subscriptions.push(...list);
      const granted = list.map(topic => ({ topic, qos: opts?.qos ?? 1 }));
      queueMicrotask(() => cb?.(null, granted));
    };

    client.publish = (topic, payload, opts = {}, cb) => {
      const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
      const packet = { topic, qos: opts.qos ?? 0, retain: Boolean(opts.retain), payload: buffer };
      published.push(packet);
      queueMicrotask(() => {
        cb?.(null);
        dispatch(topic, buffer, { retain: packet.retain, qos: packet.qos });
      });
    };

    client.end = (_force, cb) => {
      const wasConnected = client.connected;
      client.connected = false;
      clients.delete(client);
      if (wasConnected) client.emit('close');
      cb?.();
    };

    client.endAsync = async () => {
      client.end(true);
    };

    clients.add(client);
    queueMicrotask(() => {
      client.connected = true;
      client.emit('connect');
    });
    return client;
  }

  function inject(topic, payload, { retain = false, qos = 1 } = {}) {
    const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
    dispatch(topic, buffer, { retain, qos });
  }

  return { connect, published, connectCalls, inject };
}

test('deviceTopics separates inspection/v1 and inspection/demo across all four channels', () => {
  assert.equal(mqttV1Topics.prefix, 'inspection/v1');
  assert.equal(demoTopics.prefix, 'inspection/demo');

  for (const [demo, prefix] of [[false, 'inspection/v1'], [true, 'inspection/demo']]) {
    const topics = deviceTopics(demo);
    assert.equal(topics.prefix, prefix);
    assert.equal(topics.requestTopic('dog-001'), `${prefix}/dog-001/requests`);
    assert.equal(topics.replyTopic('dog-001'), `${prefix}/dog-001/replies`);
    assert.equal(topics.taskEventTopic('dog-001'), `${prefix}/dog-001/task-events`);
    assert.equal(topics.runEventTopic('dog-001'), `${prefix}/dog-001/run-events`);
  }
});

test('encodeRequest serializes wire format cleanly, transforms create payload for robot dog, and enforces QoS/retain', () => {
  const requestId = '2b57790c-0047-4f26-a632-6de9112117da';
  const now = 1_893_456_000_000;
  const timeoutMs = 4000;

  const nonCreateCases = [
    ['device_status', undefined, 1],
    ['device_alarms', undefined, 1],
    ['status', { taskId: 'gw-task-201' }, 1],
    ['status', { taskId: 'run-1', run_id: 'run-1' }, 1],
    ['alarms', { taskId: 'gw-task-201' }, 1],
    ['images', { taskId: 'gw-task-201', limit: 3 }, 1],
    ['cancel', { taskId: 'gw-task-201' }, 0],
    ['cancel_pending', { run_id: 'f11506fd-8c90-4c95-b5d3-12667943c9f0' }, 0]
  ];

  for (const [action, data, expectedQos] of nonCreateCases) {
    const encoded = encodeRequest(action, data, { requestId, timeoutMs, now });
    const expected = JSON.stringify({ ...data, requestId, action, expiresAt: now + timeoutMs });
    assert.equal(encoded.json, expected, `wire mismatch for ${action}`);
    assert.equal(encoded.qos, expectedQos, `QoS mismatch for ${action}`);
    assert.equal(encoded.retain, false);
    assert.equal(qosForAction(action), expectedQos);
  }

  // Create request converts lat/lng coords -> point: [lng, lat] (stripping lat/lng/pointId)
  // and unwraps detections/global_detections arrays to strings
  const createInput = {
    points: [
      { pointId: 'pt-window-001', lng: 117.223005, lat: 39.085699, detections: ['window'] },
      { pointId: 'pt-leaves-001', lng: 117.221985, lat: 39.085628, detections: ['leaves'] },
      { pointId: 'pt-parking-001', lng: 117.223393, lat: 39.085442, detections: [] }
    ],
    global_detections: [],
    startAt: '2026-12-08T07:17:01.873Z',
    count: 1,
    priority: 'normal',
    taskId: 'agt_db9ed834e0c54e80be4738ab5060d2b0',
    is_daily: false,
    source_id: 'inspection-agent'
  };
  const encodedCreate = encodeRequest('create', createInput, { requestId, timeoutMs, now });
  assert.equal(encodedCreate.qos, 0);
  assert.equal(encodedCreate.retain, false);
  assert.deepEqual(JSON.parse(encodedCreate.json), {
    points: [
      { point: [117.223005, 39.085699], detections: 'window' },
      { point: [117.221985, 39.085628], detections: 'leaves' },
      { point: [117.223393, 39.085442], detections: '' }
    ],
    global_detections: '',
    startAt: '2026-12-08T07:17:01.873Z',
    count: 1,
    priority: 'normal',
    taskId: 'agt_db9ed834e0c54e80be4738ab5060d2b0',
    is_daily: false,
    source_id: 'inspection-agent',
    requestId,
    action: 'create',
    expiresAt: now + timeoutMs
  });
  // Wire points must not leak separate lat/lng/pointId fields
  for (const pt of encodedCreate.payload.points) {
    assert.equal('lat' in pt, false);
    assert.equal('lng' in pt, false);
    assert.equal('pointId' in pt, false);
  }
  // Input object must not be mutated in-place
  assert.deepEqual(createInput.points[0], { pointId: 'pt-window-001', lng: 117.223005, lat: 39.085699, detections: ['window'] });
  assert.deepEqual(createInput.global_detections, []);

  // Future global capability string is preserved cleanly when global_detections is non-empty
  const withGlobal = encodeRequest('create', {
    points: [{ pointId: 'pt-parking-002', lng: 117.223395, lat: 39.085530, detections: ['parking'] }],
    global_detections: ['thermal'],
    startAt: '2026-12-08T07:17:01.873Z',
    count: 1,
    priority: 'normal'
  }, { requestId, timeoutMs, now });
  assert.equal(withGlobal.payload.global_detections, 'thermal');
  assert.deepEqual(withGlobal.payload.points, [{ point: [117.223395, 39.085530], detections: 'parking' }]);

  // Scheduled create clamps expiresAt to planned startAt when earlier than now + timeoutMs
  const scheduled = encodeRequest('create', {
    points: [{ pointId: 'pt-window-001', lat: 39.085699, lng: 117.223005, detections: ['window'] }],
    global_detections: [],
    startAt: new Date(now + 1500).toISOString(),
    count: 1,
    priority: 'normal',
    run_id: 'f11506fd-8c90-4c95-b5d3-12667943c9f0'
  }, { requestId, timeoutMs, now });
  assert.equal(scheduled.expiresAt, now + 1500);
  assert.deepEqual(scheduled.payload.points, [{ point: [117.223005, 39.085699], detections: 'window' }]);
  assert.equal(scheduled.payload.global_detections, '');

  // One-off create ignores startAt clamping because run_kind === 'one_off'
  const oneOff = encodeRequest('create', {
    points: [{ pointId: 'pt-window-001', lat: 39.085699, lng: 117.223005, detections: ['window'] }],
    global_detections: [],
    startAt: new Date(now - 5000).toISOString(),
    count: 1,
    priority: 'normal',
    run_id: 'c12ecf70-6f2f-4d1c-a9ce-08cd7758a479',
    run_kind: 'one_off'
  }, { requestId, timeoutMs, now });
  assert.equal(oneOff.expiresAt, now + timeoutMs);
  assert.deepEqual(oneOff.payload.points, [{ point: [117.223005, 39.085699], detections: 'window' }]);
});

test('createProtocolAdapter declares 8 supported actions and rejects 4 reserved Task 2 actions without sending', async () => {
  const calls = [];
  const adapter = createProtocolAdapter({
    mode: 'v1',
    call: async (...args) => {
      calls.push(args);
      return { status: 'ok' };
    },
    isReady: () => true,
    close: async () => {}
  });

  for (const action of SUPPORTED_ACTIONS) {
    assert.equal(adapter.supports(action), true, `expected ${action} supported`);
  }
  for (const action of RESERVED_ACTIONS) {
    assert.equal(adapter.supports(action), false, `expected ${action} unsupported`);
    assert.equal(qosForAction(action), 0);
  }
  assert.equal(adapter.supports('unknown_action'), false);

  const rejections = [
    () => adapter.pause('dog-001', 't-1'),
    () => adapter.resume('dog-001', 't-1'),
    () => adapter.modify('dog-001', 't-1', { priority: 'high' }),
    () => adapter.condition('dog-001', { trigger: 'battery_below', threshold: 20 }),
    () => adapter.forDevice('dog-001').pause('t-1'),
    () => adapter.forDevice('dog-001').resume('t-1'),
    () => adapter.forDevice('dog-001').modify('t-1', { count: 2 }),
    () => adapter.forDevice('dog-001').condition({ trigger: 'smoke' }),
    () => adapter.call('dog-001', 'pause', { taskId: 't-1' }),
    () => adapter.call('dog-001', 'resume', { taskId: 't-1' }),
    () => adapter.call('dog-001', 'modify', { taskId: 't-1' }),
    () => adapter.call('dog-001', 'condition', { trigger: 'smoke' })
  ];

  for (const invoke of rejections) {
    await assert.rejects(invoke, error => {
      assert.ok(error instanceof DeviceError);
      assert.equal(error.notSent, true);
      assert.equal(error.code, 'UNSUPPORTED_ACTION');
      return true;
    });
  }
  assert.equal(calls.length, 0);

  // Reserved capability slot can be enabled by future Task 2 adapters
  const futureAdapter = createMqttV1Adapter({
    call: async (...args) => {
      calls.push(args);
      return { status: 'paused' };
    },
    capabilities: { pause: true }
  });
  assert.equal(futureAdapter.supports('pause'), true);
  assert.equal(futureAdapter.supports('resume'), false);
  const res = await futureAdapter.pause('dog-001', 't-9');
  assert.deepEqual(res, { status: 'paused' });
  assert.deepEqual(calls, [['dog-001', 'pause', { taskId: 't-9' }, undefined]]);

  const demoAdapter = createDemoAdapter({ call: async () => ({ status: 'ok' }) });
  assert.equal(demoAdapter.mode, DEMO_MODE);
  assert.equal(demoAdapter.topics.prefix, 'inspection/demo');
  assert.equal(MQTT_V1_MODE, 'v1');
  assert.equal(MQTT_V1_PROTOCOL_VERSION, 5);
  assert.equal(DEMO_PROTOCOL_VERSION, 4);
});

test('decodeReply validates replies per protocol v1.1', () => {
  assert.deepEqual(decodeReply('device_status', { state: 'idle', battery: 80 }), { state: 'idle', battery: 80 });
  assert.throws(() => decodeReply('device_status', null), DeviceError);
  assert.throws(() => decodeReply('status', { progress: 10 }), DeviceError);
  assert.throws(() => decodeReply('status', { status: 'running', results: [123] }), DeviceError);
  assert.throws(() => decodeReply('alarms', { status: 'completed', alarms: ['ok', 42] }), DeviceError);
  assert.throws(() => decodeReply('images', { status: 'completed', images: [{ label: 'no-url' }] }), DeviceError);
  assert.throws(() => decodeReply('status', { status: 'running', taskId: 'other' }, { taskId: 'expected' }), DeviceError);
  assert.deepEqual(
    decodeReply('images', { status: 'completed', total: 1, images: [{ url: 'https://example.com/1.jpg', label: '东门' }] }),
    { status: 'completed', total: 1, images: [{ url: 'https://example.com/1.jpg', label: '东门' }] }
  );
});

test('openMqttV1Device executes all 8 actions, 2 event channels, QoS/retain rules, and blocks Task 2 MQTT publish', async () => {
  const broker = createInMemoryBroker();
  const runEvents = [];
  const taskEvents = [];

  // Simulated v1 gateway peer subscribed to inspection/v1/dog-001/requests
  const peer = broker.connect('mqtts://47.93.132.27:8883', { protocolVersion: 5 });
  await new Promise(resolve => peer.once('connect', resolve));
  await new Promise(resolve => peer.subscribe('inspection/v1/dog-001/requests', { qos: 1 }, resolve));
  peer.on('message', (_topic, bytes) => {
    const req = JSON.parse(bytes.toString('utf8'));
    const replies = {
      device_status: { state: 'idle', battery: 86, current_task: null, pending_tasks: [] },
      create: { taskId: 'gw-task-201', run_id: req.run_id, status: 'queued' },
      status: { run_id: req.run_id, status: 'running', progress: 50, results: ['第 1 站 转角咖啡：窗户已关闭'] },
      cancel: { status: 'canceled' },
      cancel_pending: { run_id: req.run_id, status: 'cancelled' },
      device_alarms: { status: 'ok', alarms: [] },
      alarms: { status: 'completed', alarms: ['仓库发现疑似明火（09:12）'] },
      images: { status: 'completed', total: 1, images: [{ url: 'https://oss.example.com/1.jpg', label: '东门' }] }
    };
    const body = replies[req.action];
    if (body) {
      peer.publish('inspection/v1/dog-001/replies', JSON.stringify({ requestId: req.requestId, ...body }), { qos: 1, retain: false });
    }
  });

  const v1Adapter = await openMqttV1Device(
    'mqtts://47.93.132.27:8883',
    (deviceId, event) => runEvents.push({ deviceId, event }),
    (deviceId, event) => taskEvents.push({ deviceId, event }),
    { ca: Buffer.from('CA-CERT'), password: 'secret', connect: broker.connect }
  );

  try {
    // Verify MQTT 5.0 transport options match v1.1 spec
    const v1Connect = broker.connectCalls[1];
    assert.equal(v1Connect.options.protocolVersion, 5);
    assert.equal(v1Connect.options.queueQoSZero, false);
    assert.equal(v1Connect.options.resubscribe, false);
    assert.equal(v1Connect.options.password, 'secret');
    assert.equal(v1Adapter.mode, 'v1');
    assert.equal(v1Adapter.isReady(), true);

    // Execute all 8 actions
    assert.equal((await v1Adapter.status('dog-001')).state, 'idle');

    const oneOffCmd = {
      points: [{ pointId: 'pt-window-001', lat: 39.085699, lng: 117.223005, detections: ['window'] }],
      global_detections: [],
      startAt: '2026-11-27T15:00:00+08:00',
      count: 1,
      priority: 'normal',
      run_id: 'c12ecf70-6f2f-4d1c-a9ce-08cd7758a479',
      run_kind: 'one_off'
    };
    const created = await v1Adapter.create('dog-001', oneOffCmd);
    assert.equal(created.taskId, 'gw-task-201');
    assert.equal(created.run_id, oneOffCmd.run_id);

    const taskStat = await v1Adapter.taskStatus('dog-001', 'gw-task-201', { run_id: oneOffCmd.run_id });
    assert.equal(taskStat.status, 'running');
    assert.equal(taskStat.progress, 50);

    assert.equal((await v1Adapter.cancel('dog-001', 'gw-task-201')).status, 'canceled');
    assert.equal((await v1Adapter.cancelPending('dog-001', 'f11506fd-8c90-4c95-b5d3-12667943c9f0')).status, 'cancelled');
    assert.deepEqual((await v1Adapter.deviceAlarms('dog-001')).alarms, []);
    assert.deepEqual((await v1Adapter.alarms('dog-001', 'gw-task-201')).alarms, ['仓库发现疑似明火（09:12）']);

    const imgs = await v1Adapter.images('dog-001', 'gw-task-201', 3);
    assert.equal(imgs.total, 1);
    assert.equal(imgs.images[0].url, 'https://oss.example.com/1.jpg');

    // Verify broker captured exact topics, QoS (read 1 / write 0), retain: false, and key fields
    const v1Requests = broker.published.filter(item => item.topic === 'inspection/v1/dog-001/requests');
    assert.equal(v1Requests.length, 8);
    const expectedOrder = [
      ['device_status', 1],
      ['create', 0],
      ['status', 1],
      ['cancel', 0],
      ['cancel_pending', 0],
      ['device_alarms', 1],
      ['alarms', 1],
      ['images', 1]
    ];
    for (let i = 0; i < expectedOrder.length; i++) {
      const [action, qos] = expectedOrder[i];
      const pkt = v1Requests[i];
      assert.equal(pkt.qos, qos, `broker QoS mismatch for ${action}`);
      assert.equal(pkt.retain, false, `broker retain must be false for ${action}`);
      const parsed = JSON.parse(pkt.payload.toString('utf8'));
      assert.equal(parsed.action, action);
      assert.equal(typeof parsed.requestId, 'string');
      assert.equal(Number.isSafeInteger(parsed.expiresAt), true);
      if (action === 'create') {
        assert.equal(parsed.run_id, oneOffCmd.run_id);
        assert.equal(parsed.run_kind, 'one_off');
        assert.deepEqual(parsed.points, [{ point: [117.223005, 39.085699], detections: 'window' }]);
        assert.equal(parsed.global_detections, '');
      }
      if (action === 'images') assert.equal(parsed.limit, 3);
    }

    // Attempt all 4 Task 2 reserved actions -> throw DeviceError(notSent: true) and publish ZERO MQTT packets
    const countBefore = broker.published.length;
    for (const action of RESERVED_ACTIONS) {
      await assert.rejects(() => v1Adapter.call('dog-001', action, { taskId: 'gw-task-201' }), error => {
        assert.ok(error instanceof DeviceError);
        assert.equal(error.notSent, true);
        assert.equal(error.code, 'UNSUPPORTED_ACTION');
        return true;
      });
    }
    assert.equal(broker.published.length, countBefore, 'reserved actions must never publish MQTT packets');

    // Verify 2 async event channels: task-events and run-events
    broker.inject('inspection/v1/dog-001/task-events', {
      taskId: 'gw-task-201', run_id: oneOffCmd.run_id, status: 'completed', results: ['ok']
    }, { retain: false });
    broker.inject('inspection/v1/dog-001/run-events', {
      run_id: 'f11506fd-8c90-4c95-b5d3-12667943c9f0', status: 'skipped', reason: '电量不足'
    }, { retain: false });
    // Ignored: retained event, oversized payload (> 1 MiB), empty taskId, malformed JSON
    broker.inject('inspection/v1/dog-001/task-events', { taskId: 'stale-retained', status: 'failed' }, { retain: true });
    broker.inject('inspection/v1/dog-001/task-events', Buffer.alloc(MAX_REPLY_BYTES + 1, 0x20), { retain: false });
    broker.inject('inspection/v1/dog-001/task-events', { taskId: '   ', status: 'running' }, { retain: false });
    broker.inject('inspection/v1/dog-001/run-events', '{invalid-json', { retain: false });

    await delay(20);
    assert.equal(taskEvents.length, 1);
    assert.equal(taskEvents[0].deviceId, 'dog-001');
    assert.equal(taskEvents[0].event.taskId, 'gw-task-201');
    assert.equal(taskEvents[0].event.status, 'completed');

    assert.equal(runEvents.length, 1);
    assert.equal(runEvents[0].deviceId, 'dog-001');
    assert.equal(runEvents[0].event.run_id, 'f11506fd-8c90-4c95-b5d3-12667943c9f0');
    assert.equal(runEvents[0].event.status, 'skipped');
  } finally {
    await v1Adapter.close();
    await peer.endAsync(true);
  }
});

test('openDevice(demo:true) and openDemoDevice use inspection/demo, MQTT 4, and report timeout/disconnect errors', async () => {
  const broker = createInMemoryBroker();
  const peer = broker.connect('mqtt://127.0.0.1:1883', { protocolVersion: 4 });
  await new Promise(resolve => peer.once('connect', resolve));
  await new Promise(resolve => peer.subscribe('inspection/demo/dog-002/requests', { qos: 1 }, resolve));
  peer.on('message', (_topic, bytes) => {
    const req = JSON.parse(bytes.toString('utf8'));
    if (req.action === 'device_status') {
      peer.publish('inspection/demo/dog-002/replies', JSON.stringify({
        requestId: req.requestId, state: 'busy', battery: 72
      }), { qos: 1, retain: false });
    }
    // Intentionally omit reply for device_alarms to test timeout
  });

  const demoAdapter = await openDevice('mqtt://127.0.0.1:1883', undefined, undefined, {
    demo: true,
    connect: broker.connect,
    replyTimeoutMs: 60
  });
  const demoDirect = await openDemoDevice('mqtt://127.0.0.1:1883', undefined, undefined, {
    connect: broker.connect
  });

  try {
    assert.equal(broker.connectCalls[1].options.protocolVersion, 4);
    assert.equal(demoAdapter.mode, 'demo');
    assert.equal(demoAdapter.topics.prefix, 'inspection/demo');
    assert.equal(demoDirect.mode, 'demo');

    const status = await demoAdapter.status('dog-002');
    assert.equal(status.state, 'busy');
    assert.equal(status.battery, 72);

    const demoReq = broker.published.find(pkt => pkt.topic === 'inspection/demo/dog-002/requests');
    assert.ok(demoReq);
    assert.equal(demoReq.qos, 1);
    assert.equal(demoReq.retain, false);

    // Timeout returns DeviceError with notSent: false
    await assert.rejects(() => demoAdapter.deviceAlarms('dog-002'), error => {
      assert.ok(error instanceof DeviceError);
      assert.equal(error.notSent, false);
      return true;
    });

    // Closed adapter rejects with DeviceError(notSent: true) without publishing
    const publishedBefore = broker.published.length;
    await demoAdapter.close();
    assert.equal(demoAdapter.isReady(), false);
    await assert.rejects(() => demoAdapter.status('dog-002'), error => {
      assert.ok(error instanceof DeviceError);
      assert.equal(error.notSent, true);
      return true;
    });
    assert.equal(broker.published.length, publishedBefore);
  } finally {
    await demoAdapter.close();
    await demoDirect.close();
    await peer.endAsync(true);
  }
});

test('v1.2 protocol supports taskId-only create/status(limit+executions)/cancel(cancel_scope+date) and task_id alias normalization', async () => {
  const broker = createInMemoryBroker();
  const peer = broker.connect('mqtt://127.0.0.1:1883', { protocolVersion: 5 });
  await new Promise(resolve => peer.once('connect', resolve));
  await new Promise(resolve => peer.subscribe('inspection/v1/dog-001/requests', { qos: 1 }, resolve));

  const seenRequests = [];
  peer.on('message', (_topic, bytes) => {
    const req = JSON.parse(bytes.toString('utf8'));
    seenRequests.push(req);
    const reply = {
      create: { task_id: req.taskId, status: 'accepted' },
      status: {
        task_id: req.taskId,
        status: 'accepted',
        executions: [
          { executed_at: '2026-12-03T08:00:00+08:00', status: 'completed', results: ['站1正常'], alarms: [] },
          { executed_at: '2026-12-02T08:00:00+08:00', status: 'skipped', reason: '仅取消当天' }
        ].slice(0, req.limit ?? 1)
      },
      cancel: { taskId: req.taskId, status: 'canceled', cancel_scope: req.cancel_scope }
    }[req.action];
    if (reply) {
      peer.publish('inspection/v1/dog-001/replies', JSON.stringify({ requestId: req.requestId, ...reply }), { qos: 1, retain: false });
    }
  });

  const taskEvents = [];
  const adapter = await openMqttV1Device('mqtt://127.0.0.1:1883', undefined, (deviceId, event) => taskEvents.push({ deviceId, event }), {
    connect: broker.connect,
    replyTimeoutMs: 200
  });

  try {
    const taskId = 'agt_1234567890abcdef1234567890abcdef';
    const created = await adapter.create('dog-001', {
      taskId,
      is_daily: true,
      source_id: 'inspection-agent',
      points: [{ pointId: 'pt-window-001', lat: 39.085699, lng: 117.223005, detections: ['window'] }],
      global_detections: [],
      startAt: '2026-12-01T08:00:00+08:00',
      count: 1,
      priority: 'normal'
    });
    assert.equal(created.status, 'accepted');
    assert.equal(seenRequests[0].is_daily, true);
    assert.equal(seenRequests[0].source_id, 'inspection-agent');

    const latest1 = await adapter.taskStatus('dog-001', taskId, { limit: 1 });
    assert.equal(latest1.executions.length, 1);
    const latest2 = await adapter.taskStatus('dog-001', taskId, { limit: 2 });
    assert.equal(latest2.executions.length, 2);
    assert.equal(seenRequests[2].limit, 2);

    const skipped = await adapter.cancel('dog-001', taskId, { cancel_scope: 'once', date: '2026-12-04' });
    assert.equal(skipped.status, 'canceled');
    assert.equal(seenRequests[3].cancel_scope, 'once');
    assert.equal(seenRequests[3].date, '2026-12-04');

    // task-events with snake_case task_id alias normalizes to taskId
    broker.inject('inspection/v1/dog-001/task-events', {
      task_id: taskId,
      status: 'completed',
      executed_at: '2026-12-03T08:00:00+08:00',
      results: ['转角咖啡正常']
    }, { retain: false });
    await delay(15);
    assert.equal(taskEvents.length, 1);
    assert.equal(taskEvents[0].event.taskId, taskId);
    assert.equal(taskEvents[0].event.status, 'completed');

    // Invalid executions shape is rejected by decodeReply
    assert.throws(() => decodeReply('status', { status: 'accepted', executions: [{ status: 123 }] }, { taskId }), DeviceError);
  } finally {
    await adapter.close();
    await peer.endAsync(true);
  }
});
