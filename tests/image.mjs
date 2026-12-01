/**
 * 图片模型对接端到端测试：
 *   1. 端点推导：chat url → images/generations|edits
 *   2. image route add --image：kind=image 落盘；默认探测（mock 端点）
 *   3. image mark：源模型标记 api=images / unmark 移除
 *   4. 网关透传：POST /v1/images/generations|edits → 后端收到的 model 正确
 *   5. chat 适配：WorkBuddy 发 chat（只有 prompt）→ 后端收到 generations 请求；
 *      响应包装回 chat 格式（content 含 markdown 图链）
 *   6. chat 适配（图生图）：带 image_url 的 chat → 后端收到 edits 请求
 *   7. MCP：initialize / tools/list / list_models / generate_image 全流程
 *   8. 错误处理：图片端点 4xx/5xx 分类透传
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-img-test-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0, failed = 0;

/** 架构升级：工具数据在 <home>/targets/workbuddy/，路由在 <home>/gateway/ */
function dataPath(...seg) {
  return path.join(ROOT, 'targets', 'workbuddy', ...seg);
}
function gatewayPath(...seg) {
  return path.join(ROOT, 'gateway', ...seg);
}

function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

/**
 * 向系统申请一个当前空闲的 TCP 端口。
 *
 * 不能用 `固定端口 + pid 取模`：取模范围小，跨运行会撞车；
 * 撞上残留网关（配置目录已删、路由为空）时 ping 会误命中，
 * 导致「未知模型。可用：（空）」这种极难定位的间歇失败。
 * 让内核分配（listen 0）再立刻释放，拿到的是真实空闲端口。
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
function run(args, expectFail = false) {
  try {
    return execFileSync('node', [CLI, ...args], { encoding: 'utf8', env: { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT } });
  } catch (err) {
    if (expectFail) return (err.stderr ?? '') + (err.stdout ?? '');
    throw err;
  }
}

// ── mock 图片上游 ──
let lastImagesReq = null; // 记录最近一次图片请求 { model, prompt, hasImages, endpoint }
const upImg = http.createServer((req, res) => {
  // save=true 时 MCP 会把返回的 URL 下载落盘，这里就地充当 CDN（1x1 png）
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ));
    return;
  }
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    const isEdit = req.url.includes('/images/edits');
    const parsed = JSON.parse(body);
    lastImagesReq = {
      endpoint: isEdit ? 'edits' : 'generations',
      model: parsed.model,
      prompt: parsed.prompt,
      images: Array.isArray(parsed.images) ? parsed.images.length : 0,
    };
    if (req.url.includes('/chat/completions')) {
      // 有人把图片请求打到 chat：直接 404（验证端点推导没漏）
      res.writeHead(404); res.end('{}'); return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      created: 1788849614,
      // 路径里保留 cdn.mock 片段：既有断言按它识别 URL，同时又能被本机下载
      data: [{ url: `http://127.0.0.1:${upImg.address().port}/cdn.mock/img-${Date.now()}.png` }],
      output_format: 'png',
      size: '1024x1024',
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    }));
  });
});
await new Promise(r => upImg.listen(0, '127.0.0.1', r));
const portImg = upImg.address().port;

// ── 准备源（chat url 形态——验证推导） ──
fs.mkdirSync(dataPath(), { recursive: true });
fs.mkdirSync(gatewayPath(), { recursive: true });
const entry = {
  id: 'sensenova-u1.5-lite', name: 'sensenova-u1.5-lite', vendor: 'SenseNova',
  url: `http://127.0.0.1:${portImg}/v1/chat/completions`, apiKey: 'sk-mock',
  supportsToolCall: true, supportsImages: true, supportsReasoning: false, useCustomProtocol: false,
};
fs.writeFileSync(path.join(ROOT, 'models.json'), JSON.stringify([entry]));
run(['init', '183']);

// ── 1. 端点推导（模块直调） ──
{
  const { deriveImagesUrl } = await import(path.resolve('dist/gateway/routes.js'));
  const g = deriveImagesUrl(`http://127.0.0.1:${portImg}/v1/chat/completions`, 'generations');
  check('推导 generations', g === `http://127.0.0.1:${portImg}/v1/images/generations`, g);
  const e = deriveImagesUrl(`http://127.0.0.1:${portImg}/v1/chat/completions`, 'edits');
  check('推导 edits', e === `http://127.0.0.1:${portImg}/v1/images/edits`, e);
  const bare = deriveImagesUrl(`http://127.0.0.1:${portImg}/v1`, 'generations');
  check('裸 /v1 也能推导', bare === `http://127.0.0.1:${portImg}/v1/images/generations`, bare);
}

// ── 2. image route add（--no-test 免外网；kind 落盘） ──
{
  const out = run(['image', 'route', 'add', 'u1.5-lite', '--profile', '183', '--model', 'sensenova-u1.5-lite', '--no-test']);
  check('image route add 成功', out.includes('已添加图片路由'));
  const routes = JSON.parse(fs.readFileSync(gatewayPath('routes.json'), 'utf8'));
  const r = routes.routes.find(x => x.alias === 'u1.5-lite');
  check('kind=image 落盘', r?.kind === 'image');
  // list
  const listOut = run(['image', 'list']);
  check('image list 展示', listOut.includes('u1.5-lite') && listOut.includes('183'));
}

// ── 3. image mark / unmark ──
{
  const out = run(['image', 'mark', '183', 'sensenova-u1.5-lite']);
  check('mark 标记成功', out.includes('已标记'));
  const profile = JSON.parse(fs.readFileSync(dataPath('profiles', '183.json'), 'utf8'));
  check('api=images 写入', profile.models[0].api === 'images');
  const modelsOut = run(['image', 'models']);
  check('image models 列出', modelsOut.includes('sensenova-u1.5-lite'));
  const out2 = run(['image', 'unmark', '183', 'sensenova-u1.5-lite']);
  check('unmark 移除', out2.includes('已取消标记'));
  const profile2 = JSON.parse(fs.readFileSync(dataPath('profiles', '183.json'), 'utf8'));
  check('api 字段已删', !('api' in profile2.models[0]));
  // 重新标记（供 MCP 测试）
  run(['image', 'mark', '183', 'sensenova-u1.5-lite']);
}

// ── 4/5/6/8. 网关侧行为 ──
{
  /**
   * 用动态空闲端口，不要硬编码。
   *
   * 这里原本写死 17536，而 gateway2.mjs 也用 17536 ——
   * 全量顺序跑时，image 的网关还没释放端口，gateway2 就会连到
   * image 的网关（配置目录完全不同），导致 gateway2 里
   * 「失败转移到 B」「model 回显」等 3 项断言莫名失败。
   * 单独跑 gateway2 却 8/8 全过，正是端口冲突的典型特征。
   */
  const gwPort = await freePort();
  /**
   * 必须把路由表里的 port 也改成测试端口。
   *
   * MCP 的 ensureGateway() 是读 routes.port 来决定连哪个网关的，
   * 而这里用 --port 覆盖了监听端口。两者不一致时 MCP 会连到默认的
   * 7533（可能是用户真实在跑的网关），于是报「未知模型」——
   * 这个失败是间歇性的（取决于 7533 上有没有别的网关），
   * 表现为同样的代码有时 31 项通过、有时 29 项。
   */
  const routesPath = gatewayPath('routes.json');
  {
    const rf = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
    rf.port = gwPort;
    fs.writeFileSync(routesPath, JSON.stringify(rf, null, 2) + '\n');
  }
  const gw = spawn('node', [CLI, 'gateway', 'run', '--port', String(gwPort)], {
    env: { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let ready = false;
  gw.stdout.on('data', d => { if (String(d).includes('listening')) ready = true; });
  for (let i = 0; i < 50 && !ready; i++) await new Promise(r => setTimeout(r, 100));
  check('网关启动', ready);

  /**
   * 就绪**之后**才写 pid 文件，告诉 MCP「网关已在跑，直接复用」。
   *
   * 为什么必须这么做：`gateway run` 是**前台**模式，不写 pid 文件。
   * MCP 的 ensureGateway() 读不到 pid → 认为网关没起 → 调 startDaemon()，
   * 而 startDaemon 的既定行为是「端口被占就先 SIGTERM 掉占用者再拉起」。
   * 于是它把本测试刚启动的网关杀了、自己起一个新的，然后在新网关
   * 还没加载完路由时就发请求 → 间歇性「未知模型 u1.5-lite」
   * （约 1/10 概率，取决于机器负载）。
   *
   * 顺序很关键：必须在 ready **之后**写。
   * 提前写的话，ensureGateway 会先 ping 到「进程活着但还没 listen」的状态，
   * pingGateway 失败后照样落进 startDaemon，问题依旧。
   */
  fs.writeFileSync(gatewayPath('gateway.pid'), String(gw.pid));

  const gwUrl = `http://127.0.0.1:${gwPort}`;

  // 4. generations 直调透传
  lastImagesReq = null;
  let res = await fetch(`${gwUrl}/v1/images/generations`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'u1.5-lite', prompt: '一只海豹', size: '1024x1024' }),
  });
  let j = await res.json();
  check('generations 透传 200', res.status === 200 && Array.isArray(j.data));
  check('后端收到 generations + model 改写', lastImagesReq?.endpoint === 'generations' && lastImagesReq?.model === 'sensenova-u1.5-lite', JSON.stringify(lastImagesReq));
  check('prompt 透传', lastImagesReq?.prompt === '一只海豹');

  // edits 直调
  lastImagesReq = null;
  res = await fetch(`${gwUrl}/v1/images/edits`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'u1.5-lite', prompt: '改成冰川背景', images: [{ image_url: 'https://example.com/a.png' }] }),
  });
  j = await res.json();
  check('edits 透传 200', res.status === 200);
  check('后端收到 edits + images', lastImagesReq?.endpoint === 'edits' && lastImagesReq?.images === 1);

  // 5. chat 适配（纯文本 → generations；响应包装 chat）
  lastImagesReq = null;
  res = await fetch(`${gwUrl}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'u1.5-lite', messages: [{ role: 'user', content: '画一只白色海豹宝宝' }] }),
  });
  j = await res.json();
  check('chat 适配 → generations 200', res.status === 200 && j?.choices?.[0]?.message?.role === 'assistant');
  check('后端收到 generations（chat 转换）', lastImagesReq?.endpoint === 'generations');
  check('prompt 从 messages 提取', lastImagesReq?.prompt === '画一只白色海豹宝宝');
  check('响应包装为 chat + markdown 图链', (j.choices[0].message.content ?? '').includes('![') && j.model === 'u1.5-lite');
  check('usage 映射', j.usage?.total_tokens === 30);

  // 6. chat 适配（带图 → edits）
  lastImagesReq = null;
  res = await fetch(`${gwUrl}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'u1.5-lite',
      messages: [{ role: 'user', content: [
        { type: 'text', text: '把背景换成冰川' },
        { type: 'image_url', image_url: { url: 'https://example.com/seal.png' } },
      ] }],
    }),
  });
  j = await res.json();
  check('chat 带图 → edits', lastImagesReq?.endpoint === 'edits' && lastImagesReq?.images === 1);
  check('chat 带图响应 200', res.status === 200);

  // 8. 空 prompt 适配失败 → 400
  res = await fetch(`${gwUrl}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'u1.5-lite', messages: [] }),
  });
  check('空消息 → 400', res.status === 400);

  // 8b. 未知图片模型 → 404
  res = await fetch(`${gwUrl}/v1/images/generations`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'nope', prompt: 'x' }),
  });
  check('未知模型 → 404', res.status === 404);

  gw.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 300));
}

// ── 7. MCP stdio ──
{
  /**
   * MCP 的 ensureGateway 按 routes.json 的 port 决定连哪个网关。
   *
   * 这里的坑（踩过，很隐蔽）：
   *   `pid % 400` 取模的范围太小，不同运行会**撞同一端口**。
   *   一旦撞上一个残留的旧网关（配置目录早已删除、路由表为空），
   *   pingGateway 会命中它 → MCP 认为"网关已在跑"直接复用 →
   *   请求打到那个空网关 → 报「未知模型。可用：（空）」。
   *   表现为 1/4 概率失败，且报错信息里可用列表是空的，极难定位。
   *
   * 正解：向系统要一个**真正空闲**的端口，并记录 pid 供收尾清理。
   */
  const mcpPort = await freePort();
  const routesPath = gatewayPath('routes.json');
  const routesCfg = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
  routesCfg.port = mcpPort;
  fs.writeFileSync(routesPath, JSON.stringify(routesCfg, null, 2));

  const mcp = spawn('node', [CLI, 'mcp'], {
    env: { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const send = obj => mcp.stdin.write(JSON.stringify(obj) + '\n');
  const waitResp = (timeoutMs = 15000) => new Promise((resolve, reject) => {
    let buf = '';
    const onData = d => {
      buf += d;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        mcp.stdout.removeListener('data', onData);
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    };
    mcp.stdout.on('data', onData);
    setTimeout(() => reject(new Error('mcp resp timeout')), timeoutMs);
  });

  // initialize
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const init = await waitResp();
  check('MCP initialize', init.result?.serverInfo?.name === 'wb-switch-mcp');

  /**
   * content block 的 type 必须是规范取值。
   *
   * 曾经这里是 'json' —— 规范里不存在这个类型。宽松客户端能容忍，
   * 严格客户端会整体判失败，并报「schema 不一致」，指向不到真正原因
   * （服务端日志一切正常、HTTP 200、内容也对）。
   * 用独立的断言盯住，避免以后又"为了好看"换成别的非规范类型。
   */
  const LEGAL_CONTENT_TYPES = new Set(['text', 'image', 'audio', 'resource']);
  const contentTypes = resp =>
    (resp.result?.content ?? []).map(b => b.type);
  const assertLegalContent = (label, resp) => {
    const types = contentTypes(resp);
    check(`${label} 的 content.type 合法`, types.length > 0 && types.every(t => LEGAL_CONTENT_TYPES.has(t)),
      JSON.stringify(types));
  };

  // tools/list
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = await waitResp();
  const names = tools.result?.tools?.map(t => t.name) ?? [];
  check('MCP tools/list 三个工具', names.includes('generate_image') && names.includes('edit_image') && names.includes('list_models'));

  // list_models
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_models', arguments: {} } });
  const lm = await waitResp();
  assertLegalContent('list_models', lm);
  const lmData = JSON.parse(lm.result?.content?.[0]?.text ?? '{}');
  check('MCP list_models 返回路由', lmData.routes?.some(r => r.model === 'u1.5-lite' && r.kind === 'image'));

  // generate_image（真实打 mock 上游；网关会被自动拉起）
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'generate_image', arguments: { model: 'u1.5-lite', prompt: '白色海豹' } } });
  const gen = await waitResp(30000);
  assertLegalContent('generate_image', gen);
  const genData = JSON.parse(gen.result?.content?.[0]?.text ?? '{}');
  check('MCP generate_image 返回 URL', genData.images?.[0]?.url?.includes('cdn.mock'), JSON.stringify(genData).slice(0, 200));

  // edit_image（data URL 输入）
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'edit_image', arguments: { model: 'u1.5-lite', prompt: '换背景', images: ['https://example.com/x.png'] } } });
  const ed = await waitResp(30000);
  assertLegalContent('edit_image', ed);
  const edData = JSON.parse(ed.result?.content?.[0]?.text ?? '{}');
  check('MCP edit_image 返回', edData.images?.length >= 1, JSON.stringify(edData).slice(0, 200));

  // 失败路径同样是 content block，type 也得合法（这里走 isError，容易被忽略）
  send({ jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'generate_image', arguments: { model: '不存在的模型', prompt: 'x' } } });
  const genFail = await waitResp(30000);
  assertLegalContent('失败响应', genFail);
  check('失败响应带 isError', genFail.result?.isError === true);

  // generate_image + save=true：落盘必须是**全局** <home>/images，
  // 不能是 targets/<活动目标>/images（旧实现用 dataDir()，而 MCP 的 activeTargetId 恒为 workbuddy）
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'generate_image', arguments: { model: 'u1.5-lite', prompt: '白色海豹', save: true } } });
  const genSave = await waitResp(30000);
  const genSaveData = JSON.parse(genSave.result?.content?.[0]?.text ?? '{}');
  const savedPath = genSaveData.images?.[0]?.path ?? '';
  check('save=true 落盘到全局 images 目录',
    savedPath !== '' && path.dirname(savedPath) === path.join(ROOT, 'images') && fs.existsSync(savedPath),
    savedPath);
  check('save=true 不落到 targets/<目标>/images', !savedPath.includes(path.join('targets', 'workbuddy')), savedPath);

  mcp.kill();

  /**
   * 杀掉 MCP 自动拉起的网关。
   *
   * MCP 的 ensureGateway 会用 startDaemon 起一个 **detached** 网关进程，
   * 它不随 mcp.kill() 一起退出。不收掉的话：
   *   - 端口长期被占，后续运行申请到同一端口就会误复用这个空网关
   *   - 反复跑测试会在 17600+ 留下一堆僵尸进程
   *     （实测清理前积了 127 个，正是间歇失败的根源）
   */
  try {
    const pidRaw = fs.readFileSync(gatewayPath('gateway.pid'), 'utf8').trim();
    const pid = Number.parseInt(pidRaw, 10);
    if (Number.isFinite(pid) && pid > 0) process.kill(pid, 'SIGTERM');
  } catch {
    /* 没有 pid 文件或进程已退出：忽略 */
  }
  // 等它真的释放端口再收尾，避免 ENOTEMPTY / 端口残留
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/healthz`, { signal: AbortSignal.timeout(200) });
      if (!r.ok) break;
      await new Promise(r2 => setTimeout(r2, 100));
    } catch {
      break; // 连不上 = 已退出
    }
  }
}

// ── 收尾 ──
upImg.close();
/**
 * 清理临时目录。
 *
 * 这里要容错：网关/子进程可能还在往 ROOT 里写日志，
 * rmSync 会撞上 ENOTEMPTY（目录刚删空又被写入）。
 * 那属于**收尾竞态**，不是测试失败 —— 之前它会让整个测试进程
 * 以非零码退出，在 npm test 里表现为「3 failed」，但所有断言其实都过了。
 * 反复重试几次，仍失败就放弃（临时目录交给系统清理，不影响结论）。
 */
for (let i = 0; i < 5; i++) {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
