import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { conversationEvents } from './events.js';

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

export function createHttpServer(conversations, isReady) {
  let browserBundle;
  return createServer({
    headersTimeout: 10000, requestTimeout: 15000, connectionsCheckingInterval: 1000
  }, async (req, res) => {
    res.setTimeout(45000, () => res.destroy());
    const streaming = req.headers.accept?.split(',').some(value => /^text\/event-stream(?:\s*;|\s*$)/i.test(value.trim())
      && !/;\s*q\s*=\s*0(?:\.0*)?(?:\s*;|\s*$)/i.test(value));
    const events = conversationEvents(res, streaming);
    function send(status, type, data) {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(data);
    }
    const json = (status, data) => send(status, 'application/json', JSON.stringify(data));

    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && pathname === '/health/live') return json(200, { status: 'live' });
      if (req.method === 'GET' && pathname === '/health/ready') {
        const ready = await isReady();
        return json(ready ? 200 : 503, { status: ready ? 'ready' : 'unavailable' });
      }
      if (req.method === 'GET' && assets.has(pathname)) {
        const [file, type] = assets.get(pathname);
        return send(200, type, await readFile(new URL(file, import.meta.url)));
      }
      if (req.method === 'GET' && pathname === '/chat.js') {
        browserBundle ??= build({ entryPoints: [entry], bundle: true, write: false, jsx: 'automatic', minify: true })
          .catch(error => { browserBundle = undefined; throw error; });
        const { outputFiles } = await browserBundle;
        return send(200, 'text/javascript', outputFiles[0].contents);
      }
      if (pathname === '/api/tasks' && req.method === 'GET') {
        return json(200, await conversations.tasks(searchParams.get('deviceId'), searchParams.get('offset')));
      }
      if (pathname === '/api/chats') {
        if (req.method === 'GET') return json(200, await conversations.list());
        if (req.method === 'POST') return json(201, await conversations.create((await readBody(req)).deviceId));
      }
      const archiveId = pathname.match(/^\/api\/chats\/([a-f\d-]+)\/archive$/)?.[1];
      if (archiveId && req.method === 'POST') {
        await conversations.archive(archiveId);
        res.writeHead(204);
        return res.end();
      }
      const id = pathname.match(/^\/api\/chats\/([a-f\d-]+)$/)?.[1];
      if (!id) return json(404, { error: '页面不存在。' });
      if (req.method === 'GET') return json(200, await conversations.read(id, searchParams.get('before')));
      if (req.method === 'DELETE') {
        await conversations.remove(id);
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== 'POST') return json(405, { error: '不支持的请求。' });
      const body = await readBody(req);
      const result = await conversations.send(id, body, events.stage);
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
}
