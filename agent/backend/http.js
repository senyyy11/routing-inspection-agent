import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { conversationEvents } from './sse.js';
import { serveTaskEvents } from './task-stream.js';

const assets = new Map([
  ['/', ['../ui/index.html', 'text/html']],
  ['/chat.css', ['../ui/chat.css', 'text/css']]
]);
const entry = fileURLToPath(new URL('../ui/chat.jsx', import.meta.url));

async function readBody(request) {
  const limit = 12000;
  function tooLarge() {
    request.resume();
    return Object.assign(new Error('请求内容过长。'), { status: 413 });
  }

  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw Object.assign(new Error('请求格式无效。'), { status: 400 });
  }
}

export function createHttpServer(conversations, isReady, schedules, { metrics, devRebuildUi } = {}) {
  let browserBundle;
  const taskStreams = new Set();
  let draining = false;
  const shouldRebuildUi = () => devRebuildUi ?? (process.env.DEV_REBUILD_UI === '1');
  const server = createServer({
    headersTimeout: 10000, requestTimeout: 15000, connectionsCheckingInterval: 1000
  }, async (req, res) => {
    res.setTimeout(conversations.responseTimeoutMs ?? 65000, () => res.destroy());
    const streaming = req.headers.accept?.split(',').some(value => /^text\/event-stream(?:\s*;|\s*$)/i.test(value.trim())
      && !/;\s*q\s*=\s*0(?:\.0*)?(?:\s*;|\s*$)/i.test(value));
    const events = conversationEvents(res, streaming);
    function send(status, type, data, extraHeaders = {}) {
      res.writeHead(status, {
        'Content-Type': type + '; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...extraHeaders
      });
      res.end(data);
    }
    const json = (status, data) => send(status, 'application/json', JSON.stringify(data));

    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (schedules && pathname === '/api/schedules' && req.method === 'GET') {
        return json(200, { enabled: schedules.enabled, siteTimeZone: schedules.siteTimeZone,
          schedules: await schedules.list(searchParams.get('includeDeleted') === 'true'),
          notifications: await schedules.notifications() });
      }
      if (schedules && pathname === '/api/schedules/notifications' && req.method === 'GET') {
        return json(200, { notifications: await schedules.notifications() });
      }
      if (schedules && pathname === '/api/schedules/proposals' && req.method === 'POST') {
        return json(201, await schedules.makeProposal(await readBody(req)));
      }
      const proposalId = pathname.match(/^\/api\/schedules\/proposals\/([a-f0-9-]+)\/confirm$/)?.[1];
      if (schedules && proposalId && req.method === 'POST') return json(200, await schedules.confirm(proposalId));
      const draftId = pathname.match(/^\/api\/schedules\/proposals\/([a-f0-9-]+)\/dismiss$/)?.[1];
      if (schedules && draftId && req.method === 'POST') {
        await schedules.dismiss(draftId);
        res.writeHead(204);
        return res.end();
      }
      const schedule = pathname.match(/^\/api\/schedules\/([a-f0-9-]+)(?:\/(runs|pause|resume|delete|skip))?$/);
      if (schedules && schedule) {
        const [, id, action] = schedule;
        if (req.method === 'GET' && action === 'runs') {
          const limit = Number(searchParams.get('limit'));
          return json(200, { runs: await schedules.runs(id, { ...(Number.isInteger(limit) && limit > 0 && { limit }),
            from: searchParams.get('from') ?? undefined, to: searchParams.get('to') ?? undefined }) });
        }
        if (req.method === 'GET' && !action) return json(200, await schedules.get(id));
        if (req.method === 'POST' && action === 'skip') {
          const body = await readBody(req);
          return json(200, await schedules.cancelOccurrence(id, body.date));
        }
        if (req.method === 'POST' && action && action !== 'runs') {
          await schedules.change(id, action);
          res.writeHead(204);
          return res.end();
        }
      }
      if (req.method === 'GET' && pathname === '/health/live') return json(200, { status: 'live' });
      if (req.method === 'GET' && pathname === '/health/ready') {
        const ready = await isReady();
        return json(ready ? 200 : 503, { status: ready ? 'ready' : 'unavailable' });
      }
      if (req.method === 'GET' && pathname === '/health/metrics') {
        const remote = req.socket?.remoteAddress;
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          return json(403, { error: '仅允许本机访问指标接口。' });
        }
        return json(200, metrics ? metrics.snapshot() : { status: 'disabled' });
      }
      if (req.method === 'GET' && assets.has(pathname)) {
        const [file, type] = assets.get(pathname);
        return send(200, type, await readFile(new URL(file, import.meta.url)));
      }
      if (req.method === 'GET' && pathname === '/chat.js') {
        const rebuild = shouldRebuildUi();
        const buildBundle = () => build({ entryPoints: [entry], bundle: true, write: false, jsx: 'automatic',
          minify: !rebuild, ...(rebuild && { sourcemap: 'inline' }) })
          .then(({ outputFiles }) => {
            const contents = outputFiles[0].contents;
            const etag = '"' + createHash('sha256').update(contents).digest('hex').slice(0, 16) + '"';
            return { contents, etag };
          });
        const built = rebuild ? await buildBundle()
          : await (browserBundle ??= buildBundle().catch(error => { browserBundle = undefined; throw error; }));
        if (req.headers['if-none-match'] === built.etag) {
          res.writeHead(304, { ETag: built.etag, 'Cache-Control': 'no-cache' });
          return res.end();
        }
        return send(200, 'text/javascript', built.contents, { ETag: built.etag, 'Cache-Control': 'no-cache' });
      }
      if (pathname === '/api/tasks' && req.method === 'GET') {
        return json(200, await conversations.tasks(searchParams.get('deviceId'), searchParams.get('offset')));
      }
      if (pathname === '/api/device-overview' && req.method === 'GET') {
        return json(200, await conversations.deviceOverview(searchParams.get('deviceId')));
      }
      if (pathname === '/api/chats') {
        if (req.method === 'GET') return json(200, await conversations.list(searchParams.get('archived') === '1',
          { includeCatalog: searchParams.get('chatsOnly') !== '1' }));
        if (req.method === 'POST') return json(201, await conversations.create((await readBody(req)).deviceId));
      }
      const archiveId = pathname.match(/^\/api\/chats\/([a-f\d-]+)\/archive$/)?.[1];
      if (archiveId && req.method === 'POST') {
        await conversations.archive(archiveId);
        res.writeHead(204);
        return res.end();
      }
      const cancelId = pathname.match(/^\/api\/chats\/([a-f\d-]+)\/request\/cancel$/)?.[1];
      if (cancelId && req.method === 'POST') {
        return json(200, await conversations.cancelRequest(cancelId, (await readBody(req)).client_request_id));
      }
      const taskChatId = pathname.match(/^\/api\/chats\/([a-f\d-]+)\/task\/events$/)?.[1];
      if (taskChatId && req.method === 'GET') {
        if (draining) return json(503, { error: '服务正在停止。' });
        taskStreams.add(res);
        res.once('close', () => taskStreams.delete(res));
        if (await serveTaskEvents(res, taskChatId, conversations.taskEventStore, req.headers['last-event-id']) || res.destroyed) return;
        return json(404, { error: '会话不存在。' });
      }
      const id = pathname.match(/^\/api\/chats\/([a-f\d-]+)$/)?.[1];
      if (!id) return json(404, { error: '页面不存在。' });
      if (req.method === 'GET') return json(200, await conversations.read(id, searchParams.get('before'), searchParams.get('resetQueryFocus') === '1'));
      if (req.method === 'DELETE') {
        await conversations.remove(id);
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== 'POST') return json(405, { error: '不支持的请求。' });
      const body = await readBody(req);
      const result = await conversations.send(id, body, streaming ? events : events.stage);
      if (streaming) return await events.finish(result);
      return json(200, result);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        console.error('HTTP stream failed:', error.code ?? error.name);
        return events.fail();
      }
      if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
        if (error.status === 413) res.setHeader('Connection', 'close');
        return json(error.status, { error: error.message });
      }
      console.error('HTTP request failed:', error.code ?? error.name);
      return json(500, { error: '请求处理失败，请查看服务日志。' });
    }
  });
  server.closeTaskStreams = () => {
    draining = true;
    for (const stream of taskStreams) stream.destroy();
  };
  return server;
}
