// One-shot on the commissioning PC. The real gateway must be offline during this test.
import mqtt from 'mqtt';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { deviceTopics } from '../backend/protocol/adapter.js';

const password = process.env.TJGD_TEST_GATEWAY_PASSWORD;
if (!password) throw new Error('请在本地 PowerShell 输入 gateway-01 的 MQTT 密码。');
delete process.env.TJGD_TEST_GATEWAY_PASSWORD;

const ca = await readFile(new URL('../../deploy/mqtt-broker/tjgd-mqtt-ca.crt', import.meta.url));
const { requestTopic, replyTopic } = deviceTopics(false);
const down = requestTopic('dog-001');
const up = replyTopic('dog-001');
const client = mqtt.connect('mqtts://47.93.132.27:8883', {
  protocolVersion: 5, clientId: 'tjgd-manual-gw-01', username: 'gateway-01',
  password, ca, rejectUnauthorized: true, reconnectPeriod: 0, connectTimeout: 8000
});
let replying = false;
const timeout = setTimeout(() => {
  console.error('等待查询超时。请重新启动测试，再从智能体查询设备状态。');
  process.exitCode = 1;
  client.end(true);
}, 180000);
client.on('error', err => { console.error('MQTT:', err.message); process.exitCode = 1; client.end(true); });
client.once('close', () => clearTimeout(timeout));
try {
  client.on('message', async (topic, bytes, packet) => {
    if (topic !== down || packet.retain || replying) return;
    let req;
    try { req = JSON.parse(bytes.toString()); } catch { return; }
    if (req?.action !== 'device_status' || typeof req.requestId !== 'string'
      || !Number.isFinite(req.expiresAt) || req.expiresAt <= Date.now()) return;
    replying = true;
    const reply = { requestId: req.requestId, state: 'charging', battery: 73, current_task: null, pending_tasks: [] };
    console.log('收到', down, JSON.stringify(req));
    try {
      await client.publishAsync(up, JSON.stringify(reply), { qos: 1, retain: false });
      console.log('已回', up, JSON.stringify(reply));
      await client.endAsync();
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
      client.end(true);
    }
  });
  await once(client, 'connect');
  const grants = await client.subscribeAsync(down, { qos: 1 });
  if (grants[0]?.qos !== 1) throw new Error('订阅未获得 QoS 1，请检查 gateway-01 的权限。');
  console.log('等待智能体查询：', down);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
  client.end(true);
}
