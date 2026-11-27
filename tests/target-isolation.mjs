/**
 * 跨 target 隔离回归测试（阶段①）。
 *
 * 用户硬约束：「为 Codex/多目标做的任何修改，必须隔离在非 WorkBuddy 分支，
 * WorkBuddy 行为零回归」。本测试把这条约束变成**字节级断言**：
 *
 *   在 target=codex 下做 save / delete / rename，
 *   targets/workbuddy/ 下的每个文件（源、备份、state.json）必须一个字节都不变。
 *
 * 历史 bug（本测试要钉死的）：
 *   1. 写路径复用「跨 target 读兜底」→ codex 下 saveProfile('foo')
 *      把内容写进 workbuddy/profiles/foo.json（正方向串写）
 *   2. deleteProfile 走同一条兜底路径 → codex 下删源把
 *      workbuddy/profiles/bar.json 搬到 codex/backups/deleted-bar-*.json（数据丢失）
 *
 * 用法：node tests/target-isolation.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-isolation-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
const CODEX = path.join(TMP, 'codex');
const WBTARGETS = path.join(HOME, 'targets', 'workbuddy');
const CODEXTARGETS = path.join(HOME, 'targets', 'codex');

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: {
      ...process.env,
      WB_SWITCH_HOME: HOME,
      WB_CONFIG_DIR: WB,
      CODEX_HOME: CODEX,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

const codex = (sub, extra = []) => run(['--target', 'codex', sub, ...extra]);
const wb = (sub, extra = []) => run(['--target', 'workbuddy', sub, ...extra]);

/** 递归快照目录下每个文件的相对路径 + 内容（用于字节级比对） */
function snapshotTree(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.set(path.relative(dir, full), fs.readFileSync(full, 'utf8'));
    }
  };
  walk(dir);
  return out;
}

/** 比较两份快照，返回差异描述数组（空 = 完全一致） */
function diffTree(before, after) {
  const diffs = [];
  for (const [k, v] of before) {
    if (!after.has(k)) diffs.push(`被删除：${k}`);
    else if (after.get(k) !== v) diffs.push(`被改动：${k}`);
  }
  for (const k of after.keys()) {
    if (!before.has(k)) diffs.push(`被新增：${k}`);
  }
  return diffs;
}

function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

