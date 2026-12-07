import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildVoiceHotwordPrompt,
  correctVoiceTranscript,
  matchPendingCardCommand
} from '../agent/semantic/voice-terminology.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const modulePath = resolve(testDir, '../agent/semantic/voice-terminology.js');

function makeNeutralCatalog() {
  return {
    skills: { inspection: { name: '通用巡检' } },
    devices: [
      { id: 'dev-a', name: '测试设备甲' },
      { id: 'dev-b', name: '测试设备乙' }
    ],
    detections: {
      cap_a: '检测能力甲',
      cap_b: '检测能力乙'
    },
    points: [
      {
        point_id: 'pt1',
        name: '三号测试点',
        aliases: ['主测试点', '三号位'],
        region: '测试北区',
        status: 'enabled'
      },
      {
        point_id: 'pt2',
        name: '四号点位区',
        aliases: ['点位二'],
        area: '测试西区',
        status: 'enabled'
      },
      {
        point_id: 'pt-disabled',
        name: '已停用点位',
        aliases: ['停用别名'],
        region: '停用南区',
        status: 'disabled'
      }
    ],
    defaultRoute: ['pt2', 'pt1']
  };
}

test('voice-terminology.js contains zero hardcoded catalog names', () => {
  const source = readFileSync(modulePath, 'utf8');
  for (const forbidden of ['转角咖啡', '咖啡厅', '咖啡店', '一号主变', '现场一号狗', '一号狗', '二号狗', '红外测温', '表计读数', '外观检查', '开关窗']) {
    assert.equal(source.includes(forbidden), false, `voice-terminology.js must not hardcode '${forbidden}'`);
  }
});

test('buildVoiceHotwordPrompt builds dynamic prompt from custom and empty catalogs without hardcoded terms', () => {
  const custom = makeNeutralCatalog();
  const prompt = buildVoiceHotwordPrompt(custom);

  assert.match(prompt, /测试设备甲/);
  assert.match(prompt, /测试设备乙/);
  assert.match(prompt, /测试北区/);
  assert.match(prompt, /测试西区/);
  assert.match(prompt, /三号测试点/);
  assert.match(prompt, /主测试点/);
  assert.match(prompt, /四号点位区/);
  assert.match(prompt, /检测能力甲/);
  assert.match(prompt, /检测能力乙/);
  assert.match(prompt, /通用巡检/);
  assert.match(prompt, /默认路线/);
  assert.match(prompt, /返航/);

  assert.doesNotMatch(prompt, /已停用点位/);
  assert.doesNotMatch(prompt, /停用南区/);
  assert.doesNotMatch(prompt, /转角咖啡/);
  assert.doesNotMatch(prompt, /一号狗/);

  const emptyPrompt = buildVoiceHotwordPrompt({ devices: [], points: [], detections: {}, skills: {}, defaultRoute: [] });
  assert.equal(typeof emptyPrompt, 'string');
  assert.ok(emptyPrompt.length > 0);
  assert.doesNotMatch(emptyPrompt, /转角咖啡/);
  assert.doesNotMatch(emptyPrompt, /一号狗/);
  assert.doesNotMatch(emptyPrompt, /默认路线/);
  assert.match(emptyPrompt, /返航/);
});

test('buildVoiceHotwordPrompt enforces maxPoints, defaultRoute priority, and maxChars limits', () => {
  const points = Array.from({ length: 150 }, (_, index) => {
    const n = index + 1;
    return {
      point_id: `pt-${n}`,
      name: `${n}号点位项`,
      aliases: [`${n}号点位别名`],
      region: `第${(index % 20) + 1}区域`,
      status: 'enabled'
    };
  });
  const bigCatalog = {
    skills: { inspection: { name: '通用巡检技能' } },
    devices: [{ id: 'dev-1', name: '测试巡检设备一号' }],
    detections: { d1: '检测能力一', d2: '检测能力二' },
    points,
    defaultRoute: ['pt-140', 'pt-135']
  };

  const defaultPrompt = buildVoiceHotwordPrompt(bigCatalog);
  assert.ok(defaultPrompt.length <= 800, `expected <= 800 chars, got ${defaultPrompt.length}`);
  assert.match(defaultPrompt, /140号点位项/);
  assert.match(defaultPrompt, /135号点位项/);
  assert.doesNotMatch(defaultPrompt, /100号点位项/);

  const customPrompt = buildVoiceHotwordPrompt(bigCatalog, { maxPoints: 10, maxChars: 180 });
  assert.ok(customPrompt.length <= 180, `expected <= 180 chars, got ${customPrompt.length}`);
  assert.doesNotMatch(customPrompt, /20号点位项/);

  const tinyPrompt = buildVoiceHotwordPrompt(bigCatalog, { maxPoints: 5, maxChars: 30 });
  assert.ok(tinyPrompt.length <= 30);

  const nullPrompt = buildVoiceHotwordPrompt(null);
  assert.equal(typeof nullPrompt, 'string');
  assert.ok(nullPrompt.length > 0 && nullPrompt.length <= 800);
});

