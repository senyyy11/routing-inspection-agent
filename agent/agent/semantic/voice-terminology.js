import { pinyin } from 'pinyin-pro';

const DEFAULT_MAX_POINTS = 60;
const DEFAULT_MAX_CHARS = 800;

const GENERIC_VOICE_TERMS = [
  '巡检',
  '查看设备状态',
  '返航',
  '充电',
  '取消任务',
  '告警',
  '抓拍图片',
  '确认下发',
  '确认打断并下发',
  '取消本次下发'
];

const STOPWORDS = new Set([
  '为什么',
  '怎么样',
  '什么时候',
  '在哪里',
  '可以吗',
  '是不是',
  '有没有',
  '不知道',
  '没关系',
  '不要紧',
  '请帮我',
  '帮我查',
  '帮我看',
  '看一下',
  '查一下',
  '告诉我',
  '确认下发',
  '取消本次',
  '取消下发',
  '重新检查',
  '确认取消',
  '确认规则',
  '修改参数'
]);

const DISMISS_PHRASES = new Set([
  '取消本次下发',
  '取消下发',
  '不下了',
  '不用了',
  '撤回',
  '取消提议',
  '算了'
]);

const CANCEL_CONFIRM_PHRASES = new Set([
  '确认',
  '确认取消',
  '确认取消任务',
  '是的取消'
]);

const SCHEDULE_CONFIRM_PHRASES = new Set([
  '确认',
  '确认规则',
  '确认定时',
  '确认定时规则',
  '确认下发'
]);

const REFRESH_PHRASES = new Set([
  '重新检查',
  '重新检查设备状态',
  '刷新状态'
]);

const EDIT_PHRASES = new Set([
  '修改参数',
  '改一下参数',
  '我要修改'
]);

const INTERRUPT_PHRASES = new Set([
  '确认打断',
  '确认打断并下发',
  '打断并下发'
]);

const SUBMIT_CONFIRM_PHRASES = new Set([
  '确认',
  '确认下发',
  '确认执行',
  '好的确认',
  '可以下发',
  '下发吧'
]);

const PREEMPT_VAGUE_PHRASES = new Set([
  ...SUBMIT_CONFIRM_PHRASES,
  '好的'
]);

export const PREEMPT_CLARIFY_REPLY = '当前设备正在运行任务，如需打断请明确说“确认打断并下发”，或说“取消本次下发”。';

