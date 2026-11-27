/**
 * 图片标记上移 Source 的测试。
 *
 * 背景：图片标记原本写在 Profile 里（`ModelEntry.api = 'images'`）。而 Profile
 * 快照是**按目标工具分目录**的（targets/workbuddy、targets/codex…），
 * 也就是说同一个上游要在每个工具下各标一次——标一次忘一次，两处状态必然漂移。
 *
 * 图片能力是**上游本身的属性**，与用哪个工具无关，所以权威副本应在 Source 上。
 *
 * 兼容策略（用户当时的选择）：只搬实名源。没绑源的模型（旧数据）没有源可以
 * 承载这个标记，继续写 Profile，且读取时必须继续认旧标记——否则升级后用户
 * 的图片模型会凭空消失。
 *
 * 覆盖：
 *   1. 绑定实名源 → 标记写到源，Profile 不留 api 字段
 *   2. 没绑源 → 写 Profile（旧行为）
 *   3. 总览合并两个来源（源级 ∪ 旧标记）
 *   4. 取消：源上移除；旧标记不被误清
 *   5. 跨 target 共享：源级标记不属于任何 target
 *   6. normalizeSource 必须保留 imageModels（写盘成功但读回来是空的坑）
 *
 * 用法：node tests/image-source-mark.mjs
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
function eq(label, actual, expected) {
  ok(label, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-imgmark-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });

const base = path.join(HERE, '..', 'dist');
const { upsertSource, readSources, listAllSources, imageModelsOf, setImageModel } = await import(
  path.join(base, 'sources', 'store.js')
);
const { markImageModel, getImageOverview } = await import(path.join(base, 'gui', 'image-gui.js'));

// ── 造源 + 两个目标的同源 profile ──
const src = upsertSource({ baseUrl: 'https://img.example.com/v1', apiKey: 'k', label: '图片源' });

function writeProfile(target, name, models) {
  const d = path.join(HOME, 'targets', target, 'profiles');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ name, models }, null, 2));
}

const shared = { id: 'dall-e-3', url: 'https://img.example.com/v1', apiKey: 'k', sourceId: src.id };
const legacy = { id: 'legacy-m', url: 'https://x.com/v1/chat/completions', apiKey: 'k', api: 'images' };
writeProfile('workbuddy', 'imgp', [shared, legacy]);
writeProfile('codex', 'imgp', [{ ...shared }, { ...legacy, api: undefined }]);

// ── 6. 白名单回归钉子：写进源必须能读回来 ──
{
  setImageModel(src.id, 'unit-m', true);
  const all = listAllSources();
  const back = all.find((s) => s.id === src.id);
  ok('源上的 imageModels 能读回来', Boolean(back), '读不回来就是 normalizeSource 白名单漏了字段');
  ok('内容正确', imageModelsOf(back).includes('unit-m'), JSON.stringify(imageModelsOf(back)));
  setImageModel(src.id, 'unit-m', false);
  eq('取消后不落空数组', JSON.stringify(imageModelsOf(listAllSources().find((s) => s.id === src.id))), '[]');
  const raw = readSources().sources.find((s) => s.id === src.id);
  ok('空数组不写进文件（保持干净）', raw?.imageModels === undefined, JSON.stringify(raw?.imageModels));
}

// ── 1. 绑定实名源 → 写源 ──
{
  markImageModel('imgp', 'dall-e-3', true);
  const raw = readSources().sources.find((s) => s.id === src.id);
  eq('标记写到源上', JSON.stringify(raw?.imageModels), JSON.stringify(['dall-e-3']));

  const p = JSON.parse(fs.readFileSync(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'imgp.json'), 'utf8'));
  eq('Profile 里不再写 api 字段', p.models.find((m) => m.id === 'dall-e-3').api, undefined);
}

// ── 2. 没绑源 → 写 Profile ──
{
  markImageModel('imgp', 'legacy-m', false); // 先清掉旧的
  let p = JSON.parse(fs.readFileSync(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'imgp.json'), 'utf8'));
  eq('取消旧标记生效', p.models.find((m) => m.id === 'legacy-m').api, undefined);

  markImageModel('imgp', 'legacy-m', true);
  p = JSON.parse(fs.readFileSync(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'imgp.json'), 'utf8'));
  eq('没绑源的仍写 Profile', p.models.find((m) => m.id === 'legacy-m').api, 'images');
}

// ── 3. 总览合并两个来源 ──
{
  const ov = await getImageOverview();
  const pairs = ov.models.map((m) => `${m.profile}/${m.model}`).sort();
  ok('源级标记出现在总览', pairs.includes('imgp/dall-e-3'), JSON.stringify(pairs));
  ok('旧标记也出现在总览', pairs.includes('imgp/legacy-m'), JSON.stringify(pairs));
}

// ── 5. 跨 target 共享（源级标记不属于某个目标）──
{
  // codex 那份 profile 里同名模型没有 api 字段，但源上标了就应视为已标记
  const ov = await getImageOverview();
  // 总览只扫当前目标；改用 store 层验证源级可见性
  const raw = readSources().sources.find((s) => s.id === src.id);
  ok('源级标记与目标无关', (raw?.imageModels ?? []).includes('dall-e-3'));
  ok('总览不是空跑（有内容）', ov.models.length >= 2, JSON.stringify(ov.models));
}

// ── 4. 取消：源上移除，旧标记不被误清 ──
{
  markImageModel('imgp', 'dall-e-3', false);
  const raw = readSources().sources.find((s) => s.id === src.id);
  eq('源上已移除', JSON.stringify(raw?.imageModels ?? []), '[]');

  const p = JSON.parse(fs.readFileSync(path.join(HOME, 'targets', 'workbuddy', 'profiles', 'imgp.json'), 'utf8'));
  eq('旧标记不受影响', p.models.find((m) => m.id === 'legacy-m').api, 'images');

  const ov = await getImageOverview();
  const pairs = ov.models.map((m) => `${m.profile}/${m.model}`);
  ok('取消后总览不再有它', !pairs.includes('imgp/dall-e-3'), JSON.stringify(pairs));
  ok('旧标记仍在总览', pairs.includes('imgp/legacy-m'));
}

// ── 幂等：重复标记不产生重复项 ──
{
  markImageModel('imgp', 'dall-e-3', true);
  markImageModel('imgp', 'dall-e-3', true);
  const raw = readSources().sources.find((s) => s.id === src.id);
  eq('重复标记不重复', (raw?.imageModels ?? []).length, 1);
  markImageModel('imgp', 'dall-e-3', false);
}

fs.rmSync(TMP, { recursive: true, force: true });

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  console.error(`\n${fails.length} 项失败，${pass} 项通过`);
  process.exit(1);
}
console.log(`✓ image-source-mark：${pass} 项通过`);
