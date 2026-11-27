/**
 * 「是否需要网关」判据的**隔离**验证。
 *
 * 为什么必须独立成文件：
 *   主测试 translate-orchestrate.mjs 会先 import rules.js，
 *   而 rules.js 有 `import './install.js'` 副作用 → 转换器表已预热。
 *   于是把 gateway-need.ts 的 install 副作用删掉，主测试**照样通过**，
 *   测不出「单独加载时全判 blocked」这个真实缺陷。
 *
 *   本文件刻意**只** import gateway-need，不碰 rules.js，
 *   复现写入层的真实加载顺序（写入层只关心判据，不读规则文件）。
 *
 * 用法：node tests/gateway-need-isolated.mjs
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) pass++;
  else fails.push(`${label}${detail ? ` — ${detail}` : ''}`);
}

// 关键：第一个加载的模块就是 gateway-need，不给其它模块预热注册表的机会
const { needsGatewayFor } = await import(path.join(HERE, '..', 'dist', 'translate', 'gateway-need.js'));

const rules = [
  { id: 'r1', from: 'responses', to: 'chat', enabled: true, scope: { kind: 'global' } },
  { id: 'r2', from: 'chat', to: 'anthropic', enabled: true, scope: { kind: 'global' } },
];
const need = (t, s) => needsGatewayFor({ targetProtocol: t, sourceProtocols: s, rules });

// 单独加载时也必须认出「该走网关」的转换路径
ok('隔离加载：Codex + chat 源判为 convert', need('responses', ['chat']).kind === 'convert', `实际 ${need('responses', ['chat']).kind}`);
ok('隔离加载：WB + anthropic 源判为 convert', need('chat', ['anthropic']).kind === 'convert', `实际 ${need('chat', ['anthropic']).kind}`);

// 协议匹配仍然直连
ok('隔离加载：Codex + responses 源判为 native', need('responses', ['responses']).kind === 'native');
ok('隔离加载：多协议源直连', need('responses', ['responses', 'chat']).kind === 'native');

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`gateway-need-isolated: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
