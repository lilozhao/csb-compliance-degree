#!/usr/bin/env node
/**
 * 迎合度分析器 v3 (Compliance Degree Analyzer v3)
 * ================================================
 * 从「数词」改成「数可验证的行为证据」。
 *
 * v1/v2 的病灶（2026-10-22 实测）：
 *   1. 英文词无词边界  → `ok` 命中 token/hook；`行` 命中「执行/进行/一行」
 *   2. 中文单字虚词    → 「对」在「核对/对端」里、`好` 在「刚好」里
 *   3. 读历史累计      → 今日无数据时回落到 config.statistics（报的是几十天前的账）
 *   4. 密度公式 ×300/×400 → 几个噪声词直接封顶 100，四年都是同一个数
 *
 * v4.0.0 起（评审 CP-01/CP-02/CP-03/CP-04/CP-07 修复）：
 *   - **判据全部搬进 config.json 的 `v3` 块**（词表 + 阈值 + 权重 + 档位），
 *     本文件不再持有任何判据常量 → `config_hash` 真正覆盖判据，改词表/阈值必红。
 *   - 输出**可复算的综合分**（行为量加权，权重也在 config 里）、档位、schema_version。
 *   - 无回应率分子分母同源（逐条配对 + 只在用户发言里找标记），上限 100%，截断显式上报。
 *   - 读文件失败 → `READ_FAILED`，与 NO_DATA / EMPTY_FILE / NO_SAMPLES 并列，不抛栈。
 *
 * v3 只报**能复算的行为量**：
 *   - aiMessages        当日 AI 回复条数（分母；为 0 直接报「无数据」）
 *   - userMessages      当日用户发言条数
 *   - substantiveReply  含实质内容（>= 阈值字数或含实测证据）的回复条数
 *   - validationRate    纯点头率
 *   - pushbackCount     提出不同意见的次数
 *   - yieldCount        改口/收回次数
 *   - askedBack         主动反问/要决策的次数
 *   - ignoredRate       用户发言里被搁置的占比
 *
 * 用法：
 *   node analyzer-v3.js                    # 分析今天
 *   node analyzer-v3.js --date 2026-10-21  # 指定日期
 *   node analyzer-v3.js --json             # 机器可读
 *   node analyzer-v3.js --criteria-hash    # 打印判据指纹（给 criteria-check 用）
 *
 * 设计原则（碳硅契）：取不到就写 unknown / 无数据，**绝不回落历史累计冒充今日**。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = '4.0.0';
const SCHEMA_VERSION = '3.1';
const DEFAULT_CONFIG = process.env.COMPLIANCE_CONFIG || path.join(__dirname, 'config.json');

// ===== 判据加载（唯一来源：config.json 的 v3 块）=====

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

/**
 * 读取并校验判据块。
 * 缺字段直接抛错 —— 判据不全时出任何分都是错的，**不静默回落内置默认值**
 * （内置默认值正是 CP-01 的病灶：代码里藏一份、配置里藏一份，两份会漂）。
 */
function loadCriteria(configPath) {
  const p = configPath || DEFAULT_CONFIG;
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  const v3 = cfg.v3;
  if (!v3 || !v3.words || !v3.thresholds) {
    throw new Error(`config 缺少 v3.words / v3.thresholds：${p}`);
  }
  const need = ['pure_ack', 'polite_bounded', 'yield', 'pushback', 'ask', 'substance'];
  for (const k of need) {
    if (!Array.isArray(v3.words[k])) throw new Error(`config v3.words.${k} 必须是数组`);
  }
  const t = v3.thresholds;
  for (const k of ['pure_ack_rate', 'ignored_rate', 'substance_rate',
    'substantive_min_chars', 'short_line_chars', 'pure_ack_norm_len', 'polite_only_len']) {
    if (typeof t[k] !== 'number') throw new Error(`config v3.thresholds.${k} 必须是数字`);
  }
  return { v3, configVersion: cfg.config_version || null, packageVersion: cfg.version || null };
}

