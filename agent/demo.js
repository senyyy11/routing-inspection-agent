import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import createBroker from 'aedes';
import { closeOnSignal, start } from './server.js';
import { startDog } from './simulator.js';

// DEVICE_STUB: local loopback-only Broker for exercising real MQTT transport.
export async function startDemo(env = process.env) {
  const broker = createBroker();
  const listener = createServer(broker.handle);
  const dogs = [];
  let app;
  let closing;
  async function shutdown() {
    await app?.close();
    await Promise.all(dogs.map(stop => stop()));
    await new Promise(resolve => broker.close(resolve));
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
  }
  const close = () => closing ??= shutdown();
  try {
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const url = `mqtt://127.0.0.1:${listener.address().port}`;
    dogs.push(await startDog(url, 'dog-001', 'idle', { scenario: env.DEMO_DOG_001_SCENARIO }));
    dogs.push(await startDog(url, 'dog-002', 'busy', { profile: 'camel', scenario: env.DEMO_DOG_002_SCENARIO }));
    app = await start({ ...env, MQTT_URL: url, SCHEDULE_DEVICE_PROTOCOL: 'task-id-v1', TASK_DEVICE_PROTOCOL: 'task-id-v1' }, { demo: true });
    return { server: app.server, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = await startDemo();
  closeOnSignal(demo.close);
}
