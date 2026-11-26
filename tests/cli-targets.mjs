/**
 * CLI 六命令的「目标分流」回归测试（P1）。
 *
 * 用户报告的痛点：切到 Codex 后，CLI 里 current / init / add --from-current /
 * backup / restore / doctor 仍然读写 WorkBuddy 的 models.json（串台）。
 *
 * 本测试用临时目录 + 独立 env 逐个命令验证：
 *   - Codex 目标下读写的都是 config.toml，models.json 一个字节都不动
 *   - WorkBuddy 目标下行为完全不变（零回归）
 *
 * 用法：node tests/cli-targets.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');

let pass = 0;
const fails = [];

function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-cli-target-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
const CODEX = path.join(TMP, 'codex');

function run(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: {
      ...process.env,
      WB_SWITCH_HOME: HOME,
      WB_CONFIG_DIR: WB,
      CODEX_HOME: CODEX,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function runJson(args) {
  const r = run(args);
  let data = null;
  try {
    data = JSON.parse(r.out);
  } catch {
    /* 非 JSON 输出（失败时是文案） */
  }
  return { ...r, data };
}

const codex = (sub, extra = []) => runJson(['--target', 'codex', sub, ...extra]);
const wb = (sub, extra = []) => runJson(['--target', 'workbuddy', sub, ...extra]);