test('correctVoiceTranscript performs conservative homophone correction from dynamic catalog', () => {
  const custom = {
    ...makeNeutralCatalog(),
    points: [
      ...makeNeutralCatalog().points,
      { point_id: 'pt-short', name: '短点', aliases: ['二号'], region: '北区', status: 'enabled' }
    ]
  };

  const fixed = correctVoiceTranscript('让测试设备甲去三号策试店做检测能里甲', custom);
  assert.equal(fixed.text, '让测试设备甲去三号测试点做检测能力甲');
  assert.equal(fixed.rawText, '让测试设备甲去三号策试店做检测能里甲');
  assert.equal(fixed.corrected, true);
  assert.deepEqual(fixed.corrections, [
    { from: '三号策试店', to: '三号测试点' },
    { from: '检测能里甲', to: '检测能力甲' }
  ]);

  const accurate = correctVoiceTranscript('去三号测试点', custom);
  assert.equal(accurate.text, '去三号测试点');
  assert.equal(accurate.corrected, false);
  assert.deepEqual(accurate.corrections, []);

  // Short (< 3 chars) entities like 短点 / 二号 must never be replaced
  const shortSkip = correctVoiceTranscript('去短店和二号位', custom);
  assert.equal(shortSkip.text, '去短店和二号位');
  assert.equal(shortSkip.corrected, false);
  assert.deepEqual(shortSkip.corrections, []);

  // Disabled point must not be corrected
  const disabledSkip = correctVoiceTranscript('去已停用店位', custom);
  assert.equal(disabledSkip.text, '去已停用店位');
  assert.equal(disabledSkip.corrected, false);

  // Empty catalog must not replace anything
  const emptyResult = correctVoiceTranscript('去三号策试店', { devices: [], points: [], detections: {}, skills: {} });
  assert.equal(emptyResult.text, '去三号策试店');
  assert.equal(emptyResult.corrected, false);
  assert.deepEqual(emptyResult.corrections, []);
});

test('correctVoiceTranscript uses longest-match sliding window and preserves stopwords & punctuation', () => {
  const catalog = {
    devices: [{ id: 'd1', name: '测试设备甲' }],
    points: [
      { point_id: 'p1', name: '东区一号点位', status: 'enabled' },
      { point_id: 'p2', name: '一号点位', status: 'enabled' },
      { point_id: 'p3', name: '三号测试点位区', status: 'enabled' },
      { point_id: 'p4', name: '测试点', status: 'enabled' }
    ],
    detections: {},
    skills: {}
  };

  const longest1 = correctVoiceTranscript('去东区一号店位检查', catalog);
  assert.equal(longest1.text, '去东区一号点位检查');
  assert.equal(longest1.corrected, true);
  assert.deepEqual(longest1.corrections, [{ from: '东区一号店位', to: '东区一号点位' }]);

  const longest2 = correctVoiceTranscript('去三号策试店位区，然后确认下发。', catalog);
  assert.equal(longest2.text, '去三号测试点位区，然后确认下发。');
  assert.equal(longest2.corrected, true);
  assert.deepEqual(longest2.corrections, [{ from: '三号策试店位区', to: '三号测试点位区' }]);
});

