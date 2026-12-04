#!/usr/bin/env node
/**
 * ⛔ legacy/analyzer.js —— 不可执行桩（stub）
 *
 * 【2026-12-04 · csb-compliance-degree 评审 CP-06 修复】
 * 本文件曾是 v1 分析器，含**硬编码外发逻辑**：
 *   子进程同步执行 + 固定他人飞书群 target + 绝对路径 cwd
 * 2026-10-24 只做了「移入 legacy/ + 群 ID 脱敏」——但脱敏挡住的是「发给谁」，
 * 挡不住「跑得起来」：`node legacy/analyzer.js` 仍会尝试向他人群发消息。
 *
 * 现在整文件改为**必然抛错的桩**：
 *   - 不引入子进程模块
 *   - 不含任何可执行的外发命令
 *   - 被 require / 被执行都立刻抛错，错误信息指回替代入口
 *
 * 历史实现看 git：
 *   git log --follow legacy/analyzer.js
 *
 * 替代入口（v4 起）：
 *   node analyzer-v3.js            # 行为量 + 综合分（主入口）
 *   node analyzer-v3.js --json     # 机器可读
 *   node analyzer-v2.js            # 旧对照口径（已失真，仅考古）
 */

'use strict';

const MESSAGE = [
  '⛔ legacy/analyzer.js 已停用（v1，含外发链，评审 CP-06）。',
  '',
  '请改用：',
  '  node analyzer-v3.js           # 行为量 + 综合分（主入口）',
  '  node analyzer-v3.js --json    # 机器可读',
  '',
  '历史实现：git log --follow legacy/analyzer.js',
].join('\n');

function refuse() {
  throw new Error(MESSAGE);
}

if (require.main === module) {
  console.error(MESSAGE);
  process.exit(1);
}

module.exports = new Proxy({}, {
  get() { refuse(); },
  apply() { refuse(); },
});
