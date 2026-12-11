import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';

const defaultFixture = new URL('../test/fixtures/task1-spoken-cases.json', import.meta.url);

function classifyIntent(parsed) {
  if (!parsed) return 'unknown';
  if (parsed.intent === 'create' || parsed.intent === 'submit_task') return 'create';
  if (parsed.intent === 'cancel') return 'cancel';
  if (parsed.intent === 'query') {
    const first = parsed.queries?.[0];
    if (!first) return 'unknown';
    if (first.subject === 'device') return 'device_status';
    if (first.subject === 'task') {
      if (first.attributes.includes('alarms')) return 'alarms';
      return 'status';
    }
  }
  return parsed.intent;
}

function makeSession(preset) {
  const base = { id: 'eval-chat', deviceId: 'dog-001', phase: 'draft', draft: {}, draftVersion: 0 };
  if (preset === 'bound_task') {
    base.tasks = [{
      id: 'local-task-1', chatId: 'eval-chat', deviceId: 'dog-001', taskId: 'dog-task-01', status: 'running',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      summary: { device: '一号狗', points: [{ name: '巡检点001-窗户', skill: '窗户检测' }] }
    }];
  }
  return base;
}

function mockTools() {
  return {
    deviceStatus: async () => ({ state: 'idle', battery: 86, current_task: null, pending_tasks: [] }),
    deviceAlarms: async () => ({ status: 'ok', alarms: [] }),
    readTask: async (_task, action) => action === 'alarms' ? { status: 'running', alarms: [] } : { status: 'running', progress: 50, results: [] }
  };
}

function entityMatches(expected, reply, session) {
  if (!expected) return { tp: 0, fp: 0, fn: 0 };
  let tp = 0, fp = 0, fn = 0;
  const check = (exp, act) => {
    if (exp === undefined) return;
    if (exp === act) tp++;
    else { fn++; if (act !== undefined) fp++; }
  };
  if (expected.points) {
    const actualPoints = reply.proposal?.routeSnapshot?.resolved_points ?? [];
    if (actualPoints.length) {
      const expectedIds = expected.points.map(p => p.id);
      if (JSON.stringify(actualPoints) === JSON.stringify(expectedIds)) tp++;
      else { fn++; fp++; }
    } else if (['POINT_DETECTION', 'UNSUPPORTED_DETECTION', 'FIRE_CANNOT_DISABLE'].includes(reply.errorCode)) {
      // Correctly intercepted unsupported detection or disabled fire attempt.
      tp++;
    } else {
      fn++;
    }
  }
  const draft = reply.proposal?.draft ?? session.draft ?? {};
  check(expected.timing, draft.timing);
  if (expected.count !== undefined) check(expected.count, draft.count);
  if (expected.priority !== undefined) check(expected.priority, draft.priority);
  return { tp, fp, fn };
}

function outcomeMatches(item, reply, session) {
  switch (item.expectedOutcome) {
    case 'propose': return Boolean(reply.proposal?.kind === 'submit');
    case 'clarify_route': return !reply.proposal && session.taskDraft?.missing?.includes('route');
    case 'intercept_detection': return !reply.proposal && ['POINT_DETECTION', 'UNSUPPORTED_DETECTION', 'FIRE_CANNOT_DISABLE'].includes(reply.errorCode);
    case 'intercept_location': return !reply.proposal && ['POINT_NOT_FOUND', 'POINT_AMBIGUOUS'].includes(reply.errorCode);
    case 'query_ok': return reply.readonly === true && Boolean(reply.queryResults?.length) && reply.queryResults.every(r => r.status === 'ok');
    case 'query_no_task': return reply.readonly === true && reply.queryResults?.some(r => ['not_found', 'none_current'].includes(r.status));
    case 'propose_cancel': return Boolean(reply.proposal?.kind === 'cancel' || reply.taskChoices?.intent === 'cancel');
    default: return false;
  }
}

export async function runTask1Eval({ dryRun = true, env = process.env, fixtureUrl = defaultFixture } = {}) {
  const cases = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  const results = [];
  let intentHits = 0, fullPass = 0, totalTp = 0, totalFp = 0, totalFn = 0;

  for (const item of cases) {
    const session = makeSession(item.sessionPreset);
    let capturedIntent = null;
    const interpret = dryRun
      ? async request => {
        const fetchOriginal = globalThis.fetch;
        globalThis.fetch = async () => Response.json({ model: 'dry-run', choices: [{ message: { content: JSON.stringify(item.mockModelOutput) } }] });
        try {
          const parsed = await createInterpreter(catalog, { MODEL_BASE_URL: 'https://dry-run.invalid', MODEL_NAME: 'dry-run' })(request);
          capturedIntent = parsed.input;
          return parsed;
        } finally { globalThis.fetch = fetchOriginal; }
      }
      : async request => {
        const parsed = await createInterpreter(catalog, env)(request);
        capturedIntent = parsed.input;
        return parsed;
      };

    const reply = await createAgent(catalog, interpret)({
      session, text: item.text, history: [], tools: mockTools()
    });
    const intentOk = classifyIntent(capturedIntent) === item.expectedIntent;
    const outcomeOk = outcomeMatches(item, reply, session);
    const entities = entityMatches(item.expectedEntities, reply, session);
    const passed = intentOk && outcomeOk && entities.fn === 0;
    if (intentOk) intentHits++;
    if (passed) fullPass++;
    totalTp += entities.tp;
    totalFp += entities.fp;
    totalFn += entities.fn;
    results.push({ id: item.id, intentOk, outcomeOk, passed, replyText: reply.text, errorCode: reply.errorCode ?? null });
  }

  const precision = totalTp + totalFp ? totalTp / (totalTp + totalFp) : 1;
  const recall = totalTp + totalFn ? totalTp / (totalTp + totalFn) : 1;
  const entityF1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    total: cases.length,
    dryRun,
    intentAccuracy: intentHits / cases.length,
    entityF1,
    passRate: fullPass / cases.length,
    failed: results.filter(r => !r.passed),
    results
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  if (!dryRun && !process.env.MODEL_BASE_URL) {
    console.error('请配置 MODEL_BASE_URL / MODEL_NAME（或在本地离线验证时传入 --dry-run）。');
    process.exit(1);
  }
  const summary = await runTask1Eval({ dryRun });
  console.log(JSON.stringify({
    total: summary.total,
    dryRun: summary.dryRun,
    intentAccuracy: `${(summary.intentAccuracy * 100).toFixed(1)}%`,
    entityF1: `${(summary.entityF1 * 100).toFixed(1)}%`,
    passRate: `${(summary.passRate * 100).toFixed(1)}%`,
    failed: summary.failed
  }, null, 2));
}