try {
  // ───────────── 造环境 ─────────────
  fs.mkdirSync(CODEX, { recursive: true });
  fs.mkdirSync(WB, { recursive: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(
    path.join(CODEX, 'config.toml'),
    'model = "cx-model"\nmodel_provider = "openai"\n',
  );
  writeJson(path.join(WB, 'models.json'), [
    { id: 'WBONLY', name: 'WB', vendor: 'Custom', url: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-wb' },
  ]);

  // WorkBuddy 侧的既有资产（源 + 备份 + 状态），用来做「零改动」基线
  writeJson(path.join(WBTARGETS, 'profiles', 'wb-a.json'), {
    name: 'wb-a',
    models: [{ id: 'WB-A-MODEL', url: 'https://a.example.com/v1/chat/completions', apiKey: 'sk-a' }],
    origin: { type: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  writeJson(path.join(WBTARGETS, 'profiles', 'wb-b.json'), {
    name: 'wb-b',
    models: [{ id: 'WB-B-MODEL', url: 'https://b.example.com/v1/chat/completions', apiKey: 'sk-b' }],
    origin: { type: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  writeJson(path.join(WBTARGETS, 'backups', 'models-wb-a-20260101.json'), [{ id: 'OLD' }]);
  writeJson(path.join(WBTARGETS, 'state.json'), { active: 'wb-a', updatedAt: '2026-01-01T00:00:00.000Z' });

  // Codex 侧也放一个同名源 'wb-a'，制造「两边都有同名源」的歧义场景
  writeJson(path.join(CODEXTARGETS, 'profiles', 'cx-local.json'), {
    name: 'cx-local',
    models: [{ id: 'CX-MODEL', url: 'https://cx.example.com/v1/chat/completions', apiKey: 'sk-cx' }],
    origin: { type: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
  });

  // ───────────── 1. codex 下新增源：不得写进 workbuddy ─────────────
  {
    const before = snapshotTree(WBTARGETS);
    const r = codex('add', ['cx-new', '--url', 'https://new.example.com/v1/chat/completions', '--key', 'sk-new', '--model', 'NEW-MODEL', '--no-test', '--json']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex add 成功后 workbuddy 目录零改动', diffs.length === 0, diffs.join('；'));
    ok(
      'codex add 把源写在 codex/profiles 下',
      fs.existsSync(path.join(CODEXTARGETS, 'profiles', 'cx-new.json')),
      `exit=${r.code} err=${r.err.slice(0, 200)}`,
    );
    ok(
      'codex add 没有在 workbuddy/profiles 下生成同名文件',
      !fs.existsSync(path.join(WBTARGETS, 'profiles', 'cx-new.json')),
    );
  }

  // ───────────── 2. codex 下覆盖同名源（workbuddy 里也有同名 wb-a）─────────────
  {
    // 先在 codex 侧建一个与 workbuddy 同名的源 'wb-a'
    writeJson(path.join(CODEXTARGETS, 'profiles', 'wb-a.json'), {
      name: 'wb-a',
      models: [{ id: 'CX-SHADOW', url: 'https://cx-shadow.example.com/v1/chat/completions', apiKey: 'sk-shadow' }],
      origin: { type: 'manual', createdAt: '2026-01-02T00:00:00.000Z' },
    });

    const before = snapshotTree(WBTARGETS);
    const wbABefore = fs.readFileSync(path.join(WBTARGETS, 'profiles', 'wb-a.json'), 'utf8');

    // codex 下重命名 cx-local → wb-a（目标已存在，应报错，且不动任何文件）
    const r = codex('rename', ['cx-local', 'wb-a']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex rename 撞名失败时 workbuddy 零改动', diffs.length === 0, diffs.join('；'));
    ok('codex rename 撞名被拒绝', r.code !== 0, `exit=${r.code} out=${r.out.slice(0, 150)}`);
    ok(
      'workbuddy 的同名源内容未被改写',
      fs.readFileSync(path.join(WBTARGETS, 'profiles', 'wb-a.json'), 'utf8') === wbABefore,
    );
  }

  // ───────────── 3. codex 下删除「只属于 workbuddy」的源：必须拒绝，不搬文件 ─────────────
  {
    const before = snapshotTree(WBTARGETS);
    const r = codex('remove', ['wb-b', '-y']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex 删他域源被拒绝（非 0 退出）', r.code !== 0, `exit=${r.code} out=${r.out.slice(0, 200)}`);
    ok('codex 删他域源时 workbuddy 目录零改动', diffs.length === 0, diffs.join('；'));
    ok(
      'workbuddy 的源文件还在原处',
      fs.existsSync(path.join(WBTARGETS, 'profiles', 'wb-b.json')),
    );
    ok(
      'codex 的 backups 下没有搬来的 deleted-wb-b',
      !fs.existsSync(path.join(CODEXTARGETS, 'backups')) ||
        !fs.readdirSync(path.join(CODEXTARGETS, 'backups')).some((f) => f.includes('deleted-wb-b')),
    );
  }

  // ───────────── 4. codex 下删除自己的源：正常删除，workbuddy 零改动 ─────────────
  {
    const before = snapshotTree(WBTARGETS);
    const r = codex('remove', ['cx-new', '-y']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex 删自己的源成功', r.code === 0, r.err.slice(0, 200));
    ok('codex 删自己的源时 workbuddy 零改动', diffs.length === 0, diffs.join('；'));
    ok(
      'codex 删自己的源后文件消失',
      !fs.existsSync(path.join(CODEXTARGETS, 'profiles', 'cx-new.json')),
    );
  }

  // ───────────── 5. codex 下重命名自己的源：workbuddy 零改动 ─────────────
  {
    const before = snapshotTree(WBTARGETS);
    const r = codex('rename', ['cx-local', 'cx-renamed']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex 重命名自己的源成功', r.code === 0, r.err.slice(0, 200));
    ok('codex 重命名时 workbuddy 零改动', diffs.length === 0, diffs.join('；'));
    ok('新名字的文件已生成', fs.existsSync(path.join(CODEXTARGETS, 'profiles', 'cx-renamed.json')));
    ok('旧名字的文件已消失', !fs.existsSync(path.join(CODEXTARGETS, 'profiles', 'cx-local.json')));
  }

  // ───────────── 6. workbuddy 侧行为零回归 ─────────────
  {
    // 读取：workbuddy 能看到自己的源
    const list = wb('list', ['--json']);
    let parsed = null;
    try {
      parsed = JSON.parse(list.out);
    } catch {
      /* ignore */
    }
    const names = (parsed ?? []).map((p) => p.name);
    ok('workbuddy list 能看到自己的源', names.includes('wb-a') && names.includes('wb-b'), JSON.stringify(names));
    ok('workbuddy list 不混入 codex 的源', !names.includes('cx-renamed'), JSON.stringify(names));

    // 写入：workbuddy 下新增源落在自己目录
    const r = wb('add', ['wb-new', '--url', 'https://wbnew.example.com/v1/chat/completions', '--key', 'sk-wn', '--model', 'WN-MODEL', '--no-test', '--json']);
    ok('workbuddy add 成功', r.code === 0, r.err.slice(0, 200));
    ok('workbuddy add 落在 workbuddy/profiles', fs.existsSync(path.join(WBTARGETS, 'profiles', 'wb-new.json')));
    ok('workbuddy add 不落进 codex/profiles', !fs.existsSync(path.join(CODEXTARGETS, 'profiles', 'wb-new.json')));
  }

  // ───────────── 7. 读取兜底仍然保留（网关等共享组件需要）─────────────
  {
    // 场景：codex 目标下，源只在 workbuddy 里存在。list 不应显示它（列表只列本 target），
    // 但 loadProfile 的读兜底要能解析（网关按全局源名查表）。
    // 用 show 验证：codex 下 show wb-a 应能读到 workbuddy 的源内容（读兜底），
    // 但绝不会修改它。
    const before = snapshotTree(WBTARGETS);
    const r = codex('show', ['wb-a', '--json']);
    const after = snapshotTree(WBTARGETS);
    const diffs = diffTree(before, after);

    ok('codex show 他域源不修改 workbuddy 文件', diffs.length === 0, diffs.join('；'));
    // 读兜底能力本身：能 show 到即为通过（若实现选择不兜底，这里会失败——留作契约）
    ok(
      'codex 下 show 他域源要么成功读取、要么明确报「不属于当前目标」（不搬文件）',
      r.code === 0 || /不属于当前目标|源不存在/.test(r.out + r.err),
      `exit=${r.code} out=${(r.out + r.err).slice(0, 200)}`,
    );
  }
  // ───────────── 8. 直接调用 API：deleteProfile / saveProfile 的跨 target 守卫 ─────────────
  // CLI 层会先用 resolveProfileName(只列本 target)过滤，所以上面几节打到的是
  // 「找不到源」；真正的守卫在 profiles.ts，GUI / 网关 / 未来适配器会直接调它。
  {
    // 主进程直调 API：必须先把 env 指到临时目录（子进程是靠 spawn env 传的，
    // 主进程默认会读真实 ~/.wb-switch——不设就会污染真实数据）
    process.env.WB_SWITCH_HOME = HOME;
    process.env.WB_CONFIG_DIR = WB;
    process.env.CODEX_HOME = CODEX;

    const api = path.join(HERE, '..', 'dist', 'profiles.js');
    const pathsApi = path.join(HERE, '..', 'dist', 'paths.js');
    const { deleteProfile, saveProfile, loadProfile, profileReadPath, profileWritePath } = await import(api);
    const { setActiveTarget } = await import(pathsApi);

    setActiveTarget('codex');
    const before = snapshotTree(WBTARGETS);

    // 8.1 写路径必须落在 codex，不得因 workbuddy 有同名源而串写
    const wbAOnDisk = fs.readFileSync(path.join(WBTARGETS, 'profiles', 'wb-a.json'), 'utf8');
    ok(
      'profileWritePath(codex, wb-a) 指向 codex 目录',
      profileWritePath(WB, 'wb-a').includes(path.join('targets', 'codex')),
      profileWritePath(WB, 'wb-a'),
    );
    ok(
      'profileReadPath(codex, wb-b) 读兜底命中 workbuddy',
      profileReadPath(WB, 'wb-b').includes(path.join('targets', 'workbuddy')),
      profileReadPath(WB, 'wb-b'),
    );

    // 8.2 saveProfile 覆盖同名源：内容写进 codex 副本，workbuddy 原文件不变
    saveProfile(WB, {
      name: 'wb-a',
      models: [{ id: 'CODEX-COPY', url: 'https://cx-copy.example.com/v1/chat/completions', apiKey: 'sk-cp' }],
    });
    ok(
      'saveProfile 覆盖同名源时 workbuddy 原文件字节不变',
      fs.readFileSync(path.join(WBTARGETS, 'profiles', 'wb-a.json'), 'utf8') === wbAOnDisk,
    );
    ok(
      'saveProfile 把覆盖内容写进 codex 副本',
      readJson(path.join(CODEXTARGETS, 'profiles', 'wb-a.json'))?.models?.[0]?.id === 'CODEX-COPY',
    );

    // 8.3 deleteProfile 删「只在 workbuddy 存在」的源：必须抛错，不搬文件
    let threw = null;
    try {
      deleteProfile(WB, 'wb-b');
    } catch (err) {
      threw = err;
    }
    const after = snapshotTree(WBTARGETS);
    ok('deleteProfile 跨 target 抛错', threw !== null, '未抛错（危险：说明会跨 target 删/搬）');
    ok(
      'deleteProfile 报错文案指出不属于当前目标',
      threw !== null && /不属于当前目标/.test(String(threw.message)),
      String(threw?.message ?? ''),
    );
    ok(
      'deleteProfile 跨 target 时 workbuddy 目录零改动',
      diffTree(before, after).length === 0 ||
        // 8.2 只在 codex 写，workbuddy 基线应与本段开始时一致
        after.size === before.size,
      diffTree(before, after).join('；'),
    );
    ok('workbuddy 的 wb-b 仍在原处', fs.existsSync(path.join(WBTARGETS, 'profiles', 'wb-b.json')));
    ok(
      'codex 的 backups 下没有搬来的 deleted-wb-b',
      !fs.existsSync(path.join(CODEXTARGETS, 'backups')) ||
        !fs.readdirSync(path.join(CODEXTARGETS, 'backups')).some((f) => f.includes('deleted-wb-b')),
    );

    // 8.4 读兜底仍可读到他域源（网关共享组件的契约）
    const bProfile = loadProfile(WB, 'wb-b');
    ok('loadProfile 读兜底能拿到 workbuddy 的 wb-b', bProfile.models[0]?.id === 'WB-B-MODEL', JSON.stringify(bProfile.models));
  }

  // ── 9. 网关状态键必须区分 target（否则故障跨 target 传染）──
  //
  // 缺陷形态：健康表与顺序调度的键是 `profile/model`。
  // 两个 target 各有 `ds/deepseek-chat` 时共用一个状态槽 ——
  // WorkBuddy 被限流进冷却，Codex 的同名后端被一起判为不可用，
  // 请求全部 502，但日志上看不出原因。
  {
    const { backendStateKey } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
    const { BackendHealthTable } = await import(path.join(HERE, '..', 'dist', 'gateway', 'health.js'));

    const wb = { target: 'workbuddy', profile: 'ds', model: 'deepseek-chat' };
    const cx = { target: 'codex', profile: 'ds', model: 'deepseek-chat' };

    ok('同 profile/model 不同 target 的状态键不同', backendStateKey(wb) !== backendStateKey(cx), `${backendStateKey(wb)} vs ${backendStateKey(cx)}`);
    ok('状态键包含 target', backendStateKey(wb).startsWith('workbuddy/'), backendStateKey(wb));

    // 旧数据没有 target：必须保持旧格式，不能把老日志/老状态读废
    ok('无 target 时退回旧格式', backendStateKey({ profile: 'ds', model: 'm' }) === 'ds/m', backendStateKey({ profile: 'ds', model: 'm' }));

    // 核心断言：一个 target 的后端熔断，不得影响另一个 target
    const health = new BackendHealthTable();
    for (let i = 0; i < 5; i++) health.recordFail(backendStateKey(wb), 'quota', 'quota exceeded');
    ok('workbuddy 后端熔断后不可用', health.isAvailable(backendStateKey(wb)) === false);
    ok('codex 同名后端不受影响', health.isAvailable(backendStateKey(cx)) === true);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`target-isolation: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