test('correctVoiceTranscript skips ambiguous pinyin collisions (2+ entities sharing pinyin)', () => {
  const catalog = {
    devices: [{ id: 'd1', name: '测试设备甲' }],
    points: [
      { point_id: 'a', name: '东区一号甲', region: '东区', status: 'enabled' },
      { point_id: 'b', name: '东区一号假', region: '东区', status: 'enabled' },
      { point_id: 'c', name: '北区测试点', region: '北区', status: 'enabled' },
      { point_id: 'd', name: '北区备用点', aliases: ['北区策试店'], region: '北区', status: 'enabled' },
      { point_id: 'e', name: '西区点位乙', region: '西区', status: 'enabled' }
    ],
    detections: {},
    skills: {}
  };

  const collided1 = correctVoiceTranscript('去东区一号加', catalog);
  assert.equal(collided1.text, '去东区一号加');
  assert.equal(collided1.corrected, false);
  assert.deepEqual(collided1.corrections, []);

  const collided2 = correctVoiceTranscript('检查北区测室店', catalog);
  assert.equal(collided2.text, '检查北区测室店');
  assert.equal(collided2.corrected, false);
  assert.deepEqual(collided2.corrections, []);

  // Non-colliding term in same catalog still corrects
  const nonColliding = correctVoiceTranscript('去东区一号加和西区店位乙', catalog);
  assert.equal(nonColliding.text, '去东区一号加和西区点位乙');
  assert.equal(nonColliding.corrected, true);
  assert.deepEqual(nonColliding.corrections, [{ from: '西区店位乙', to: '西区点位乙' }]);
});

