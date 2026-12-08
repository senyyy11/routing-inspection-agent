import { pinyin } from 'pinyin-pro';

const CN_DIGITS = Object.freeze({
  零: '0',
  〇: '0',
  一: '1',
  幺: '1',
  二: '2',
  两: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9'
});

export function normalizeChineseNumbers(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(
      /([一幺二两三四五六七八九])百(?:([零〇])([一幺二两三四五六七八九])|([一幺二两三四五六七八九])十([一幺二两三四五六七八九])?|([一幺二两三四五六七八九]))?(?=号)/g,
      (_, hundred, hasZero, zeroUnit, ten, tenUnit, shortTen) => {
        const h = Number(CN_DIGITS[hundred]);
        if (hasZero) return String(h * 100 + Number(CN_DIGITS[zeroUnit]));
        if (ten) return String(h * 100 + Number(CN_DIGITS[ten]) * 10 + (tenUnit ? Number(CN_DIGITS[tenUnit]) : 0));
        if (shortTen) return String(h * 100 + Number(CN_DIGITS[shortTen]) * 10);
        return String(h * 100);
      }
    )
    .replace(
      /([二两三四五六七八九])?十([一幺二两三四五六七八九])?(?=号)/g,
      (_, ten, unit) => {
        const tens = ten ? Number(CN_DIGITS[ten]) : 1;
        const units = unit ? Number(CN_DIGITS[unit]) : 0;
        return String(tens * 10 + units);
      }
    )
    .replace(
      /([零〇一幺二两三四五六七八九]{2,4})(?=号)/g,
      match => [...match].map(ch => CN_DIGITS[ch] ?? ch).join('')
    )
    .replace(
      /([零〇一幺二两三四五六七八九])(?=号)/g,
      (_, ch) => CN_DIGITS[ch] ?? ch
    );
}

export const DOMAIN_SYNONYM_GROUPS = Object.freeze([
  { tag: 'syn_coffee', terms: ['咖啡店', '咖啡厅', '咖啡馆', '喝咖啡', '买咖啡', '喝杯咖啡', '咖啡'] },
  { tag: 'syn_illegal_parking', terms: ['车辆违停', '违停', '乱停车', '违规停车', '违章停车', '禁停区停车'] },
  { tag: 'syn_leaves', terms: ['落叶', '树叶', '叶子', '枯叶', '掉叶', '扫叶'] },
  { tag: 'syn_fire', terms: ['火情', '起火', '明火', '火苗', '着火', '火灾', '失火', '火源', '有火'] },
  { tag: 'syn_window', terms: ['开关窗', '关窗', '开窗', '窗户', '窗子', '窗关', '窗没关', '窗敞着', '没关窗', '关严'] },
  { tag: 'syn_passage', terms: ['篮球场过道', '喷泉过道', '过道', '走廊', '通道'] },
  { tag: 'syn_flagpole', terms: ['国旗杆', '旗杆'] },
  { tag: 'syn_basketball', terms: ['篮球场', '球场'] },
  { tag: 'syn_fountain', terms: ['喷泉'] },
  { tag: 'syn_east_gate', terms: ['东门', '东出口', '东入口', '东边门口', '东侧出入口'] },
  { tag: 'syn_north_gate', terms: ['北门', '北出口', '北入口', '北边门口', '北侧出入口'] },
  { tag: 'syn_gate', terms: ['出入口', '门口', '大门'] },
  { tag: 'syn_schedule', terms: ['定时', '每天', '每日', '每周', '定期', '周期', '每晚', '明早起每天', '定时计划', '定时规则'] },
  { tag: 'syn_schedule_edit', terms: ['改定时', '修改定时', '暂停定时', '恢复定时', '删除定时', '调整定时', '暂停规则', '恢复规则'] },
  { tag: 'syn_cancel', terms: ['取消任务', '取消这', '取消当前', '取消巡检', '撤掉', '停掉', '终止任务', '停止任务', '不巡了', '取消'] },
  { tag: 'syn_query_progress', terms: ['查进度', '看进度', '查到哪', '做完了吗', '完成了吗', '怎么样了', '执行到哪', '进度', '状态'] },
  { tag: 'syn_query_device', terms: ['空着吗', '空闲吗', '忙不忙', '在干嘛', '在充电', '电量', '多少电', '设备状态', '机器狗状态', '先查设备'] },
  { tag: 'syn_query_alarm', terms: ['报警记录', '报过警', '出过告警', '告警记录', '有没有告警', '异常记录', '告警', '报警'] },
  { tag: 'syn_query_image', terms: ['抓拍图片', '抓拍照片', '巡检图片', '拍的图片', '照片', '截图', '图片', '发来看看'] },
  { tag: 'syn_query_list', terms: ['有哪些点位', '点位列表', '所有点位', '有哪些定时', '定时列表', '最近运行', '定时巡检规则', '看看有哪些', '查看定时'] },
  { tag: 'syn_patrol_go', terms: ['巡检', '去看看', '瞅一眼', '瞧瞧', '走一趟', '转一圈', '过去看', '巡一圈', '查一下', '帮我看'] }
]);