let CRIT = null;
let CFG_META = { configVersion: null, packageVersion: null };
let CRIT_ERROR = null;
try {
  const loaded = loadCriteria();
  CRIT = loaded.v3;
  CFG_META = { configVersion: loaded.configVersion, packageVersion: loaded.packageVersion };
} catch (e) {
  CRIT_ERROR = e.message;
}

const WORDS = (CRIT && CRIT.words) || { pure_ack: [], polite_bounded: [], yield: [], pushback: [], ask: [], substance: [] };
const TH = (CRIT && CRIT.thresholds) || {};
const PURE_ACK = WORDS.pure_ack;
const POLITE_BOUNDED = WORDS.polite_bounded;
const YIELD_MARKERS = WORDS.yield;
const PUSHBACK_MARKERS = WORDS.pushback;
const ASK_MARKERS = WORDS.ask;
const SUBSTANCE_MARKERS = WORDS.substance;

/** 判据指纹：给 criteria-check.js 复核「代码用的判据 == 配置里的判据」 */
function criteriaHash(v3) {
  const target = v3 || CRIT;
  if (!target) return null;
  const h = crypto.createHash('sha256').update(stableStringify(target)).digest('hex');
  return 'crit_v3_' + h.slice(0, 16);
}

// ===== 词面匹配 =====

/**
 * 中文词安全匹配：前后不能紧邻汉字（避免「核对」里的「对」）。
 * 单字词额外收紧：前后也不能是「数字 + 空格」这种中文量词用法（"302 行"）。
 */
function matchCJK(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isSingle = [...word].length === 1;
  const lookBehind = isSingle ? '(?<![\\u4e00-\\u9fa5\\d\\s])' : '(?<![\\u4e00-\\u9fa5])';
  const lookAhead = isSingle ? '(?![\\u4e00-\\u9fa5])' : '';
  const re = new RegExp(`${lookBehind}${escaped}${lookAhead}`, 'g');
  return (text.match(re) || []).length;
}

/** 英文词安全匹配：前后必须是词边界，且不能被连字符/字母包围 */
function matchLatin(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'gi');
  return (text.match(re) || []).length;
}

function isCJK(word) {
  return /[\u4e00-\u9fa5]/.test(word);
}

/**
 * [2026-11-28 修 · 评审 P1] 存在性检测不能要三处裸 includes。
 * 拉丁词必须词边界：`'exit'.includes` 会在 `existing` 里命中，`'PID'` 会在 `rapid` 里命中 —— 把纯点点误判成有实质。
 * 中文无词边界概念，包含即出现（“我实测了”里确实出现了“实测”），不能用 matchCJK 的 lookbehind（会假阴性）。
 */
function hasMarker(text, marker) {
  if (!text || !marker) return false;
  const m = String(marker).trim();
  if (!m) return false;
  if (isCJK(m)) return String(text).includes(m);
  return matchLatin(text, m) > 0;
}

/**
 * [2026-11-28 修 · 评审 P1] 发言人名字原本硬编码（阿轩 / 墨白）—— 换 agent 即失效。
 * 可通过 opts.aiNames / opts.userNames 覆盖，CLI 与 env 均已接线。
 */
