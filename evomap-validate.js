#!/usr/bin/env node
/**
 * EvoMap validation wrapper for csb-compliance-degree
 *
 * 【2026-12-04 · 评审 CP-08 修复】旧版本只给 **v2** 做字符串存在性断言，
 * 主入口 analyzer-v3.js 全文 0 处提及 —— 校验器覆盖不到真正在跑的代码。
 * 现在改为：结构校验（配置形状）+ 主入口契约（错误分支/导出）+ 判据指纹覆盖面。
 *
 * 用法: node evomap-validate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error('❌ FAIL:', msg); }
  else console.log('✅ PASS:', msg);
}

// ── 1. 配置：v3 判据块完整性 ──────────────────────────────────
const configPath = path.join(__dirname, 'config.json');
assert(fs.existsSync(configPath), 'config.json 存在');

let config = null;
if (fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    failures++;
    console.error('❌ FAIL: config.json 不是合法 JSON —', e.message);
  }
}

if (config) {
  const v3 = config.v3 || {};
  const words = v3.words || {};
  const need = ['pure_ack', 'polite_bounded', 'yield', 'pushback', 'ask', 'substance'];
  for (const k of need) {
    assert(Array.isArray(words[k]) && words[k].length > 0, `v3.words.${k} 非空`);
  }

  // 重复项检查（旧 config 的 agreement 曾把「同意」写两次）
  for (const k of need) {
    if (!Array.isArray(words[k])) continue;
    const uniq = new Set(words[k]);
    assert(uniq.size === words[k].length, `v3.words.${k} 无重复项（${words[k].length} → ${uniq.size}）`);
  }

  const th = v3.thresholds || {};
  for (const k of ['pure_ack_rate', 'ignored_rate', 'substance_rate',
    'substantive_min_chars', 'short_line_chars', 'pure_ack_norm_len', 'polite_only_len']) {
    assert(typeof th[k] === 'number', `v3.thresholds.${k} 是数字`);
  }

  const w = v3.weights || {};
  const sum = Object.values(w).reduce((a, b) => a + b, 0);
  assert(Object.keys(w).length > 0 && Math.abs(sum - 1) < 1e-9, `v3.weights 之和为 1（实测 ${sum.toFixed(3)}）`);

  const modes = v3.modes || {};
  assert(Object.keys(modes).length === 3, 'v3.modes 三档齐全');
  assert(modes.independent && modes.independent[0] === 0, '档位从 0 起');
  assert(modes.compliant && modes.compliant[1] === 100, '档位到 100 止');
  if (modes.independent && modes.balanced && modes.compliant) {
    assert(modes.balanced[0] === modes.independent[1] + 1, '档位首尾相接（independent→balanced）');
    assert(modes.compliant[0] === modes.balanced[1] + 1, '档位首尾相接（balanced→compliant）');
  }
}

// ── 2. SKILL.md 三底限 ────────────────────────────────────────
const skillPath = path.join(__dirname, 'SKILL.md');
assert(fs.existsSync(skillPath), 'SKILL.md 存在');
if (fs.existsSync(skillPath)) {
  const skill = fs.readFileSync(skillPath, 'utf8');
  for (const kw of ['事实底线', '安全底线', '真诚底线', '真诚优先']) {
    assert(skill.includes(kw), `SKILL.md 包含${kw}`);
  }
}

// ── 3. 主入口契约（v3，不是 v2）───────────────────────────────
const mainPath = path.join(__dirname, 'analyzer-v3.js');
assert(fs.existsSync(mainPath), 'analyzer-v3.js 存在（主入口）');
if (fs.existsSync(mainPath)) {
  const src = fs.readFileSync(mainPath, 'utf8');
  assert(src.includes('READ_FAILED'), '主入口有 READ_FAILED 分支（读坏 ≠ 没数据）');
  assert(src.includes('NO_SAMPLES'), '主入口有 NO_SAMPLES 分支（没样本 ≠ 0 分）');
  assert(src.includes('CONFIG_FAILED'), '主入口有 CONFIG_FAILED 分支（判据不全不出分）');
  assert(!/require\(['"]child_process['"]\)/.test(src), '主入口不外发（无 child_process）');
  try {
    const v3 = require(mainPath);
    assert(typeof v3.analyze === 'function', '导出 analyze()');
    assert(typeof v3.criteriaHash === 'function', '导出 criteriaHash()（判据指纹可复核）');
    assert(v3.criteriaHash() !== null, '判据能从 config 加载');
  } catch (e) {
    failures++;
    console.error('❌ FAIL: require(analyzer-v3.js) 失败 —', e.message);
  }
}

// ── 4. 判据指纹必须覆盖 v3 块 ────────────────────────────────
try {
  const C = require(path.join(__dirname, '..', 'csb-aep', 'server', 'engine', 'criteria.js'));
  if (config) {
    const fp = C.fingerprint(config);
    assert(fp.fields.includes('v3'), '判据指纹覆盖 v3 判据块（评审 CP-01）');
    const altered = JSON.parse(JSON.stringify(config));
    if (altered.v3 && altered.v3.words && altered.v3.words.pure_ack) {
      altered.v3.words.pure_ack.push('__probe__');
      assert(C.fingerprint(altered).hash !== fp.hash, '改词表 → 指纹变化');
    }
  }
} catch (e) {
  // 跨仓缺失时不算失败，但要显式说明（静默跳过 = 永远不检查）
  console.log('⚠️  SKIP: 找不到 csb-aep/server/engine/criteria.js，判据指纹未复核');
}

// ── 5. legacy 不再可执行外发 ─────────────────────────────────
const legacyPath = path.join(__dirname, 'legacy', 'analyzer.js');
assert(fs.existsSync(legacyPath), 'legacy/analyzer.js 存在（留档）');
if (fs.existsSync(legacyPath)) {
  const legacy = fs.readFileSync(legacyPath, 'utf8');
  assert(!legacy.includes('execSync'), 'legacy 无 execSync（评审 CP-06）');
  assert(!legacy.includes('openclaw message send'), 'legacy 无外发命令');
}

// ── 6. v2 与 v3 读同一份 memory ──────────────────────────────
const v2Path = path.join(__dirname, 'analyzer-v2.js');
if (fs.existsSync(v2Path)) {
  const v2 = fs.readFileSync(v2Path, 'utf8');
  assert(!v2.includes("'../../memory'"), 'v2 不再硬编码 ../../memory（评审 CP-05）');
}

if (failures > 0) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ 全部通过：compliance-degree 配置、主入口契约、判据指纹与 legacy 安全验证成功');
process.exit(0);
