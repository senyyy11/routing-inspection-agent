import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeviceLock } from '../harness/device-lock.js';
import { createMetrics } from '../harness/metrics.js';
import { createHttpServer } from '../backend/http.js';
import { createChatService } from '../backend/chat-service.js';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';

const agentRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LAYERS = ['llm', 'agent', 'harness', 'backend', 'ui'];
const INFRA_PACKAGES = new Set(['pg', 'pg-boss', 'mqtt', 'aedes', 'node:http', 'node:https', 'node:net', 'http', 'https', 'net', 'esbuild']);

const FORBIDDEN_LAYERS = {
  llm: new Set(['agent', 'harness', 'backend', 'ui']),
  agent: new Set(['harness', 'backend', 'ui']),
  harness: new Set(['backend', 'ui']),
  backend: new Set(['ui']),
  ui: new Set(['backend', 'harness'])
};

const FORBIDDEN_PACKAGES = {
  llm: INFRA_PACKAGES,
  agent: INFRA_PACKAGES,
  harness: INFRA_PACKAGES,
  backend: new Set(),
  ui: INFRA_PACKAGES
};

function walkSources(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkSources(full));
    else if (['.js', '.jsx', '.mjs'].includes(extname(entry.name))) files.push(full);
  }
  return files;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function extractSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function layerOf(filePath) {
  const rel = relative(agentRoot, filePath).replace(/\\/g, '/');
  const top = rel.split('/')[0];
  return LAYERS.includes(top) ? top : null;
}

function packageRoot(specifier) {
  if (specifier.startsWith('node:')) return specifier;
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/');
  return specifier.split('/')[0];
}

test('five-layer directories exist and legacy core/ and model/ directories are removed', () => {
  for (const layer of LAYERS) {
    assert.equal(existsSync(join(agentRoot, layer)), true, `missing layer directory: ${layer}`);
  }
  assert.equal(existsSync(join(agentRoot, 'core')), false, 'legacy agent/core directory must be removed');
  assert.equal(existsSync(join(agentRoot, 'model')), false, 'legacy agent/model directory must be removed');
  assert.equal(existsSync(join(agentRoot, 'backend', 'device.js')), false, 'legacy agent/backend/device.js must be replaced by backend/protocol/');
  assert.equal(existsSync(join(agentRoot, 'backend', 'conversations.js')), false, 'legacy agent/backend/conversations.js must be split');
});

test('five-layer dependency direction is strictly top-down with no forbidden imports', () => {
  const violations = [];
  let scannedFiles = 0;

  for (const layer of LAYERS) {
    const files = walkSources(join(agentRoot, layer));
    for (const file of files) {
      scannedFiles++;
      const relFile = relative(agentRoot, file).replace(/\\/g, '/');
      const specifiers = extractSpecifiers(readFileSync(file, 'utf8'));

      for (const specifier of specifiers) {
        if (specifier.startsWith('.')) {
          const targetPath = resolve(dirname(file), specifier);
          if (!existsSync(targetPath)) {
            violations.push(`${relFile}: unresolved relative import '${specifier}'`);
            continue;
          }
          const targetLayer = layerOf(targetPath);
          if (targetLayer && FORBIDDEN_LAYERS[layer].has(targetLayer)) {
            const relTarget = relative(agentRoot, targetPath).replace(/\\/g, '/');
            violations.push(`${relFile} (${layer}) must not import ${relTarget} (${targetLayer})`);
          }
        } else {
          const pkg = packageRoot(specifier);
          if (FORBIDDEN_PACKAGES[layer].has(pkg)) {
            violations.push(`${relFile} (${layer}) must not import infrastructure package '${specifier}'`);
          }
        }
      }
    }
  }

  assert.ok(scannedFiles >= 35, `expected to scan >= 35 source files across five layers, scanned ${scannedFiles}`);
  assert.deepEqual(violations, [], `Architecture dependency violations:\n${violations.join('\n')}`);
});

test('device-lock enforces per-device mutual exclusion cleanly', () => {
  const lock = createDeviceLock();
  assert.equal(lock.isLocked('dog-001'), false);
  assert.equal(lock.tryAcquire('dog-001'), true);
  assert.equal(lock.isLocked('dog-001'), true);
  assert.equal(lock.tryAcquire('dog-001'), false);
  assert.equal(lock.tryAcquire('dog-002'), true);
  assert.equal(lock.size(), 2);

  lock.release('dog-001');
  assert.equal(lock.isLocked('dog-001'), false);
  assert.equal(lock.tryAcquire('dog-001'), true);
  lock.release('dog-001');
  lock.release('dog-002');
  assert.equal(lock.size(), 0);
});

