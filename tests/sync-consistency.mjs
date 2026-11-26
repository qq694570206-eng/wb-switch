/**
 * 同步判定一致性回归测试（阶段④）。
 *
 * 收口前有 4 个变体：
 *   cli.targetInSync                    —— 按 id 分支
 *   service.getOverview                 —— 先全量算再对 Codex 打补丁（与 CLI 分叉）
 *   service.getProfile                  —— 内联 if (id !== 'workbuddy')
 *   service.restoreBackup               —— 内联 find，自己再写一遍
 *
 * 分叉的实际后果：同一份数据，CLI `list` 说「已同步」，GUI 说「待确认」。
 * 本测试把「CLI 与 GUI 必须给出同一答案」钉成断言。
 *
 * 用法：node tests/sync-consistency.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-sync-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
const CODEX = path.join(TMP, 'codex');

process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
process.env.CODEX_HOME = CODEX;

fs.mkdirSync(CODEX, { recursive: true });
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const { setActiveTarget } = await import(path.join(HERE, '..', 'dist', 'paths.js'));
const { saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
const { getTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'index.js'));
const { isProfileInSync, readCurrentModelsFor } = await import(path.join(HERE, '..', 'dist', 'targets', 'sync.js'));
const service = await import(path.join(HERE, '..', 'dist', 'gui', 'service.js'));

const TWO = [
  { id: 'm-one', url: 'https://a.example.com/v1/chat/completions', apiKey: 'k1' },
  { id: 'm-two', url: 'https://b.example.com/v1/chat/completions', apiKey: 'k2' },
];

try {
  saveProfile(WB, { name: 'src-two', models: TWO });

  // ── 1. single 目标：只写了其中一个模型，也算同步 ──
  {
    setActiveTarget('codex');
    fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "m-two"\nmodel_provider = "openai"\n');
    const tgt = getTarget('codex', { workbuddyRoot: WB });
    const current = readCurrentModelsFor(tgt, WB);
    ok('Codex readCurrentModelsFor 只回 1 条', current?.length === 1, JSON.stringify(current));
    ok('Codex isInSync：选中的 m-two 属于该源 → true', isProfileInSync(tgt, TWO, current) === true);

    // 选中的模型不在源里 → false
    fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "m-other"\nmodel_provider = "openai"\n');
    const cur2 = readCurrentModelsFor(tgt, WB);
    ok('Codex isInSync：选中 m-other 不在源里 → false', isProfileInSync(tgt, TWO, cur2) === false);

    // 空配置 → false
    ok('Codex isInSync：current 为 null → false', isProfileInSync(tgt, TWO, null) === false);
  }

  // ── 2. multi 目标：全量一致才算同步 ──
  {
    setActiveTarget('workbuddy');
    fs.writeFileSync(
      path.join(WB, 'models.json'),
      JSON.stringify([
        { id: 'm-one', url: 'https://a.example.com/v1/chat/completions', apiKey: 'k1' },
        { id: 'm-two', url: 'https://b.example.com/v1/chat/completions', apiKey: 'k2' },
      ]),
    );
    const tgt = getTarget('workbuddy', { workbuddyRoot: WB });
    const current = readCurrentModelsFor(tgt, WB);
    ok('WB isInSync：全量一致 → true', isProfileInSync(tgt, TWO, current) === true);

    // 只写其中一个 → WB 判定不同步（与 Codex 语义不同，这是工具差异）
    fs.writeFileSync(
      path.join(WB, 'models.json'),
      JSON.stringify([{ id: 'm-one', url: 'https://a.example.com/v1/chat/completions', apiKey: 'k1' }]),
    );
    const cur2 = readCurrentModelsFor(tgt, WB);
    ok('WB isInSync：缺一个模型 → false（全量语义）', isProfileInSync(tgt, TWO, cur2) === false);
    ok('WB isInSync：current 为 null → false', isProfileInSync(tgt, TWO, null) === false);
  }

  // ── 3. CLI 与 GUI 必须给出同一答案（分叉回归防线）──
  {
    // 场景 A：Codex，选中模型属于该源
    setActiveTarget('codex');
    fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "m-one"\nmodel_provider = "openai"\n');
    fs.mkdirSync(path.join(HOME, 'targets', 'codex'), { recursive: true });
    fs.writeFileSync(path.join(HOME, 'targets', 'codex', 'state.json'), JSON.stringify({ active: 'src-two', updatedAt: null }));
    // 让 codex 目标的源目录也有这份源
    saveProfile(WB, { name: 'src-two', models: TWO });

    const tgt = getTarget('codex', { workbuddyRoot: WB });
    const current = readCurrentModelsFor(tgt, WB);
    const viaApi = isProfileInSync(tgt, TWO, current);

    const overview = service.getOverview();
    const guiEntry = overview.profiles.find((p) => p.name === 'src-two');
    ok('GUI getOverview 能找到该源', Boolean(guiEntry), JSON.stringify(overview.profiles.map((p) => p.name)));
    ok(
      'GUI getOverview 的 inSync 与适配器判定一致（Codex）',
      guiEntry?.inSync === viaApi,
      `gui=${guiEntry?.inSync} api=${viaApi}`,
    );
    ok('Codex 下该源的 GUI inSync 应为 true', guiEntry?.inSync === true, String(guiEntry?.inSync));

    // getProfile 也必须一致
    const detail = service.getProfile('src-two');
    ok('GUI getProfile 的 inSync 与 getOverview 一致', detail.inSync === guiEntry?.inSync, `detail=${detail.inSync} overview=${guiEntry?.inSync}`);
  }

  // ── 4. WB 场景下 CLI/GUI 也一致 ──
  {
    setActiveTarget('workbuddy');
    fs.writeFileSync(
      path.join(WB, 'models.json'),
      JSON.stringify([
        { id: 'm-one', url: 'https://a.example.com/v1/chat/completions', apiKey: 'k1' },
        { id: 'm-two', url: 'https://b.example.com/v1/chat/completions', apiKey: 'k2' },
      ]),
    );
    fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy'), { recursive: true });
    fs.writeFileSync(path.join(HOME, 'targets', 'workbuddy', 'state.json'), JSON.stringify({ active: 'src-two', updatedAt: null }));

    const tgt = getTarget('workbuddy', { workbuddyRoot: WB });
    const current = readCurrentModelsFor(tgt, WB);
    const viaApi = isProfileInSync(tgt, TWO, current);

    const overview = service.getOverview();
    const guiEntry = overview.profiles.find((p) => p.name === 'src-two');
    ok('WB 下适配器判定为 true', viaApi === true);
    ok('WB 下 GUI getOverview 的 inSync 与适配器一致', guiEntry?.inSync === viaApi, `gui=${guiEntry?.inSync} api=${viaApi}`);
    ok('WB 下 GUI getProfile 与 getOverview 一致', service.getProfile('src-two').inSync === guiEntry?.inSync);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`sync-consistency: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
