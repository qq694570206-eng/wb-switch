/**
 * applyProfileToTarget 回归测试（阶段③）。
 *
 * 收敛前「把源应用到目标」被复制了 4 份（CLI / GUI switch / GUI resave / appender），
 * 每份都是「组合合路由 / 普通源补路由 → writeModels → setActive」。
 * z-st 404 就是其中一份漏了合路由导致的。本测试钉死三条：
 *
 *   1. 非 WB 目标下切换组合 → 路由表里必须出现 alias=组合名（否则网关 404）
 *   2. 非 WB 目标下切换普通源 → 路由表里必须有该模型的自路由
 *   3. WB 目标下切换普通源 → 不应因「补路由」而改写路由表（直连上游，无需网关）
 *
 * 用法：node tests/apply-routes.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-apply-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
const CODEX = path.join(TMP, 'codex');

process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
process.env.CODEX_HOME = CODEX;

fs.mkdirSync(CODEX, { recursive: true });
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "x"\n');
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const { setActiveTarget } = await import(path.join(HERE, '..', 'dist', 'paths.js'));
const { saveProfile, loadProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
const { getTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'index.js'));
const { applyProfileToTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'apply.js'));
const { readRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));

function readRoutesFile() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, 'gateway', 'routes.json'), 'utf8'));
  } catch {
    return null;
  }
}

try {
  // ── 1. 非 WB 目标：切换普通源必须补自路由 ──
  {
    setActiveTarget('codex');
    saveProfile(WB, {
      name: 'plain',
      models: [
        { id: 'm-alpha', url: 'https://a.example.com/v1/chat/completions', apiKey: 'k1', wireProtocol: 'chat' },
        { id: 'm-beta', url: 'https://b.example.com/v1/chat/completions', apiKey: 'k2', wireProtocol: 'chat' },
      ],
    });
    const target = getTarget('codex', { workbuddyRoot: WB });
    const res = applyProfileToTarget({ target, root: WB, profile: loadProfile(WB, 'plain'), mode: 'switch' });

    const routes = readRoutesFile();
    const aliases = (routes?.routes ?? []).map((r) => r.alias);
    ok('Codex 切换普通源后补齐 m-alpha 路由', aliases.includes('m-alpha'), JSON.stringify(aliases));
    ok('Codex 切换普通源后补齐 m-beta 路由', aliases.includes('m-beta'), JSON.stringify(aliases));
    ok('applyProfileToTarget 返回写入文件', res.file.endsWith('config.toml'), res.file);
    ok('config.toml 的默认模型是源的第一个', fs.readFileSync(path.join(CODEX, 'config.toml'), 'utf8').includes('"m-alpha"'));
    ok(
      '补的路由后端指向该源自身（并带上 target 供网关精确解析）',
      JSON.stringify(routes.routes.find((r) => r.alias === 'm-alpha')?.backends) ===
        JSON.stringify([{ target: 'codex', profile: 'plain', model: 'm-alpha' }]),
      JSON.stringify(routes.routes.find((r) => r.alias === 'm-alpha')),
    );
  }

  // ── 2. 非 WB 目标：切换组合必须合入组合级路由（z-st 404 的回归） ──
  {
    setActiveTarget('codex');
    saveProfile(WB, {
      name: 'combo-a',
      type: 'combo',
      combo: [
        { alias: 'fast', sources: [{ profile: 'plain', model: 'm-alpha' }, { profile: 'plain', model: 'm-beta' }] },
      ],
      models: [
        {
          id: 'combo-a',
          name: 'combo-a',
          vendor: 'wb-combo',
          url: 'http://127.0.0.1:7533/v1/chat/completions',
          apiKey: 'wb-gateway',
          supportsToolCall: true,
        },
      ],
    });
    const target = getTarget('codex', { workbuddyRoot: WB });
    applyProfileToTarget({ target, root: WB, profile: loadProfile(WB, 'combo-a'), mode: 'switch' });

    const routes = readRoutesFile();
    const comboRoute = (routes?.routes ?? []).find((r) => r.alias === 'combo-a');
    ok('Codex 切换组合后路由表出现 alias=组合名', Boolean(comboRoute), JSON.stringify((routes?.routes ?? []).map((r) => r.alias)));
    ok('组合路由的后端是成员链（扁平化）', (comboRoute?.backends ?? []).length === 2, JSON.stringify(comboRoute));
    ok(
      'config.toml 指向组合名',
      fs.readFileSync(path.join(CODEX, 'config.toml'), 'utf8').includes('"combo-a"'),
      'config.toml 未包含组合名',
    );
  }

  // ── 3. WB 目标：普通源切换不因补路由而改写路由表 ──
  {
    const before = fs.readFileSync(path.join(HOME, 'gateway', 'routes.json'), 'utf8');
    setActiveTarget('workbuddy');
    const target = getTarget('workbuddy', { workbuddyRoot: WB });
    applyProfileToTarget({ target, root: WB, profile: loadProfile(WB, 'plain'), mode: 'switch' });
    const after = fs.readFileSync(path.join(HOME, 'gateway', 'routes.json'), 'utf8');
    ok('WB 切换普通源不改写路由表（直连上游）', before === after, '路由表被改动了');
    const models = JSON.parse(fs.readFileSync(path.join(WB, 'models.json'), 'utf8'));
    ok('WB models.json 写入源的全部模型', models.length === 2, JSON.stringify(models.map((m) => m.id)));
    ok(
      'WB 写入的条目保留原始 url（未被网关地址替换）',
      models[0].url === 'https://a.example.com/v1/chat/completions',
      models[0].url,
    );
  }

  // ── 4. append 语义：multi 去重 / single 设为当前 ──
  {
    // WB：追加已存在的模型应被跳过
    setActiveTarget('workbuddy');
    const wbTarget = getTarget('workbuddy', { workbuddyRoot: WB });
    const res = applyProfileToTarget({
      target: wbTarget,
      root: WB,
      profile: { name: 'plain2', models: [{ id: 'm-alpha', url: 'https://a2.example.com/v1/chat/completions', apiKey: 'k9', wireProtocol: 'chat' }] },
      mode: 'append',
      updateState: false,
    });
    ok('WB 追加已存在 id 被跳过', res.added.length === 0 && res.skipped.length === 1, JSON.stringify({ added: res.added.length, skipped: res.skipped.length }));
    const models = JSON.parse(fs.readFileSync(path.join(WB, 'models.json'), 'utf8'));
    ok('WB 追加后总数不变', models.length === 2, JSON.stringify(models.map((m) => m.id)));

    // Codex：追加 = 设为当前选中（新模型排首位）
    setActiveTarget('codex');
    const cxTarget = getTarget('codex', { workbuddyRoot: WB });
    applyProfileToTarget({
      target: cxTarget,
      root: WB,
      profile: { name: 'p3', models: [{ id: 'm-gamma', url: 'https://g.example.com/v1/chat/completions', apiKey: 'k3', wireProtocol: 'chat' }] },
      mode: 'append',
      updateState: false,
    });
    ok(
      'Codex 追加把新模型设为当前',
      fs.readFileSync(path.join(CODEX, 'config.toml'), 'utf8').includes('"m-gamma"'),
      'config.toml 未指向 m-gamma',
    );
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`apply-routes: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