const NEGATED_CANCEL_PATTERN = /(?:不要|别|先别|不用|不必|千万别|勿)(?:取消|打断|停掉|停止|终止)/;
const NEGATED_CREATE_PATTERN = /(?:不要|别|先不|先别|不用|不必|无需)(?:下发|派发|新建|创建|执行|出动|发新?任务|建新?任务)|只(?:查|看|查询)/;
const ONLY_QUERY_CUE_PATTERN = /只(?:查|看|查询|问)|先查.*再决定|(?:不用|别|不要|先别)(?:下发|新建|创建|派发).*?(?:查|看)/;

export function normalizeLexicalText(text) {
  if (typeof text !== 'string') return '';
  return normalizeChineseNumbers(text.normalize('NFKC').toLowerCase())
    .replace(/[^\p{L}\p{N}]/gu, '');
}

export function extractSynonyms(text) {
  const normalized = normalizeLexicalText(text);
  const tags = new Set();
  if (!normalized) return tags;

  const negatedCancel = NEGATED_CANCEL_PATTERN.test(normalized);
  const negatedCreate = NEGATED_CREATE_PATTERN.test(normalized);
  const onlyQuery = ONLY_QUERY_CUE_PATTERN.test(normalized);

  if (negatedCancel) tags.add('syn_negated_cancel');
  if (negatedCreate) tags.add('syn_negated_create');
  if (onlyQuery) tags.add('syn_only_query');

  for (const group of DOMAIN_SYNONYM_GROUPS) {
    if (group.tag === 'syn_cancel' && negatedCancel) continue;
    if (group.tag === 'syn_patrol_go' && negatedCreate) continue;
    if (group.terms.some(term => normalized.includes(normalizeLexicalText(term)))) {
      tags.add(group.tag);
    }
  }
  if (negatedCreate && tags.has('syn_query_list')) {
    tags.delete('syn_schedule');
    tags.delete('syn_schedule_edit');
  }
  return tags;
}

export function charNgrams(normalized) {
  const grams = new Set();
  if (!normalized) return grams;
  const chars = [...normalized];
  if (chars.length <= 2) {
    grams.add(normalized);
    for (const ch of chars) grams.add(ch);
    return grams;
  }
  for (let i = 0; i <= chars.length - 2; i++) {
    grams.add(chars[i] + chars[i + 1]);
  }
  for (let i = 0; i <= chars.length - 3; i++) {
    grams.add(chars[i] + chars[i + 1] + chars[i + 2]);
  }
  return grams;
}

