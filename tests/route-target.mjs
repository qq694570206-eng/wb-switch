/**
 * 路由 target 精确解析回归测试（阶段⑤）。
 *
 * 收口前 RouteBackend 只有 {profile, model}。路由表跨 target 共享，而源快照
 * 按 target 分目录存放，于是网关解析「源 ds」时只能靠 findProfileInOtherTargets
 * 的 readdir 顺序——两个 target 都有同名源时，命中谁算谁，结果不确定。
 *
 * 本测试钉死：
 *   1. backend 带 target 时精确取该 target 的源（不受 readdir 顺序影响）
 *   2. 两个 target 同名源内容不同 → 各自解析到自己那份
 *   3. lint 对「未指定 target 且多处存在」的 backend 报歧义
 *   4. 旧路由表（无 target 字段）仍能正常工作（向后兼容）
 *
 * 用法：node tests/route-target.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-route-target-'));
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
fs.writeFileSync(path.join(CODEX, 'config.toml'), 'model = "x"\n');

const { setActiveTarget } = await import(path.join(HERE, '..', 'dist', 'paths.js'));
const { saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
const { resolveBackends, lintRoutes, writeRoutes, readRoutes } = await import(
  path.join(HERE, '..', 'dist', 'gateway', 'routes.js')
);

function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
}

try {
  // ── 造环境：两个 target 各有一个同名源 "ds"，但内容（url）不同 ──
  writeJson(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'ds.json'), {
    name: 'ds',
    models: [{ id: 'glm', url: 'https://WB-SIDE.example.com/v1/chat/completions', apiKey: 'k-wb' }],
  });
  writeJson(path.join(HOME, 'targets', 'codex', 'profiles', 'ds.json'), {
    name: 'ds',
    models: [{ id: 'glm', url: 'https://CODEX-SIDE.example.com/v1/chat/completions', apiKey: 'k-cx' }],
  });

  // ── 1. backend 带 target：精确取对应那份 ──
  {
    const [wbSide] = resolveBackends(WB, [{ target: 'workbuddy', profile: 'ds', model: 'glm' }]);
    ok('backend.target=workbuddy 取到 WB 那份', wbSide?.url.includes('WB-SIDE'), JSON.stringify(wbSide));

    const [cxSide] = resolveBackends(WB, [{ target: 'codex', profile: 'ds', model: 'glm' }]);
    ok('backend.target=codex 取到 Codex 那份', cxSide?.url.includes('CODEX-SIDE'), JSON.stringify(cxSide));
  }

  // ── 2. 反复解析结果稳定（不受 readdir 顺序影响）──
  {
    const seen = new Set();
    for (let i = 0; i < 20; i++) {
      const [r] = resolveBackends(WB, [{ target: 'codex', profile: 'ds', model: 'glm' }]);
      seen.add(r?.url);
    }
    ok('带 target 的解析 20 次结果完全一致', seen.size === 1, JSON.stringify([...seen]));
  }

  // ── 3. 旧路由表（无 target）仍可解析（向后兼容）──
  {
    const [legacy] = resolveBackends(WB, [{ profile: 'ds', model: 'glm' }]);
    ok(
      '无 target 的旧 backend 仍能解析出 url（读兜底）',
      Boolean(legacy?.url) && !legacy?.error,
      JSON.stringify(legacy),
    );
  }

  // ── 4. lint：未指定 target 且多处存在 → 报歧义 ──
  {
    writeRoutes(WB, {
      port: 7533,
      routes: [
        { alias: 'ambig', backends: [{ profile: 'ds', model: 'glm' }] },
        { alias: 'exact', backends: [{ target: 'codex', profile: 'ds', model: 'glm' }] },
      ],
    });
    const problems = lintRoutes(WB);
    const ambig = problems.find((p) => p.alias === 'ambig');
    const exact = problems.find((p) => p.alias === 'exact');
    ok('lint 对歧义引用报问题', Boolean(ambig), JSON.stringify(problems));
    ok(
      'lint 的歧义提示说明了多个 target 都存在',
      (ambig?.problems ?? []).some((x) => x.includes('多个目标') && x.includes('workbuddy') && x.includes('codex')),
      JSON.stringify(ambig?.problems),
    );
    ok('lint 对显式指定 target 的引用不报歧义', !exact, JSON.stringify(exact));
  }

  // ── 5. lint：target 指定的源不存在 → 精确报错，不误用它域同名源 ──
  {
    writeRoutes(WB, {
      port: 7533,
      routes: [{ alias: 'ghost', backends: [{ target: 'workbuddy', profile: 'not-exist', model: 'm' }] }],
    });
    const problems = lintRoutes(WB);
    const ghost = problems.find((p) => p.alias === 'ghost');
    ok('lint 报「源不存在」', (ghost?.problems ?? []).some((x) => x.includes('不存在')), JSON.stringify(ghost));
    // 可用清单应来自 workbuddy（只有 ds），而不是当前 active target 的清单
    ok(
      '报错清单取自指定的 target',
      (ghost?.problems ?? []).some((x) => x.includes('可用') && x.includes('ds')),
      JSON.stringify(ghost?.problems),
    );
  }

  // ── 6. ensureRoutesForModels 写入时自动带上当前 target ──
  {
    const { ensureRoutesForModels } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
    writeRoutes(WB, { port: 7533, routes: [] });
    setActiveTarget('codex');
    saveProfile(WB, {
      name: 'auto',
      models: [{ id: 'auto-m', url: 'https://auto.example.com/v1/chat/completions', apiKey: 'k' }],
    });
    const map = new Map([['auto-m', [{ profile: 'auto', model: 'auto-m' }]]]);
    ensureRoutesForModels(WB, map);

    const file = readRoutes(WB);
    const entry = file.routes.find((r) => r.alias === 'auto-m');
    ok('ensureRoutesForModels 补的路由带上当前 target', entry?.backends?.[0]?.target === 'codex', JSON.stringify(entry));
  }

  // ── 7. 跨 target 同名模型不得串台（隔离性回归）──
  //
  // 曾经的缺陷：WorkBuddy 与 Codex 各有一个同名模型时，
  // ensureRoutesForModels 见到同名就 continue，导致切到 Codex 后
  // 路由仍指向 WorkBuddy 的源 —— 请求会用错 Key（静默串台）。
  {
    const { ensureRoutesForModels } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
    const { resolveBackends } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));

    writeRoutes(WB, { port: 7533, routes: [] });

    // WorkBuddy 侧同名源与模型
    setActiveTarget('workbuddy');
    saveProfile(WB, {
      name: 'dup',
      models: [{ id: 'dup-m', url: 'https://wb.example.com/v1/chat/completions', apiKey: 'WB_KEY' }],
    });
    ensureRoutesForModels(WB, new Map([['dup-m', [{ profile: 'dup', model: 'dup-m' }]]]));

    // Codex 侧也有同名源与模型
    setActiveTarget('codex');
    saveProfile(WB, {
      name: 'dup',
      models: [{ id: 'dup-m', url: 'https://codex.example.com/v1/chat/completions', apiKey: 'CODEX_KEY' }],
    });
    ensureRoutesForModels(WB, new Map([['dup-m', [{ profile: 'dup', model: 'dup-m' }]]]));

    const r = readRoutes(WB).routes.find((x) => x.alias === 'dup-m');
    ok('同名模型的路由切换后归属当前 target', r?.backends?.[0]?.target === 'codex', JSON.stringify(r));

    const resolved = resolveBackends(WB, r.backends);
    ok('同名模型不会用错 target 的凭据', resolved[0]?.apiKey === 'CODEX_KEY', JSON.stringify(resolved));
    ok('解析出的地址来自当前 target 的源', String(resolved[0]?.url).includes('codex.example.com'), resolved[0]?.url);
  }

  // ── 8. 用户手工配置的多后端链不得被覆盖 ──
  {
    const { ensureRoutesForModels } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
    setActiveTarget('workbuddy');
    saveProfile(WB, {
      name: 'chain',
      models: [
        { id: 'chain-m', url: 'https://c.example.com/v1/chat/completions', apiKey: 'k1' },
        { id: 'chain-m2', url: 'https://c2.example.com/v1/chat/completions', apiKey: 'k2' },
      ],
    });

    // 手工链：同一 target 下两个后端，按序失败转移
    writeRoutes(WB, {
      port: 7533,
      routes: [
        {
          alias: 'chain-m',
          backends: [
            { target: 'workbuddy', profile: 'chain', model: 'chain-m' },
            { target: 'workbuddy', profile: 'chain', model: 'chain-m2' },
          ],
        },
      ],
    });
    ensureRoutesForModels(WB, new Map([['chain-m', [{ profile: 'chain', model: 'chain-m' }]]]));

    const r = readRoutes(WB).routes.find((x) => x.alias === 'chain-m');
    ok('手工多后端链不被覆盖（后端数仍为 2）', r?.backends?.length === 2, JSON.stringify(r));
    ok('手工链里的备用后端仍在', r?.backends?.some((b) => b.model === 'chain-m2'), JSON.stringify(r));
  }

  // ── 9. 混合归属的链不擅自改动 ──
  {
    const { ensureRoutesForModels } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
    setActiveTarget('workbuddy');
    writeRoutes(WB, {
      port: 7533,
      routes: [
        {
          alias: 'mixed-m',
          backends: [
            { target: 'workbuddy', profile: 'chain', model: 'chain-m' },
            { target: 'codex', profile: 'dup', model: 'dup-m' },
          ],
        },
      ],
    });
    ensureRoutesForModels(WB, new Map([['mixed-m', [{ profile: 'chain', model: 'chain-m' }]]]));

    const r = readRoutes(WB).routes.find((x) => x.alias === 'mixed-m');
    ok('混合归属链保持 2 个后端（含其它 target）', r?.backends?.length === 2, JSON.stringify(r));
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`route-target: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