function readJsonFile(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

try {
  // ── 造环境：Codex 有 config.toml，WorkBuddy 有 models.json（内容刻意不同）──
  fs.mkdirSync(CODEX, { recursive: true });
  fs.mkdirSync(WB, { recursive: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(
    path.join(CODEX, 'config.toml'),
    'model = "gpt-5"\nmodel_provider = "openai"\n\n[mcp_servers.keep]\ncommand = "x"\n',
  );
  fs.writeFileSync(
    path.join(WB, 'models.json'),
    JSON.stringify([
      { id: 'WBONLY', name: 'WB', vendor: 'Custom', url: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-wb' },
    ]),
  );
  const wbSnapshot = fs.readFileSync(path.join(WB, 'models.json'), 'utf8');

  // ─────────── 1. current ───────────
  {
    const r = codex('current', ['--json']);
    ok('Codex current 读的是 config.toml', String(r.data?.configFile ?? '').endsWith('config.toml'), r.out.slice(0, 200));
    ok('Codex current 返回 config.toml 里选中的模型', r.data?.models?.[0]?.id === 'gpt-5', JSON.stringify(r.data?.models));
    ok(
      'Codex current 不混入 WorkBuddy 模型',
      !(r.data?.models ?? []).some((m) => m.id === 'WBONLY'),
      JSON.stringify((r.data?.models ?? []).map((m) => m.id)),
    );
    ok('Codex current 的 target 字段为 codex', r.data?.target === 'codex', String(r.data?.target));
  }

  // ─────────── 2. init（从当前配置快照）───────────
  {
    const r = codex('init', ['snap1', '--json']);
    ok('Codex init 成功', r.data?.created === 'snap1', r.err || r.out);
    const p = readJsonFile(path.join(HOME, 'targets', 'codex', 'profiles', 'snap1.json'));
    ok('Codex init 源里是 config.toml 的模型', p?.models?.[0]?.id === 'gpt-5', JSON.stringify(p?.models?.map((m) => m.id)));
    ok(
      'Codex init 不把 WorkBuddy 模型快照进来',
      !(p?.models ?? []).some((m) => m.id === 'WBONLY'),
      JSON.stringify(p?.models?.map((m) => m.id)),
    );
    ok('Codex init 的 origin 指向 config.toml', String(p?.origin?.path ?? '').endsWith('config.toml'), String(p?.origin?.path));
  }

  // ─────────── 3. add --from-current ───────────
  {
    const r = codex('add', ['snap2', '--from-current', '--json']);
    ok('Codex add --from-current 成功', r.data?.created === 'snap2', r.err || r.out);
    const p = readJsonFile(path.join(HOME, 'targets', 'codex', 'profiles', 'snap2.json'));
    ok('Codex add --from-current 取到 config.toml 的模型', p?.models?.[0]?.id === 'gpt-5', JSON.stringify(p?.models?.map((m) => m.id)));
  }

  // ─────────── 4. backup ───────────
  let tomlBackup = '';
  {
    const r = codex('backup', ['--json']);
    tomlBackup = String(r.data?.backup ?? '');
    ok('Codex backup 产出 .toml 备份', tomlBackup.endsWith('.toml'), tomlBackup || r.err);
    ok('Codex backup 备份的是 config.toml 内容', fs.existsSync(tomlBackup) && fs.readFileSync(tomlBackup, 'utf8').includes('gpt-5'));
    ok(
      'Codex backup 落在 codex 目标目录',
      tomlBackup.includes(path.join('targets', 'codex', 'backups')),
      tomlBackup,
    );
  }

  // ─────────── 5. restore（.toml 备份 → 回滚 config.toml）───────────
  {
    fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "changed"\nmodel_provider = "openai"\n');
    const r = codex('restore', ['-y', '--json']);
    ok('Codex restore 成功', r.data?.target === 'codex', r.err || r.out);
    const after = fs.readFileSync(path.join(CODEX, 'config.toml'), 'utf8');
    ok('Codex restore 把 config.toml 回滚到备份内容', after.includes('gpt-5'), after);
    ok('Codex restore 保留 config.toml 的 mcp_servers', after.includes('[mcp_servers.keep]'), after);
    ok('Codex restore 的安全备份也是 .toml', String(r.data?.safety ?? '').endsWith('.toml'), String(r.data?.safety));
    const st = readJsonFile(path.join(HOME, 'targets', 'codex', 'state.json'));
    const active = String(st?.active ?? '');
    ok(
      'Codex restore 按内容回填当前源指针',
      active === 'snap1' || active === 'snap2',
      JSON.stringify(st),
    );
  }

  // ─────────── 6. restore 拒绝跨格式备份 ───────────
  {
    const bad = path.join(HOME, 'targets', 'codex', 'backups', 'wb-style.json');
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(bad, JSON.stringify([{ id: 'X', url: 'https://a/v1/chat/completions', apiKey: 'k' }]));
    const r = codex('restore', ['wb-style.json', '-y']);
    ok('Codex 下还原 .json 备份被拒绝', r.code !== 0, `code=${r.code} out=${r.out}`);
    ok('拒绝原因说明是格式不符', (r.out + r.err).includes('格式'), (r.out + r.err).slice(0, 200));
  }

  // ─────────── 7. doctor ───────────
  {
    const r = codex('doctor', ['--json']);
    const names = (r.data?.checks ?? []).map((c) => c.name);
    ok('Codex doctor 检查 config.toml', names.includes('config.toml'), JSON.stringify(names));
    ok('Codex doctor 不再检查 models.json', !names.includes('models.json'), JSON.stringify(names));
    const cur = (r.data?.checks ?? []).find((c) => c.name === '当前源');
    ok('Codex doctor 的当前源检查按「选中模型」判定', cur?.level === 'ok', JSON.stringify(cur));
  }

  // ─────────── 8. list（inSync 语义）───────────
  {
    const r = codex('list', ['--json']);
    const snap1 = (r.data ?? []).find((p) => p.name === 'snap1');
    ok('Codex list 里选中模型所属源 inSync=true', snap1?.inSync === true, JSON.stringify(snap1));
  }

  // ─────────── 9. WorkBuddy 目标零回归 ───────────
  {
    const cur = wb('current', ['--json']);
    ok('WorkBuddy current 仍读 models.json', String(cur.data?.configFile ?? '').endsWith('models.json'), cur.out.slice(0, 200));
    ok('WorkBuddy current 返回 models.json 的模型', cur.data?.models?.[0]?.id === 'WBONLY', JSON.stringify(cur.data?.models));

    const ini = wb('init', ['wbsnap', '--json']);
    ok('WorkBuddy init 成功', ini.data?.created === 'wbsnap', ini.err || ini.out);
    const p = readJsonFile(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'wbsnap.json'));
    ok('WorkBuddy init 快照自 models.json', p?.models?.[0]?.id === 'WBONLY', JSON.stringify(p?.models?.map((m) => m.id)));

    const bk = wb('backup', ['--json']);
    ok('WorkBuddy backup 仍产出 .json', String(bk.data?.backup ?? '').endsWith('.json'), String(bk.data?.backup));

    const doc = wb('doctor', ['--json']);
    const names = (doc.data?.checks ?? []).map((c) => c.name);
    ok('WorkBuddy doctor 仍检查 models.json', names.includes('models.json'), JSON.stringify(names));
  }

  // ─────────── 10. 全流程没有碰过 WorkBuddy 的 models.json ───────────
  ok(
    'Codex 侧六个命令全程未修改 WorkBuddy models.json',
    fs.readFileSync(path.join(WB, 'models.json'), 'utf8') === wbSnapshot,
    'models.json 内容被改动了',
  );
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`cli-targets: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
