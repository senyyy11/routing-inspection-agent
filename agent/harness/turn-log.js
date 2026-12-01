import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeUsage } from './metrics.js';

const defaultDirectory = fileURLToPath(new URL('../.local-run/turns/', import.meta.url));
const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;

function aggregateUsage(metadataList) {
  const withUsage = metadataList.filter(item => item?.usage && typeof item.usage === 'object');
  if (!withUsage.length) return null;
  const total = { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0 };
  for (const item of withUsage) {
    const normalized = normalizeUsage(item.usage);
    total.promptTokens += normalized.promptTokens;
    total.completionTokens += normalized.completionTokens;
    total.totalTokens += normalized.totalTokens;
    total.reasoningTokens += normalized.reasoningTokens;
  }
  return total;
}

export function turnLogRecord(event, { includeCatalog = false } = {}) {
  const evidence = event.evidence ?? [];
  const details = name => evidence.filter(item => item.event === name).map(item => item.detail);
  const outputs = details('model_output');
  const checks = details('model_validation');
  const routing = details('intent_route').at(-1) ?? {};
  const fallback = details('fallback').at(-1) ?? details('fallback_reason').at(-1);
  const change = details('draft_change').at(-1) ?? {};
  const metadataList = details('model_metadata');
  const metadata = metadataList.at(-1);
  const semanticRecall = details('semantic_recall').at(-1) ?? null;
  const promptStats = details('prompt_stats').at(-1) ?? null;
  const memoryContext = event.memory ?? details('memory_context').at(-1) ?? null;
  const loopStats = event.loop ?? details('agent_loop').at(-1) ?? details('loop_stats').at(-1) ?? null;
  const usage = event.usage ? normalizeUsage(event.usage) : aggregateUsage(metadataList);
  const semantic = semanticRecall
    ? {
      ...semanticRecall,
      ...(promptStats && { prompt_bytes: promptStats.bytes, static_prompt_bytes: promptStats.staticBytes, prompt_sections: promptStats.sections })
    }
    : (promptStats ? { degraded: null, prompt_bytes: promptStats.bytes, static_prompt_bytes: promptStats.staticBytes, prompt_sections: promptStats.sections } : null);
  return {
    ts: event.ts ?? new Date().toISOString(), conversation_id: event.chatId, turn_id: event.turnId ?? event.client_request_id ?? event.userMessageId,
    device_id: event.deviceId, user_text: event.text,
    model_call: { model_id: metadata?.modelId ?? event.modelId ?? null,
      latency_ms: metadata?.latency_ms ?? event.modelLatencyMs ?? null, raw_output: outputs[0]?.content ?? null },
    validation: { result: checks.at(-1)?.valid ?? null, errors: checks.filter(check => !check.valid),
      retry: outputs.length > 1 ? { raw_output: outputs.at(-1).content, result: checks.at(-1)?.valid ?? null } : null },
    routing: { ...routing, fallback_reason: fallback?.reason ?? fallback?.code ?? routing.fallback_reason ?? event.fallbackReason ?? null },
    draft: { before: change.before, after: change.after, version_before: change.before?.version ?? null, version_after: change.after?.version ?? null },
    ...(semantic && { semantic }),
    ...(memoryContext && { memory: memoryContext }),
    ...(loopStats && { loop: loopStats }),
    ...(usage && { usage }),
    reply_text: event.reply, card_events: event.cardEvents ?? [],
    // Keep compact replay context (omit full catalog by default to prevent log bloat).
    replay: { session: event.replaySession, ...(includeCatalog && event.replayCatalog ? { catalog: event.replayCatalog } : {}), action: event.action, evidence },
    request: event.request ?? null
  };
}

export function createTurnLogger(env = {}) {
  const directory = resolve(env.directory ?? env.TURN_LOG_DIR ?? defaultDirectory);
  const path = join(directory, 'turns.jsonl');
  const maxBytes = positive(env.maxBytes ?? env.TURN_LOG_MAX_BYTES, 10 * 1024 * 1024);
  const files = positive(env.maxFiles ?? env.TURN_LOG_MAX_FILES, 5);
  const includeCatalog = env.includeCatalog !== undefined ? Boolean(env.includeCatalog) : env.TURN_LOG_REPLAY === '1';
  let queue = Promise.resolve();
  async function write(event) {
    if (event.event !== 'inspection_turn') return;
    await mkdir(dirname(path), { recursive: true });
    const line = JSON.stringify(turnLogRecord(event, { includeCatalog })) + '\n';
    const size = await stat(path).then(info => info.size, error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    if (size && size + Buffer.byteLength(line) > maxBytes) {
      const oldest = join(directory, `turns.${files}.jsonl`);
      await unlink(oldest).catch(error => { if (error.code !== 'ENOENT') throw error; });
      for (let index = files - 1; index >= 1; index--) {
        await rename(join(directory, `turns.${index}.jsonl`), join(directory, `turns.${index + 1}.jsonl`))
          .catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      await rename(path, join(directory, 'turns.1.jsonl'));
    }
    await appendFile(path, line, 'utf8');
  }
  const log = event => {
    const result = queue.then(() => write(event));
    queue = result.catch(() => {});
    return result;
  };
  log.flush = () => queue;
  log.directory = directory;
  return log;
}

export async function readTurnLogs(directory = defaultDirectory, filters = {}) {
  const paths = (await readdir(directory)).filter(name => /^turns(?:\.\d+)?\.jsonl$/.test(name));
  const records = [];
  for (const name of paths) {
    const lines = createInterface({ input: createReadStream(join(directory, name), 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (filters.conversation_id && record.conversation_id !== filters.conversation_id) continue;
      if (filters.turn_id && record.turn_id !== filters.turn_id) continue;
      records.push(record);
    }
  }
  return records.sort((a, b) => a.ts.localeCompare(b.ts));
}