function dedupeStrings(values) {
  const seen = new Set();
  const result = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function orderActivePoints(catalog) {
  const rawPoints = Array.isArray(catalog?.points) ? catalog.points : [];
  const activePoints = rawPoints.filter(point => point && point.status !== 'disabled');
  const defaultRouteIds = Array.isArray(catalog?.defaultRoutes) && catalog.defaultRoutes.length > 0
    ? catalog.defaultRoutes.flatMap(route => (Array.isArray(route?.points) ? route.points : []))
    : (Array.isArray(catalog?.defaultRoute) ? catalog.defaultRoute : []);
  if (defaultRouteIds.length === 0) return activePoints;

  const routeRank = new Map();
  defaultRouteIds.forEach((entry, index) => {
    const id = typeof entry === 'string' ? entry : (entry?.point_id ?? entry?.id);
    if (typeof id === 'string' && id && !routeRank.has(id)) {
      routeRank.set(id, index);
    }
  });

  const prioritized = [];
  const rest = [];
  for (const point of activePoints) {
    const id = point.point_id ?? point.id;
    if (typeof id === 'string' && routeRank.has(id)) {
      prioritized.push({ point, rank: routeRank.get(id) });
    } else {
      rest.push(point);
    }
  }
  prioritized.sort((a, b) => a.rank - b.rank);
  return [...prioritized.map(item => item.point), ...rest];
}

function extractCatalogData(catalog, { pointLimit = Infinity } = {}) {
  const devices = dedupeStrings(
    (Array.isArray(catalog?.devices) ? catalog.devices : []).map(device => device?.name)
  );

  const orderedPoints = orderActivePoints(catalog);
  const cappedPoints = Number.isFinite(pointLimit) ? orderedPoints.slice(0, pointLimit) : orderedPoints;

  const regions = dedupeStrings(
    orderedPoints.flatMap(point => (
      Array.isArray(point.regions) && point.regions.length > 0
        ? point.regions
        : [point.region ?? point.area]
    ))
  );

  const pointNameTerms = dedupeStrings(cappedPoints.map(point => point.name));
  const pointExtraTerms = dedupeStrings(
    cappedPoints.flatMap(point => [
      ...(Array.isArray(point.aliases) ? point.aliases : []),
      point.number
    ])
  );
  const allPointTerms = dedupeStrings([...pointNameTerms, ...pointExtraTerms]);
  const pointTerms = Number.isFinite(pointLimit) ? allPointTerms.slice(0, pointLimit) : allPointTerms;

  const detectionNames = dedupeStrings([
    ...(catalog?.detectionCatalog && typeof catalog.detectionCatalog === 'object'
      ? Object.values(catalog.detectionCatalog).map(item => (typeof item === 'string' ? item : item?.name))
      : []),
    ...(catalog?.detections && typeof catalog.detections === 'object'
      ? Object.values(catalog.detections)
      : [])
  ]);
  const detectionTerms = dedupeStrings(
    detectionNames.flatMap(name => (name.endsWith('检测') ? [name] : [name, `${name}检测`]))
  );

  const skillTerms = dedupeStrings(
    catalog?.skills && typeof catalog.skills === 'object'
      ? Object.values(catalog.skills).map(skill => (typeof skill === 'string' ? skill : skill?.name))
      : []
  );

  const rawDefaultRoutes = Array.isArray(catalog?.defaultRoutes) ? catalog.defaultRoutes : [];
  const defaultRouteTerms = dedupeStrings([
    ...rawDefaultRoutes.flatMap(route => [
      route?.name,
      ...(Array.isArray(route?.aliases) ? route.aliases : [])
    ]),
    typeof catalog?.defaultRouteName === 'string' ? catalog.defaultRouteName : null
  ]);
  const hasDefaultRoute = (Array.isArray(catalog?.defaultRoute) && catalog.defaultRoute.length > 0)
    || rawDefaultRoutes.some(route => Array.isArray(route?.points) && route.points.length > 0);
  const defaultRouteName = typeof catalog?.defaultRouteName === 'string' && catalog.defaultRouteName.trim()
    ? catalog.defaultRouteName.trim()
    : null;

  return {
    devices,
    regions,
    pointTerms,
    detectionTerms,
    skillTerms,
    hasDefaultRoute,
    defaultRouteName,
    defaultRouteTerms
  };
}

function renderHotwordPrompt({ devices, regions, points, terms }) {
  const sections = [];
  if (devices.length > 0) sections.push(`设备[${devices.join('、')}]`);
  if (regions.length > 0) sections.push(`区域[${regions.join('、')}]`);
  if (points.length > 0) sections.push(`点位[${points.join('、')}]`);
  if (terms.length > 0) sections.push(`术语[${terms.join('、')}]`);
  if (sections.length === 0) {
    return '这是工业巡检场景的中文语音指令，请准确识别巡检设备、点位与操作口令。仅输出转写文本，不要解释。';
  }
  return `这是工业巡检场景的中文语音指令，请准确识别以下信息：${sections.join('；')}。仅输出转写文本，不要解释。`;
}

export function buildVoiceHotwordPrompt(catalog, { maxPoints = DEFAULT_MAX_POINTS, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const pointLimit = Number.isInteger(maxPoints) && maxPoints >= 0 ? maxPoints : DEFAULT_MAX_POINTS;
  const charLimit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;

  const {
    devices,
    regions,
    pointTerms,
    detectionTerms,
    skillTerms,
    hasDefaultRoute,
    defaultRouteName,
    defaultRouteTerms
  } = extractCatalogData(catalog, { pointLimit });

  const terms = dedupeStrings([
    ...skillTerms,
    ...detectionTerms,
    ...(hasDefaultRoute ? ['默认路线'] : []),
    ...defaultRouteTerms,
    ...(defaultRouteName ? [defaultRouteName] : []),
    ...GENERIC_VOICE_TERMS
  ]);

  const buckets = {
    devices: [...devices],
    regions: [...regions],
    points: [...pointTerms],
    terms
  };

  let prompt = renderHotwordPrompt(buckets);
  const trimOrder = ['points', 'terms', 'regions', 'devices'];
  while (prompt.length > charLimit) {
    let trimmed = false;
    for (const key of trimOrder) {
      if (buckets[key].length > 0) {
        buckets[key].pop();
        trimmed = true;
        break;
      }
    }
    if (!trimmed) break;
    prompt = renderHotwordPrompt(buckets);
  }

  return prompt.length > charLimit ? prompt.slice(0, charLimit) : prompt;
}

const DIGIT_PINYIN = Object.freeze({
  0: 'ling',
  1: 'yi',
  2: 'er',
  3: 'san',
  4: 'si',
  5: 'wu',
  6: 'liu',
  7: 'qi',
  8: 'ba',
  9: 'jiu'
});

const ZH_DIGIT_TO_ASCII = Object.freeze({
  零: '0',
  〇: '0',
  一: '1',
  幺: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9'
});

const DIGIT_CONTEXT_CHAR = /[0-9零〇一幺二两三四五六七八九十百号楼点杠\-]/;

function normalizeDigitVariant(str) {
  return [...str].map(ch => ZH_DIGIT_TO_ASCII[ch] ?? ch).join('');
}

function toPinyinArray(str) {
  const chars = [...str];
  const raw = pinyin(str, { toneType: 'none', type: 'array', nonZh: 'spaced' });
  const expanded = [];
  for (const token of raw) {
    const s = String(token).toLowerCase();
    if (s.length > 1 && /^[0-9]+$/.test(s)) {
      for (const ch of s) expanded.push(ch);
    } else {
      expanded.push(s);
    }
  }
  const aligned = expanded.length === chars.length
    ? expanded
    : chars.map(ch => {
      const py = pinyin(ch, { toneType: 'none', type: 'array', nonZh: 'spaced' });
      return String(py[0] ?? ch).toLowerCase();
    });
  return aligned.map((token, idx) => {
    const ch = chars[idx];
    if (ch === '〇') return 'ling';
    if (ch === '幺') {
      const prev = chars[idx - 1] ?? '';
      const next = chars[idx + 1] ?? '';
      if (DIGIT_CONTEXT_CHAR.test(prev) || DIGIT_CONTEXT_CHAR.test(next)) return 'yi';
    }
    return DIGIT_PINYIN[token] ?? token;
  });
}

function buildHomophoneIndex(catalog) {
  const {
    devices,
    regions,
    pointTerms,
    detectionTerms,
    skillTerms,
    hasDefaultRoute,
    defaultRouteName,
    defaultRouteTerms
  } = extractCatalogData(catalog);

  const candidates = dedupeStrings([
    ...devices,
    ...pointTerms,
    ...detectionTerms,
    ...skillTerms,
    ...regions,
    ...(hasDefaultRoute ? ['默认路线'] : []),
    ...defaultRouteTerms,
    ...(defaultRouteName ? [defaultRouteName] : [])
  ]);

  const byKey = new Map();
  for (const entity of candidates) {
    const codePoints = [...entity];
    if (codePoints.length < 3) continue;
    if (!/\p{Script=Han}/u.test(entity)) continue;
    if (/[\p{P}\p{S}\s]/u.test(entity)) continue;
    if (STOPWORDS.has(entity)) continue;

    const py = toPinyinArray(entity);
    if (py.length !== codePoints.length) continue;

    const key = py.join('\u0000');
    let group = byKey.get(key);
    if (!group) {
      group = new Set();
      byKey.set(key, group);
    }
    group.add(entity);
  }

  const uniqueByLength = new Map();
  for (const [key, group] of byKey.entries()) {
    const variants = [...group];
    const normalizedVariants = new Set(variants.map(normalizeDigitVariant));
    if (normalizedVariants.size !== 1) continue;
    const [entity] = variants;
    const len = [...entity].length;
    let bucket = uniqueByLength.get(len);
    if (!bucket) {
      bucket = new Map();
      uniqueByLength.set(len, bucket);
    }
    bucket.set(key, entity);
  }

  const lengthsDesc = [...uniqueByLength.keys()].sort((a, b) => b - a);
  return { uniqueByLength, lengthsDesc };
}

export function correctVoiceTranscript(text, catalog) {
  if (typeof text !== 'string') {
    return { text: '', rawText: '', corrected: false, corrections: [] };
  }
  if (!text.trim()) {
    return { text, rawText: text, corrected: false, corrections: [] };
  }

  const { uniqueByLength, lengthsDesc } = buildHomophoneIndex(catalog);
  if (lengthsDesc.length === 0) {
    return { text, rawText: text, corrected: false, corrections: [] };
  }

  const chars = [...text];
  const textPy = toPinyinArray(text);
  if (textPy.length !== chars.length) {
    return { text, rawText: text, corrected: false, corrections: [] };
  }

  const out = [];
  const corrections = [];
  let index = 0;

  while (index < chars.length) {
    let matchedLen = 0;
    for (const len of lengthsDesc) {
      if (index + len > chars.length) continue;
      const segment = chars.slice(index, index + len).join('');
      if (STOPWORDS.has(segment) || /[\p{P}\p{S}\s]/u.test(segment)) continue;

      const key = textPy.slice(index, index + len).join('\u0000');
      const target = uniqueByLength.get(len)?.get(key);
      if (!target) continue;

      if (segment !== target) {
        out.push(target);
        corrections.push({ from: segment, to: target });
      } else {
        out.push(segment);
      }
      matchedLen = len;
      break;
    }

    if (matchedLen > 0) {
      index += matchedLen;
    } else {
      out.push(chars[index]);
      index += 1;
    }
  }

  return {
    text: out.join(''),
    rawText: text,
    corrected: corrections.length > 0,
    corrections
  };
}

export function matchPendingCardCommand(text, pending, { now = Date.now() } = {}) {
  if (typeof text !== 'string' || !pending || pending.state !== 'proposed') return null;
  if (typeof pending.id !== 'string' || pending.id.trim().length === 0) return null;
  if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) return null;
  if (!['submit', 'cancel', 'schedule'].includes(pending.kind)) return null;

  const normalized = text.trim().replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
  if (!normalized) return null;

  const confirm = (choice, label) => ({
    kind: 'confirm',
    choice,
    label,
    action: {
      type: 'confirm',
      id: pending.id,
      choice,
      draft_id: pending.draftId ?? null,
      draft_version: pending.draftVersion ?? 0
    }
  });

  if (DISMISS_PHRASES.has(normalized)) {
    return confirm('dismiss', '取消本次下发');
  }

  if (pending.kind === 'cancel') {
    if (CANCEL_CONFIRM_PHRASES.has(normalized)) {
      return confirm('cancel', '确认取消任务');
    }
    return null;
  }

  if (pending.kind === 'schedule') {
    if (SCHEDULE_CONFIRM_PHRASES.has(normalized)) {
      return confirm('activate_schedule', '确认定时规则');
    }
    return null;
  }

  // pending.kind === 'submit'
  if (pending.device_state_at_confirm?.state === 'unavailable' && REFRESH_PHRASES.has(normalized)) {
    return confirm('refresh', '重新检查设备状态');
  }

  if (!pending.mayPreempt && EDIT_PHRASES.has(normalized)) {
    return confirm('edit', '修改参数');
  }

  if (pending.mayPreempt) {
    if (INTERRUPT_PHRASES.has(normalized)) {
      return confirm('interrupt', '确认打断并下发');
    }
    if (PREEMPT_VAGUE_PHRASES.has(normalized)) {
      return { kind: 'clarify_preempt', reply: PREEMPT_CLARIFY_REPLY };
    }
    return null;
  }

  const options = Array.isArray(pending.options) ? pending.options : null;
  if (options?.some(option => option?.choice === 'interrupt') && INTERRUPT_PHRASES.has(normalized)) {
    return confirm('interrupt', '确认打断并下发');
  }

  if (pending.device_state_at_confirm?.state !== 'unavailable'
    && (!options || options.some(option => option?.choice === 'submit'))
    && SUBMIT_CONFIRM_PHRASES.has(normalized)) {
    return confirm('submit', '确认下发');
  }

  return null;
}
