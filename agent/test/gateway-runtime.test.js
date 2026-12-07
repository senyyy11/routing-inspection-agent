import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultRoutes, pointSeeds, runtimeCatalog } from '../backend/catalog.js';
import { deviceTopics } from '../backend/protocol/adapter.js';
import { start } from '../server.js';
import mqtt from 'mqtt';
import { openStore } from '../backend/store/store.js';

test('live startup never supplies a demo device or broker, while retaining real points and default routes', async () => {
  const live = runtimeCatalog({});
  assert.deepEqual(live.devices, []);
  assert.equal(live.environment, 'live');
  assert.equal(live.points.length, pointSeeds.length);
  assert.equal(live.defaultRoutes.length, defaultRoutes.length);
  assert.deepEqual(live.defaultRoute, defaultRoutes[0].points);
  const devices = [{ id: 'field-01', name: '现场设备' }];
  assert.deepEqual(runtimeCatalog({ GATEWAY_DEVICES: JSON.stringify(devices) }).devices, devices);
  for (const value of ['[{"id":"+/all","name":"危险"}]', JSON.stringify([...devices, ...devices])]) {
    assert.throws(() => runtimeCatalog({ GATEWAY_DEVICES: value }), /GATEWAY_DEVICES/);
  }
  await assert.rejects(start({ DATABASE_URL: 'postgres://unused.invalid/no-connection' }), /MQTT_URL/);
});

test('demo and gateway use disjoint filters for all four channels', () => {
  for (const [demo, prefix] of [[true, 'inspection/demo'], [false, 'inspection/v1']]) {
    const topics = deviceTopics(demo);
    assert.equal(topics.requestTopic('field-01'), prefix + '/field-01/requests');
    assert.equal(topics.replyTopic('+'), prefix + '/+/replies');
    assert.equal(topics.taskEventTopic('+'), prefix + '/+/task-events');
    assert.equal(topics.runEventTopic('+'), prefix + '/+/run-events');
  }
});

const liveDb = process.env.TEST_GATEWAY_DATABASE_URL;
const broker = process.env.TEST_GATEWAY_MQTT_URL;
test('live entry queries a gateway over MQTT 5 and cannot share its database with the simulator',
  { skip: !(liveDb && broker), timeout: 25000 }, async () => {
    const id = 'field-01';
    const peer = await mqtt.connectAsync(broker, { protocolVersion: 5, reconnectPeriod: 0 });
    let app;
    const requests = [];
    try {
      await peer.subscribeAsync(['inspection/v1/+/requests', 'inspection/demo/+/requests'], { qos: 1 });
      peer.on('message', (topic, bytes) => {
        requests.push(topic);
        const req = JSON.parse(bytes);
        if (topic === 'inspection/v1/field-01/requests' && req.action === 'device_status') {
          peer.publish('inspection/v1/field-01/replies', JSON.stringify({
            requestId: req.requestId, state: 'idle', battery: 73, current_task: null, pending_tasks: []
          }), { qos: 1 });
        }
      });
      const env = { DATABASE_URL: liveDb, MQTT_URL: broker, PORT: '0',
        GATEWAY_DEVICES: JSON.stringify([{ id, name: '现场设备' }]) };
      app = await start(env);
      const base = 'http://127.0.0.1:' + app.server.address().port;
      const home = await (await fetch(base + '/api/chats')).json();
      assert.equal(home.catalog.environment, 'live');
      assert.equal(home.catalog.points.length, pointSeeds.length);
      assert.equal(home.catalog.defaultRoutes.length, defaultRoutes.length);
      assert.deepEqual(home.catalog.defaultRoute, defaultRoutes[0].points);
      assert.deepEqual(home.catalog.devices.map(d => d.id), [id]);
      const overview = await (await fetch(base + '/api/device-overview?deviceId=' + id)).json();
      assert.match(overview.text, /现场设备：空闲/);
      assert.deepEqual(requests, ['inspection/v1/field-01/requests']);
      await assert.rejects(openStore(liveDb), /数据库环境不匹配/);
      if (process.env.TEST_DATABASE_URL) {
        const demo = await openStore(process.env.TEST_DATABASE_URL);
        await demo.close();
        await assert.rejects(start({ ...env, DATABASE_URL: process.env.TEST_DATABASE_URL }), /数据库环境不匹配/);
      }
    } finally {
      await app?.close();
      await peer.endAsync(true);
    }
  });