test('matchPendingCardCommand enforces state, expiration, punctuation normalization, and metadata', () => {
  const now = 100_000;
  const active = {
    id: 'card-1',
    kind: 'submit',
    state: 'proposed',
    expiresAt: now + 30_000,
    draftId: 'draft-uuid-1',
    draftVersion: 3
  };

  assert.equal(matchPendingCardCommand('确认下发', null, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', undefined, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', { ...active, state: 'confirmed' }, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', { ...active, state: 'superseded' }, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', { ...active, expiresAt: now }, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', { ...active, expiresAt: now - 1 }, { now }), null);
  assert.equal(matchPendingCardCommand('', active, { now }), null);
  assert.equal(matchPendingCardCommand('   。。。  ', active, { now }), null);
  assert.equal(matchPendingCardCommand(null, active, { now }), null);

  for (const input of [' 确认下发。 ', '“确认”', '\t好的确认...\n']) {
    const matched = matchPendingCardCommand(input, active, { now });
    assert.equal(matched?.kind, 'confirm');
    assert.equal(matched?.choice, 'submit');
    assert.deepEqual(matched?.action, {
      type: 'confirm',
      id: 'card-1',
      choice: 'submit',
      draft_id: 'draft-uuid-1',
      draft_version: 3
    });
  }

  // Fallback draftId -> null, draftVersion -> 0
  const noDraft = { id: 'card-2', kind: 'cancel', state: 'proposed', expiresAt: now + 1000 };
  assert.deepEqual(matchPendingCardCommand('确认取消！', noDraft, { now })?.action, {
    type: 'confirm',
    id: 'card-2',
    choice: 'cancel',
    draft_id: null,
    draft_version: 0
  });

  // Extra words must never fuzzy-match
  assert.equal(matchPendingCardCommand('确认下发吧现在', active, { now }), null);
  assert.equal(matchPendingCardCommand('把第二站换成配电室', active, { now }), null);
});

test('matchPendingCardCommand covers full card kind and whitelist matrix', () => {
  const now = 200_000;
  const base = { id: 'c1', state: 'proposed', expiresAt: now + 60_000, draftId: 'd1', draftVersion: 1 };

  // 1. Normal submit card
  const normalSubmit = { ...base, kind: 'submit', options: [{ choice: 'submit' }] };
  for (const phrase of ['确认', '确认下发', '确认执行', '好的确认', '可以下发', '下发吧']) {
    assert.equal(matchPendingCardCommand(phrase, normalSubmit, { now })?.choice, 'submit');
  }
  for (const phrase of ['修改参数', '改一下参数', '我要修改']) {
    assert.equal(matchPendingCardCommand(phrase, normalSubmit, { now })?.choice, 'edit');
  }
  assert.equal(matchPendingCardCommand('重新检查', normalSubmit, { now }), null);

  // 2. Preempt submit card (mayPreempt: true)
  const preemptSubmit = { ...base, kind: 'submit', mayPreempt: true, options: [{ choice: 'submit' }] };
  for (const vague of ['确认', '好的确认。', '确认下发', '确认执行', '可以下发', '下发吧', '好的']) {
    const res = matchPendingCardCommand(vague, preemptSubmit, { now });
    assert.equal(res?.kind, 'clarify_preempt');
    assert.equal(
      res?.reply,
      '当前设备正在运行任务，如需打断请明确说“确认打断并下发”，或说“取消本次下发”。'
    );
  }
  for (const explicit of ['确认打断', '确认打断并下发！', '打断并下发']) {
    const res = matchPendingCardCommand(explicit, preemptSubmit, { now });
    assert.equal(res?.kind, 'confirm');
    assert.equal(res?.choice, 'interrupt');
  }
  assert.equal(matchPendingCardCommand('修改参数', preemptSubmit, { now }), null);
  assert.equal(matchPendingCardCommand('取消本次下发', preemptSubmit, { now })?.choice, 'dismiss');

  // 3. Busy submit card with explicit interrupt option (!mayPreempt)
  const busyInterrupt = {
    ...base,
    kind: 'submit',
    options: [{ choice: 'submit' }, { choice: 'interrupt' }]
  };
  assert.equal(matchPendingCardCommand('确认打断并下发', busyInterrupt, { now })?.choice, 'interrupt');
  assert.equal(matchPendingCardCommand('确认下发', busyInterrupt, { now })?.choice, 'submit');

  // 4. Cancel card
  const cancelCard = { ...base, kind: 'cancel' };
  for (const phrase of ['确认', '确认取消', '确认取消任务', '是的取消']) {
    assert.equal(matchPendingCardCommand(phrase, cancelCard, { now })?.choice, 'cancel');
  }
  assert.equal(matchPendingCardCommand('修改参数', cancelCard, { now }), null);

  // 5. Schedule card
  const scheduleCard = { ...base, kind: 'schedule' };
  for (const phrase of ['确认', '确认规则', '确认定时', '确认定时规则', '确认下发']) {
    assert.equal(matchPendingCardCommand(phrase, scheduleCard, { now })?.choice, 'activate_schedule');
  }
  assert.equal(matchPendingCardCommand('修改参数', scheduleCard, { now }), null);

  // 6. Unavailable submit card
  const unavailableCard = {
    ...base,
    kind: 'submit',
    device_state_at_confirm: { state: 'unavailable' },
    options: []
  };
  for (const phrase of ['重新检查', '重新检查设备状态', '刷新状态']) {
    assert.equal(matchPendingCardCommand(phrase, unavailableCard, { now })?.choice, 'refresh');
  }
  assert.equal(matchPendingCardCommand('确认下发', unavailableCard, { now }), null);

  // 7. Dismiss across all valid card kinds
  for (const card of [normalSubmit, preemptSubmit, cancelCard, scheduleCard, unavailableCard]) {
    for (const phrase of ['取消本次下发，', '取消下发', '不下了', '不用了', '撤回', '取消提议', '算了']) {
      assert.equal(matchPendingCardCommand(phrase, card, { now })?.choice, 'dismiss');
    }
  }

  // 8. Defensive hardening: blank id, malformed options entries, unavailable without options
  assert.equal(matchPendingCardCommand('确认下发', { ...normalSubmit, id: '' }, { now }), null);
  assert.equal(matchPendingCardCommand('确认下发', { ...normalSubmit, id: '   ' }, { now }), null);
  assert.equal(
    matchPendingCardCommand('确认下发', { ...normalSubmit, options: [null, undefined, {}] }, { now }),
    null
  );
  assert.equal(
    matchPendingCardCommand('确认打断并下发', { ...normalSubmit, options: [null, undefined] }, { now }),
    null
  );
  assert.equal(
    matchPendingCardCommand('确认下发', { ...normalSubmit, options: [null, { choice: 'submit' }] }, { now })?.choice,
    'submit'
  );
  const unavailableNoOptions = {
    ...base,
    kind: 'submit',
    device_state_at_confirm: { state: 'unavailable' }
  };
  assert.equal(matchPendingCardCommand('确认下发', unavailableNoOptions, { now }), null);
  assert.equal(matchPendingCardCommand('重新检查', unavailableNoOptions, { now })?.choice, 'refresh');
});