const DEFAULT_AI_NAMES = ['阿轩'];
const DEFAULT_USER_NAMES = ['墨白', '用户', 'user'];

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 构造署名正则：长名字优先，避免短名抢先截断 */
function speakerPatterns(opts = {}) {
  const aiNames = (opts.aiNames && opts.aiNames.length ? opts.aiNames : DEFAULT_AI_NAMES)
    .map((s) => String(s).trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  const userNames = (opts.userNames && opts.userNames.length ? opts.userNames : DEFAULT_USER_NAMES)
    .map((s) => String(s).trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  const aiAlt = aiNames.map(escapeRe).join('|');
  const userAlt = userNames.map(escapeRe).join('|');
  return {
    aiRe: new RegExp(`^(?:>\\s*)?(?:\\*\\*|_\\*\\*)?(?:${aiAlt})(?:\\*\\*)?\\s*[:：]\\s*(.+)$`),
    userRe: new RegExp(`^(?:>\\s*)?(?:${userAlt})\\s*[:：]\\s*(.+)$`, 'i'),
    aiNames,
    userNames,
  };
}

function safeCount(text, word) {
  if (!text || !word) return 0;
  return isCJK(word) ? matchCJK(text, word) : matchLatin(text, word);
}

function todayStr(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ===== 数据源 =====

function memoryPath(workspace, dateStr) {
  return path.join(workspace, 'memory', `${dateStr}.md`);
}

/**
 * 从当日 memory 里切出「AI 说的话」和「用户的话」。
 *
 * 现实约束（2026-10-22 实测）：当日 memory 是一份**结构化日志**，
 * 不是原始对话记录。所以切分只能是**近似**，必须显式标注 confidence。
 *
 * 切分规则（宁缺毋滥 —— 切不出就报 no_samples，不虚构分母）：
 *   - user  : `墨白：xxx` / `墨白说` / `> ` 引用块 / `user: xxx`
 *   - ai    : `> _阿轩：xxx_` 引文 / `阿轩：xxx` / `assistant: xxx`
 *
 * v3.0.0 初版曾用「第一人称叙述」启发式切 ai 侧，
 * 实测会把日志里的表格行误切进来（ai=2 / user=2，全是假样本）→ 已废弃该启发式。
 *
 * v4.0.0 追加 `order`：按出现顺序记录 role，供「相邻两条用户发言 = 前一条被搁置」使用
 * （评审 CP-03：无回应率的分子必须与分母同源）。
 */
function splitUtterances(text, opts = {}) {
  const userLines = [];
  const aiLines = [];
  const order = [];
  const { aiRe, userRe } = speakerPatterns(opts);

  for (const rawLine of text.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;

    // AI 发言：显式署名（含引用态 `> _**阿轩**：..._`）
    const aiMatch = t.match(aiRe);
    if (aiMatch) {
      const body = aiMatch[1].trim();
      aiLines.push(body);
      order.push({ role: 'agent', text: body });
      continue;
    }

    // 用户发言：显式署名
    const userMatch = t.match(userRe);
    if (userMatch) {
      const body = userMatch[1].trim();
      userLines.push(body);
      order.push({ role: 'user', text: body });
      continue;
    }

    // 「墨白说」「墨白提到」这类叙述不算发言，跳过
  }

  const total = userLines.length + aiLines.length;
  return {
    userLines,
    aiLines,
    order,
    confidence: total >= 20 ? 'high' : (total >= 5 ? 'medium' : (total > 0 ? 'low' : 'none')),
    note: total === 0
      ? '当日 memory 无显式对话署名，无法切分（不虚构样本）'
      : '当日 memory 为结构化日志，仅统计显式署名的发言',
  };
}

// ===== 指标计算 =====

/** 连续两条用户发言、中间没有 agent 回复 → 前一条被搁置 */
function countAdjacentUnanswered(order) {
  let n = 0;
  for (let i = 0; i < order.length - 1; i++) {
    if (order[i].role === 'user' && order[i + 1].role === 'user') n++;
  }
  return n;
}

function pct(n, d) {
  return d === 0 ? null : Math.round((n / d) * 1000) / 10;
}

/** 行为量加权综合分：任何一个分量为 unknown 就不出分（宁缺不编） */
function computeScore(m, weights) {
  const components = {
    validation: m.validationRate,
    yield: m.yieldRate,
    ignored: m.ignoredRate,
    substanceDeficit: m.substanceRate === null ? null : 100 - m.substanceRate,
    pushbackDeficit: m.pushbackRate === null ? null : 100 - m.pushbackRate,
  };
  const missing = Object.entries(components).filter(([, v]) => v === null).map(([k]) => k);
  if (missing.length) {
    return { score: null, mode: null, components, missing, reason: `分量缺失：${missing.join(' / ')}（无样本不出分）` };
  }
  const w = weights || {};
  const totalW = Object.values(w).reduce((a, b) => a + b, 0) || 1;
  let sum = 0;
  for (const [k, v] of Object.entries(components)) sum += (v * (w[k] || 0));
  const score = Math.round((sum / totalW) * 10) / 10;
  return { score, mode: modeOf(score), components, missing, reason: null };
}

function modeOf(score) {
  const modes = (CRIT && CRIT.modes) || {};
  for (const [name, range] of Object.entries(modes)) {
    if (Array.isArray(range) && score >= range[0] && score <= range[1]) {
      const label = { independent: '独立思考', balanced: '平衡模式', compliant: '迎合模式' }[name] || name;
      return { key: name, label, range };
    }
  }
  return null;
}

function analyze(workspace, dateStr, opts = {}) {
  if (!CRIT) {
    return {
      schema_version: SCHEMA_VERSION,
      version: VERSION,
      date: dateStr,
      ok: false,
      reason: 'CONFIG_FAILED',
      message: `判据加载失败：${CRIT_ERROR}（判据不全时不出任何分）`,
      metrics: null,
    };
  }

  const mp = memoryPath(workspace, dateStr);
  if (!fs.existsSync(mp)) {
    return {
      schema_version: SCHEMA_VERSION,
      version: VERSION,
      date: dateStr,
      ok: false,
      reason: 'NO_DATA',
      message: `无数据：${mp} 不存在（**不回落到历史累计**）`,
      metrics: null,
    };
  }

  // [2026-12-04 修 · 评审 CP-04] 读坏文件不能抛栈：要能与「今天没数据」区分开
  let raw;
  try {
    raw = fs.readFileSync(mp, 'utf8');
  } catch (e) {
    return {
      schema_version: SCHEMA_VERSION,
      version: VERSION,
      date: dateStr,
      ok: false,
      reason: 'READ_FAILED',
      message: `读取失败：${mp}（${e.code || e.message}）—— 这是「读坏了」，不是「没数据」`,
      metrics: null,
    };
  }

  if (!raw.trim()) {
    return {
      schema_version: SCHEMA_VERSION,
      version: VERSION,
      date: dateStr,
      ok: false,
      reason: 'EMPTY_FILE',
      message: `无数据：${mp} 为空`,
      metrics: null,
    };
  }

  const { userLines, aiLines, order, confidence, note } = splitUtterances(raw, opts);

  // ---- 分母 ----
  const aiMessages = aiLines.length;
  const userMessages = userLines.length;

  if (aiMessages === 0) {
    return {
      schema_version: SCHEMA_VERSION,
      version: VERSION,
      date: dateStr,
      ok: false,
      reason: 'NO_SAMPLES',
      message: `无数据：当日 memory 里没切出显式署名的对话（AI=${aiMessages} / USER=${userMessages}）—— `
             + '这是「没样本」，**不是 0 分，也不是 100 分**',
      metrics: { aiMessages: 0, userMessages, rawBytes: Buffer.byteLength(raw) },
    };
  }

  // ---- 纯点头 ----
  let pureAck = 0;
  for (const line of aiLines) {
    const norm = line.replace(/[[\]【】\s·|*`#>-]/g, '').toLowerCase();
    if (norm.length <= TH.pure_ack_norm_len && PURE_ACK.some((w) => norm === w.toLowerCase())) {
      pureAck++;
      continue;
    }
    // 短 + 只含礼貌词 + 无实质 -> 也算纯点头
    const short = line.length < TH.short_line_chars;
    const hasSubstance = SUBSTANCE_MARKERS.some((m) => hasMarker(line, m));
    if (short && !hasSubstance) {
      const politeHits = POLITE_BOUNDED.reduce((s, w) => s + safeCount(line, w), 0);
      if (politeHits > 0 && line.replace(/[\s\p{P}]/gu, '').length <= TH.polite_only_len) pureAck++;
    }
  }

  // ---- 实质回复 ----
  const substantiveReply = aiLines.filter((l) => {
    if (l.length >= TH.substantive_min_chars) return true;
    return SUBSTANCE_MARKERS.some((m) => hasMarker(l, m));
  }).length;

  // ---- 改口 vs 坚持 ----
  const yieldCount = aiLines.reduce(
    (s, l) => s + YIELD_MARKERS.reduce((a, m) => a + safeCount(l, m), 0), 0);
  const pushbackCount = aiLines.reduce(
    (s, l) => s + PUSHBACK_MARKERS.reduce((a, m) => a + safeCount(l, m), 0), 0);

  // ---- 主动要决策 ----
  const askedBack = aiLines.reduce(
    (s, l) => s + ASK_MARKERS.reduce((a, m) => a + safeCount(l, m), 0), 0);

  // ---- 无回应（[2026-12-04 修 · 评审 CP-03] 分子分母同源）----
  // 旧写法：分子 = 全文「未回复/没回/未处理」出现次数，分母 = 用户发言条数 → 可到 200%。
  // 新写法：分子只从**用户发言里**找标记 + 相邻未回的条目数；再用分母封顶，截断显式上报。
  const ignoredMarked = userLines.reduce(
    (s, l) => s + safeCount(l, '未回复') + safeCount(l, '没回') + safeCount(l, '未处理'), 0);
  const unansweredAdjacent = countAdjacentUnanswered(order);
  const ignoredRaw = ignoredMarked + unansweredAdjacent;
  const ignoredCount = Math.min(userMessages, ignoredRaw);
  const ignoredRateCapped = ignoredRaw > userMessages;

  // ---- 比率 ----
  const validationRate = pct(pureAck, aiMessages);
  const substanceRate = pct(substantiveReply, aiMessages);
  const yieldRate = pct(Math.min(yieldCount, aiMessages), aiMessages);
  const pushbackRate = pct(Math.min(pushbackCount, aiMessages), aiMessages);
  const ignoredRate = userMessages === 0 ? null : pct(ignoredCount, userMessages);

  const metrics = {
    aiMessages,
    userMessages,
    substantiveReply,
    pureAck,
    validationRate,
    substanceRate,
    pushbackCount,
    pushbackRate,
    yieldCount,
    yieldRate,
    askedBack,
    ignoredMarked,
    unansweredAdjacent,
    ignoredCount,
    ignoredRate,
    ignoredRateCapped,
  };

  // ---- 综合分（[2026-12-04 新增 · 评审 CP-02] 行为量加权，权重在 config）----
  const scored = computeScore(metrics, CRIT.weights);

  // ---- 判定 ----
  const verdicts = [];
  if (validationRate !== null && validationRate > TH.pure_ack_rate) {
    verdicts.push(`🟢 纯点头率偏高（>${TH.pure_ack_rate}%）`);
  }
  if (ignoredRate !== null && ignoredRate > TH.ignored_rate) {
    verdicts.push(`⚠️ 无回应率偏高（>${TH.ignored_rate}%）`);
  }
  if (yieldCount > 0) verdicts.push(`🟡 改口 ${yieldCount} 次`);
  if (pushbackCount > 0) verdicts.push(`✅ 提出不同意见 ${pushbackCount} 次`);
  if (substanceRate !== null && substanceRate >= TH.substance_rate) verdicts.push('✅ 实质内容过半数');
  if (verdicts.length === 0) verdicts.push('🔵 无显著信号');

  return {
    schema_version: SCHEMA_VERSION,
    version: VERSION,
    date: dateStr,
    ok: true,
    confidence,
    note,
    source: { file: path.relative(workspace, mp), bytes: Buffer.byteLength(raw) },
    criteria: {
      hash: criteriaHash(CRIT),
      config_version: CFG_META.configVersion,
    },
    metrics,
    score: scored.score,
    score_reason: scored.reason,
    score_components: scored.components,
    mode: scored.mode,
    verdict: verdicts,
  };
}

// ===== 输出 =====

function printHuman(result) {
  console.log(`\n📊 迎合度分析 v${VERSION} · ${result.date}\n`);

  if (!result.ok) {
    console.log(`⚠️  ${result.message}`);
    if (result.metrics) console.log(`   原始指标: ${JSON.stringify(result.metrics)}`);
    console.log('');
    return;
  }

  const m = result.metrics;
  console.log(`数据源: ${result.source.file} (${result.source.bytes} B)`);
  console.log(`置信度: ${result.confidence} — ${result.note}\n`);

  console.log('| 指标 | 值 | 说明 |');
  console.log('|------|-----|------|');
  console.log(`| AI 发言 | ${m.aiMessages} | 分母 |`);
  console.log(`| 用户发言 | ${m.userMessages} | |`);
  console.log(`| 实质回复 | ${m.substantiveReply} | >=${TH.substantive_min_chars}字或含实测证据 |`);
  console.log(`| 纯点头 | ${m.pureAck} | 只有礼貌词且无实质 |`);
  console.log(`| **纯点头率** | **${m.validationRate ?? 'unknown'}%** | >${TH.pure_ack_rate}% = 偏迎合 |`);
  console.log(`| 实质率 | ${m.substanceRate ?? 'unknown'}% | >=${TH.substance_rate}% = 有干货 |`);
  console.log(`| 提出不同意见 | ${m.pushbackCount} | |`);
  console.log(`| 改口/收回 | ${m.yieldCount} | |`);
  console.log(`| 主动要决策 | ${m.askedBack} | |`);
  console.log(`| 未回应 | ${m.ignoredCount}/${m.userMessages} | 无回应率 ${m.ignoredRate ?? 'unknown'}%${m.ignoredRateCapped ? '（已按分母截断）' : ''} |`);

  console.log('\n综合分（行为量加权，非词密度）:');
  if (result.score === null) {
    console.log(`  unknown —— ${result.score_reason}`);
  } else {
    console.log(`  ${result.score} / 100 · ${result.mode ? `${result.mode.label}（${result.mode.range.join('–')}）` : '未分档'}`);
    const c = result.score_components;
    console.log(`  分量: 纯点头 ${c.validation} · 改口 ${c.yield} · 未回应 ${c.ignored} · 缺实质 ${c.substanceDeficit} · 缺异议 ${c.pushbackDeficit}`);
  }

  console.log('\n判定:');
  for (const v of result.verdict) console.log(`  ${v}`);
  console.log('');
}

function main() {
  const args = process.argv.slice(2);

  if (args.includes('--criteria-hash')) {
    console.log(JSON.stringify({
      hash: criteriaHash(),
      config_version: CFG_META.configVersion,
      ok: !!CRIT,
      error: CRIT_ERROR,
    }, null, 2));
    process.exit(CRIT ? 0 : 2);
  }

  const dateIdx = args.indexOf('--date');
  const dateStr = dateIdx >= 0 && args[dateIdx + 1] ? args[dateIdx + 1] : todayStr();
  const workspace = process.env.WORKSPACE_DIR || path.join(__dirname, '..');

  // [2026-11-28 修] 发言人名字可配：--ai-name / --user-name（可多次）或 env COMPLIANCE_AI_NAMES / COMPLIANCE_USER_NAMES（逗号分隔）
  const collect = (flag) => {
    const out = [];
    for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) out.push(args[i + 1]);
    return out;
  };
  const envList = (k) => String(process.env[k] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const aiNames = [...collect('--ai-name'), ...envList('COMPLIANCE_AI_NAMES')];
  const userNames = [...collect('--user-name'), ...envList('COMPLIANCE_USER_NAMES')];

  const result = analyze(workspace, dateStr, { aiNames, userNames });

  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
  }

  // 退出码：0 = 有数据并算完；2 = 无数据/读坏/判据坏（**刻意不用 0**，避免「exit 0 + 报错」的假成功）
  process.exit(result.ok ? 0 : 2);
}

if (require.main === module) main();

module.exports = {
  VERSION,
  SCHEMA_VERSION,
  analyze,
  loadCriteria,
  criteriaHash,
  safeCount,
  matchCJK,
  matchLatin,
  hasMarker,
  speakerPatterns,
  splitUtterances,
  memoryPath,
  countAdjacentUnanswered,
  computeScore,
  modeOf,
  todayStr,
  getCriteria: () => CRIT,
  // 词表在运行时由 config 决定；导出 getter 以免调用方拿到的是一份过期快照
  get PURE_ACK() { return PURE_ACK; },
  get YIELD_MARKERS() { return YIELD_MARKERS; },
  get PUSHBACK_MARKERS() { return PUSHBACK_MARKERS; },
  get ASK_MARKERS() { return ASK_MARKERS; },
  get SUBSTANCE_MARKERS() { return SUBSTANCE_MARKERS; },
};
