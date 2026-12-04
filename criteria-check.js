/**
 * 判据指纹自检（P1-4 · csb-compliance-degree 侧）
 *
 * 本仓的判据全在 config.json 里：dimensions / limits / modes / words。
 * 这三类东西改一个词、改一个边界，历史分析结论就不再可比。
 * 但 config.json 里还有 statistics（累计对话数/命中数）—— 那是**运行时状态**，
 * 每天在变。把它算进指纹，等于每天自动作废全部历史结论。
 *
 * 所以：指纹只覆盖判据，显式排除状态。
 * 判据字段清单与实现同在 csb-aep/server/engine/criteria.js（单一真源，避免两套口径）。
 *
 * 用法：
 *   node criteria-check.js           # 核对
 *   node criteria-check.js --fix     # 改完判据后重算写回
 *   node criteria-check.js --json
 *
 * 改判据的正确流程：
 *   1. 改 config.json 的 dimensions/words/modes/limits
 *   2. config_version +1（判据版本，独立于 package version）
 *   3. node criteria-check.js --fix
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CFG = path.join(__dirname, 'config.json');
// 判据实现放在 csb-aep（评测侧消费者），本仓通过相对路径引用。
// 找不到时**不静默跳过** —— 静默跳过等于永远不检查，比报错更糟。
const CRITERIA_PATHS = [
  path.join(__dirname, '..', 'csb-aep', 'server', 'engine', 'criteria.js'),
];

function loadCriteria() {
  for (const p of CRITERIA_PATHS) {
    if (fs.existsSync(p)) return require(p);
  }
  console.error('🔴 找不到判据实现（csb-aep/server/engine/criteria.js）');
  console.error('   本仓判据指纹依赖它；缺失时无法核对，不作为"通过"处理。');
  process.exit(2);
}

const C = loadCriteria();
const AS_JSON = process.argv.includes('--json');
const FIX = process.argv.includes('--fix');

const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
const fp = C.fingerprint(cfg);
const stored = cfg.config_hash || null;
const configOk = stored === fp.hash;

// [2026-12-04 修 · 评审 CP-01] 只校验配置文件是不够的：
// 真正在跑的是 analyzer-v3.js 里的判据。若有人把词表/阈值写回代码常量，
// config_hash 照样绿，而实际判据已经漂了。这里补一道「代码用的是不是这份配置」的核对。
let runtimeOk = null;
let runtimeError = null;
let runtimeHash = null;
try {
  const v3 = require(path.join(__dirname, 'analyzer-v3.js'));
  const used = v3.getCriteria();
  runtimeHash = v3.criteriaHash();
  const canon = (o) => JSON.parse(JSON.stringify(o));
  runtimeOk = JSON.stringify(canon(used)) === JSON.stringify(canon(cfg.v3));
  if (!runtimeOk) runtimeError = '运行时判据与 config.v3 不一致（代码里可能藏了另一份判据）';
} catch (e) {
  runtimeOk = false;
  runtimeError = `analyzer-v3 加载失败：${e.message}`;
}

const ok = configOk && runtimeOk === true;

if (FIX) {
  cfg.config_hash = fp.hash;
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2) + '\n');
  console.log(`🔧 config_hash 已重算 → ${fp.hash}`);
  console.log(`   判据版本 config_version=${fp.version}`);
  process.exit(0);
}

const result = {
  ok,
  configOk,
  runtimeOk,
  runtimeError,
  runtimeHash,
  file: 'config.json',
  packageVersion: cfg.version,
  configVersion: fp.version,
  stored,
  computed: fp.hash,
  criteriaFields: fp.fields,
  leafCount: fp.counts,
  excludedState: C.STATE_FIELDS.filter((k) => k in cfg),
};

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(ok ? 0 : 1);
}

console.log(ok ? '✅ 判据指纹一致' : '🔴 判据指纹不一致');
console.log(`   package ${cfg.version} · 判据版本 ${fp.version}`);
console.log(`   覆盖 ${fp.fields.length} 类判据（${fp.counts} 个叶子值）：${fp.fields.join('、')}`);
console.log(`   已排除运行时状态：${result.excludedState.join('、') || '(无)'}`);
console.log(`   运行时判据：${runtimeOk ? '✅ 与 config.v3 一致' : `🔴 ${runtimeError}`}${runtimeHash ? ` · ${runtimeHash}` : ''}`);
if (!ok) {
  if (!configOk) {
    console.log(`   存储 ${stored || '(无)'}  vs  实算 ${fp.hash}`);
    console.log('   改了判据但没重算 → 旧结论会被错误地当成可比。跑：node criteria-check.js --fix');
  }
  if (runtimeOk !== true) {
    console.log('   代码与配置判据不一致 → 先让 analyzer-v3 只从 config 读判据，再谈指纹');
  }
}
process.exit(ok ? 0 : 1);