test('HTTP server serves /health/live, /health/ready, /health/metrics and builds UI /chat.js', async () => {
  const metrics = createMetrics();
  const chats = new Map();
  const messages = new Map();
  let nextMsg = 1;
  const store = {
    async create(session) { chats.set(session.id, structuredClone(session)); messages.set(session.id, []); },
    async get(id) { return chats.has(id) ? structuredClone(chats.get(id)) : null; },
    async list() { return [...chats.values()].map(s => structuredClone(s)); },
    async history(id, limit) { return (messages.get(id) ?? []).slice(-limit); },
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const userMessageId = String(nextMsg++);
      messages.get(id).push({ id: userMessageId, role: 'user', text, body: { text, action, ui_scope_area: uiScopeArea }, turnId });
      return { userMessageId };
    },
    async commitReply(session, message, turnId) {
      chats.set(session.id, structuredClone(session));
      const assistantMessageId = String(nextMsg++);
      messages.get(session.id).push({ id: assistantMessageId, role: 'assistant', text: message.text, body: message, turnId });
      return assistantMessageId;
    }
  };

  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    model: 'test-model',
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    choices: [{ message: { content: JSON.stringify({ intent: 'chat', reply: '你好，巡检系统已就绪。' }) } }]
  });

  const service = createChatService({
    store,
    device: async () => ({ state: 'idle', battery: 90, current_task: null, pending_tasks: [] }),
    catalog,
    runTurn: createAgent(catalog, createInterpreter(catalog, {
      model: { baseUrl: 'https://model.invalid', name: 'test-model', apiKey: '' },
      siteTimeZone: 'Asia/Shanghai'
    }, { metrics })),
    mode: 'model',
    modelName: 'test-model',
    queryLog: () => {},
    metrics
  });

  let ready = true;
  const server = createHttpServer(service, async () => ready, undefined, { metrics });

  function dispatch(method, url, { remoteAddress = '127.0.0.1', headers = {} } = {}) {
    return new Promise((resolveResponse, rejectResponse) => {
      const req = Object.assign(new EventEmitter(), { method, url, headers, socket: { remoteAddress } });
      const chunks = [];
      let status = 200;
      const resHeaders = {};
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        setTimeout() {},
        setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
        writeHead(code, h = {}) {
          status = code;
          this.headersSent = true;
          for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v;
        },
        write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; },
        end(chunk) {
          if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          this.writableEnded = true;
          resolveResponse({ status, headers: resHeaders, body: Buffer.concat(chunks).toString('utf8') });
        },
        destroy(err) {
          this.destroyed = true;
          if (err) rejectResponse(err);
        }
      });
      server.emit('request', req, res);
    });
  }

  try {
    const chat = await service.create('dog-001');
    const turn = await service.send(chat.id, { text: '你好' });
    assert.equal(turn.reply.text, '你好，巡检系统已就绪。');

    const liveRes = await dispatch('GET', '/health/live');
    assert.equal(liveRes.status, 200);
    assert.deepEqual(JSON.parse(liveRes.body), { status: 'live' });

    const readyRes = await dispatch('GET', '/health/ready');
    assert.equal(readyRes.status, 200);
    assert.deepEqual(JSON.parse(readyRes.body), { status: 'ready' });

    ready = false;
    const unreadyRes = await dispatch('GET', '/health/ready');
    assert.equal(unreadyRes.status, 503);
    assert.deepEqual(JSON.parse(unreadyRes.body), { status: 'unavailable' });

    const remoteMetricsRes = await dispatch('GET', '/health/metrics', { remoteAddress: '10.0.0.5' });
    assert.equal(remoteMetricsRes.status, 403);

    const metricsRes = await dispatch('GET', '/health/metrics');
    assert.equal(metricsRes.status, 200);
    const snap = JSON.parse(metricsRes.body);
    assert.equal(snap.model.calls, 1);
    assert.equal(snap.model.success, 1);
    assert.equal(snap.tokens.totalTokens, 150);
    assert.equal(snap.agent.turns, 1);
    assert.equal(snap.agent.completed, 1);

    const bundleRes = await dispatch('GET', '/chat.js');
    assert.equal(bundleRes.status, 200);
    assert.ok(bundleRes.body.length > 1000, 'UI bundle should compile cleanly via esbuild');
  } finally {
    globalThis.fetch = fetchOriginal;
    server.closeTaskStreams();
    await service.drain();
  }
});