function toPinyinSyllables(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const raw = pinyin(text, { toneType: 'none', type: 'array', nonZh: 'consecutive' });
  return raw
    .map(part => String(part).toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
}

function pinyinJoined(text) {
  return toPinyinSyllables(text).join('');
}

export function tokenizeLexical(text) {
  const normalized = normalizeLexicalText(text);
  const tokens = [];
  if (!normalized) return tokens;

  // Alphanumeric segments (e.g. p1, 1号点, dog001)
  const alphaNums = normalized.match(/[a-z0-9]+/g) ?? [];
  for (const token of alphaNums) {
    tokens.push(token);
  }

  // Chinese 2-grams and 3-grams
  const cjk = normalized.replace(/[^一-龥]/g, '');
  const chars = [...cjk];
  if (chars.length === 1) {
    tokens.push(chars[0]);
  } else {
    for (let i = 0; i <= chars.length - 2; i++) {
      tokens.push(chars[i] + chars[i + 1]);
    }
    for (let i = 0; i <= chars.length - 3; i++) {
      tokens.push(chars[i] + chars[i + 1] + chars[i + 2]);
    }
  }

  // Canonical synonym tags (weighted twice so domain synonyms carry strong signal in BM25)
  for (const tag of extractSynonyms(text)) {
    tokens.push(tag, tag);
  }

  return tokens;
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

function computeNgramScore(queryGrams, docGrams) {
  if (!queryGrams.size || !docGrams.size) return 0;
  let hits = 0;
  for (const gram of queryGrams) {
    if (docGrams.has(gram)) hits++;
  }
  if (!hits) return 0;
  const containment = hits / queryGrams.size;
  const dice = (2 * hits) / (queryGrams.size + docGrams.size);
  return 0.72 * containment + 0.28 * dice;
}

function computeSynonymScore(querySyns, docSyns) {
  if (!querySyns.size || !docSyns.size) return 0;
  let hits = 0;
  for (const tag of querySyns) {
    if (docSyns.has(tag)) hits++;
  }
  if (!hits) return 0;
  const recall = hits / querySyns.size;
  const precision = hits / docSyns.size;
  return 0.78 * recall + 0.22 * precision;
}

function computePinyinScore(queryNorm, querySyllables, queryJoined, docTerms) {
  if (!queryJoined) return 0;
  let best = 0;
  const querySet = new Set(querySyllables.filter(s => s.length >= 2));
  const queryPinyinGrams = charNgrams(queryJoined);

  for (const term of docTerms) {
    const joined = pinyinJoined(term);
    if (!joined) continue;
    if (queryJoined === joined || queryNorm === joined) {
      best = Math.max(best, 1.0);
      continue;
    }
    if (joined.length >= 4 && (queryJoined.includes(joined) || joined.includes(queryJoined))) {
      const ratio = Math.min(queryJoined.length, joined.length) / Math.max(queryJoined.length, joined.length);
      best = Math.max(best, 0.7 + 0.25 * ratio);
      continue;
    }
    const termSyllables = toPinyinSyllables(term).filter(s => s.length >= 2);
    if (querySet.size && termSyllables.length) {
      let overlap = 0;
      for (const s of termSyllables) {
        if (querySet.has(s)) overlap++;
      }
      if (overlap > 0) {
        const sScore = overlap / Math.min(querySet.size, termSyllables.length);
        best = Math.max(best, 0.65 * sScore);
      }
    }
    if (joined.length >= 4 && queryJoined.length >= 4) {
      const gramOverlap = computeNgramScore(queryPinyinGrams, charNgrams(joined));
      best = Math.max(best, 0.55 * gramOverlap);
    }
  }
  return Math.min(1, best);
}

function computeDirectTermBoost(queryNorm, docTerms) {
  if (!queryNorm) return 0;
  let best = 0;
  for (const term of docTerms) {
    const key = normalizeLexicalText(term);
    if (!key || key.length < 2) continue;
    if (queryNorm === key) return 1.0;
    if (queryNorm.includes(key)) {
      best = Math.max(best, 0.78 + 0.18 * Math.min(1, key.length / queryNorm.length));
    } else if (key.includes(queryNorm) && queryNorm.length >= 2) {
      best = Math.max(best, 0.68 + 0.18 * (queryNorm.length / key.length));
    }
  }
  return Math.min(1, best);
}

export function scoreLexical(query, docs = []) {
  if (typeof query !== 'string' || !query.trim() || !Array.isArray(docs) || docs.length === 0) {
    return [];
  }

  const queryNorm = normalizeLexicalText(query);
  const queryTokens = tokenizeLexical(query);
  const queryTf = termFrequency(queryTokens);
  const queryGrams = charNgrams(queryNorm);
  const querySyns = extractSynonyms(query);
  const querySyllables = toPinyinSyllables(query);
  const queryPyJoined = querySyllables.join('');

  const prepared = docs.map((doc, index) => {
    const text = typeof doc === 'string' ? doc : String(doc?.text ?? '');
    const id = typeof doc === 'string' ? String(index) : String(doc?.id ?? index);
    const terms = Array.isArray(doc?.terms) && doc.terms.length ? doc.terms.filter(Boolean) : [text];
    const norm = normalizeLexicalText(text);
    const tokens = tokenizeLexical(text);
    return {
      id,
      doc,
      text,
      terms,
      norm,
      tokens,
      tf: termFrequency(tokens),
      grams: charNgrams(norm),
      syns: extractSynonyms(text)
    };
  });

  // Compute document frequencies & avgdl for BM25
  const N = prepared.length;
  const df = new Map();
  let totalLen = 0;
  for (const item of prepared) {
    totalLen += item.tokens.length;
    for (const token of item.tf.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }
  const avgdl = totalLen / Math.max(1, N);
  const k1 = 1.2;
  const b = 0.75;

  const idf = token => Math.log(1 + (N - (df.get(token) ?? 0) + 0.5) / ((df.get(token) ?? 0) + 0.5));

  // Query self-score denominator so BM25 stays calibrated in [0, 1]
  let selfBm25 = 0;
  const qLen = Math.max(1, queryTokens.length);
  for (const [token, freq] of queryTf.entries()) {
    const weight = idf(token);
    selfBm25 += weight * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (qLen / Math.max(1, avgdl)))));
  }
  const bm25Denom = Math.max(1e-6, selfBm25);

  const scored = prepared.map(item => {
    let rawBm25 = 0;
    const dl = Math.max(1, item.tokens.length);
    for (const [token] of queryTf.entries()) {
      const tf = item.tf.get(token) ?? 0;
      if (!tf) continue;
      const weight = idf(token);
      rawBm25 += weight * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / Math.max(1, avgdl)))));
    }
    const bm25Score = Math.min(1, rawBm25 / bm25Denom);
    const ngramScore = computeNgramScore(queryGrams, item.grams);
    const synonymScore = computeSynonymScore(querySyns, item.syns);
    const pinyinScore = computePinyinScore(queryNorm, querySyllables, queryPyJoined, item.terms);
    const directBoost = computeDirectTermBoost(queryNorm, item.terms);

    let combined;
    if (querySyns.size > 0 && synonymScore > 0) {
      combined = 0.35 * bm25Score + 0.20 * ngramScore + 0.35 * synonymScore + 0.10 * pinyinScore;
      // Preserve strong synonym matches when wording differs completely (e.g., "喝咖啡那块" vs "咖啡厅", "有没有车乱停" vs "车辆违停")
      combined = Math.max(combined, 0.72 * synonymScore + 0.18 * bm25Score + 0.10 * pinyinScore);
    } else {
      combined = 0.45 * bm25Score + 0.30 * ngramScore + 0.25 * pinyinScore;
    }

    if (pinyinScore >= 0.7) {
      combined = Math.max(combined, 0.78 * pinyinScore + 0.12 * bm25Score + 0.10 * ngramScore);
    }

    if (directBoost > 0) {
      combined = Math.max(combined, directBoost);
    }

    // Penalize positive action/cancel seeds when query explicitly negates them
    const isDocQueryLike = item.syns.has('syn_negated_cancel') || item.syns.has('syn_negated_create')
      || item.syns.has('syn_only_query') || item.syns.has('syn_query_progress')
      || item.syns.has('syn_query_device') || item.syns.has('syn_query_alarm')
      || item.syns.has('syn_query_image') || item.syns.has('syn_query_list');
    if (querySyns.has('syn_negated_cancel') && item.syns.has('syn_cancel') && !isDocQueryLike) {
      combined *= 0.25;
    }
    if (querySyns.has('syn_negated_create') && !isDocQueryLike) {
      combined *= 0.35;
    }

    const score = Number(Math.max(0, Math.min(1, combined)).toFixed(4));
    return {
      id: item.id,
      doc: item.doc,
      score,
      signals: {
        bm25: Number(bm25Score.toFixed(4)),
        ngram: Number(ngramScore.toFixed(4)),
        synonym: Number(synonymScore.toFixed(4)),
        pinyin: Number(pinyinScore.toFixed(4))
      }
    };
  });

  return scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
