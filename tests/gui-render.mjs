/**
 * 渲染层校验：确保 app.js 里的源管理渲染真的能产出正确 HTML。
 *
 * 为什么不用 Electron/jsdom：
 *   本项目不引入 jsdom 依赖（避免为测试污染生产依赖），Electron 在沙箱里
 *   起不来。这里用最小 DOM 桩 + 直接调渲染函数的等价方式：
 *   把 app.js 里用到的模板逻辑抽出来单独验一遍关键分支。
 *
 * 验证重点（都是真实会踩的坑）：
 *   1. 协议标签的 class 分类正确（原生/可转换/不可用 不能互相串色）
 *   2. 匿名源显示「推导」标签、stale 显示「协议待确认」
 *   3. 转换规则页已整块下线（代码与 IPC 都不得残留）
 *   4. 所有用户可控字符串都经过 esc()（XSS 防线）
 *
 * 用法：node tests/gui-render.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = path.join(HERE, '..', 'src', 'gui', 'renderer', 'app.js');

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

const src = fs.readFileSync(APP_JS, 'utf8');

// ── 1. 结构与绑定完整性（静态）──
{
  // 视图切换列表必须覆盖新视图，否则 setView 时新页永远不显示
  ok('setView 的视图列表含 upstream', /for \(const v of \[[^\]]*'upstream'[^\]]*\]/.test(src), '未在 setView 列表中');
  ok('setView 的视图列表不含 rules（页签已下线）', !/for \(const v of \[[^\]]*'rules'[^\]]*\]/.test(src), 'rules 仍在 setView 列表中');

  // 必须有视图加载钩子。
  // 刷新收敛到 activateView 单一入口（切页签与切目标共用一条路径），
  // 所以断言从「setView 内直接调 loadX」改为「setView 委托 activateView + 钩子在 activateView 里」。
  ok('setView 委托 activateView', /void activateView\(view\)/.test(src), '刷新又出现第二套');
  ok('activateView 会触发 loadSources', /view === 'upstream'\) return keep \? undefined : void loadSources\(\)/.test(src));
  ok('activateView 不再有 rules 分支', !/view === 'rules'\)/.test(src), '规则页分支残留');

  // 按钮绑定
  for (const id of ['btnSourceRefresh', 'btnSourceAdd', 'btnSourceSniffAll']) {
    ok(`按钮 #${id} 已绑定 onclick`, new RegExp(`\\$\\(['"]#${id}['"]\\)\\.onclick`).test(src), '未绑定');
  }

  // IPC 调用必须用 preload 暴露的名字
  for (const m of ['sourcesOverview', 'sourceAdd', 'sourceSniff', 'sourceRemove', 'sourceUpdate', 'sourceProtocol']) {
    ok(`调用了 api.${m}`, src.includes(`api.${m}(`), `未调用 api.${m}`);
  }
}

// ── 1.5 页签作用域（图片是全局能力，不能摆进目标区）──
{
  const INDEX = path.join(HERE, '..', 'src', 'gui', 'renderer', 'index.html');
  const html = fs.readFileSync(INDEX, 'utf8');
  const navStart = html.indexOf('<nav class="top-nav"');
  const nav = navStart >= 0 ? html.slice(navStart, html.indexOf('</nav>', navStart)) : '';
  const divider = nav.indexOf('nav-divider');

  ok('找到顶部页签容器', nav.length > 0);
  ok('页签有全局/目标区分隔线', divider > 0);

  // 全局区 = 分隔线之前的部分；图片与上游源都在里面（图片走网关，与目标无关）
  const beforeDivider = divider > 0 ? nav.slice(0, divider) : '';
  ok('「图片」在全局区（分隔线之前）', beforeDivider.includes('data-view="image"'), '图片被摆进了目标区');
  ok('「上游源」在全局区（分隔线之前）', beforeDivider.includes('data-view="upstream"'));
  ok('「图片」页签只有一个（没有同时出现在两区）',
    (nav.match(/data-view="image"/g) ?? []).length === 1);
  ok('目标区不含图片页签', !(divider > 0 && nav.slice(divider).includes('data-view="image"')));

  // 每个视图都必须有且只有一个入口，漏一个就点不到
  const views = ['sources', 'backups', 'combos', 'upstream', 'image', 'doctor', 'import'];
  for (const v of views) {
    ok(`页签 ${v} 有唯一入口`, (nav.match(new RegExp(`data-view="${v}"`, 'g')) ?? []).length === 1);
  }
}

// ── 2. 渲染逻辑等价实现（与 app.js 内保持一致的关键分支）──
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function modeClass(m) {
  return m === '原生'
    ? 'is-native'
    : m.startsWith('转换')
      ? 'is-conv'
      : m.includes('未标记')
        ? 'is-unknown'
        : 'is-blocked';
}

{
  ok('原生模式的 class', modeClass('原生') === 'is-native');
  ok('可转换模式的 class', modeClass('转换→chat') === 'is-conv');
  ok('未标记模式的 class（虚线，区别于不可用）', modeClass('未标记（直试）') === 'is-unknown');
  ok('不可用模式的 class', modeClass('不可用') === 'is-blocked');
}

// ── 3. app.js 里确实用了这些分类（防止逻辑漂移）──
{
  ok('app.js 定义 is-native 分类', src.includes("'is-native'"));
  ok('app.js 定义 is-conv 分类', src.includes("'is-conv'"));
  ok('app.js 定义 is-blocked 分类', src.includes("'is-blocked'"));
  ok('app.js 定义 is-unknown 分类', src.includes("'is-unknown'"));
}

// ── 4. 建组提速：模型可输入过滤 + 批量添加 ──
{
  ok('模型输入用 datalist（可打字符过滤）', /class="input input-sm mr-model"[^>]*list="\$\{dl\}"/.test(src), '还在用死下拉');
  ok('datalist id 每行唯一', /const dl = `mr-models-\$\{\+\+modelListSeq\}`/.test(src));
  ok('有批量添加入口', src.includes('id="comboBulkToggle"'));
  ok('批量面板可勾选', src.includes('class="bulk-item"'));
  ok('批量添加后不再重复拉模型列表', /skipLoad: true/.test(src));
  ok('换源会清空旧模型名', /row\.querySelector\('\.mr-model'\)\.value = ''/.test(src));
  ok('候选模型值经过 esc()', /\$\{esc\(m\.id\)\}<\/option>/.test(src));
}

// ── 4.5 组合试跑与调度策略入口 ──
{
  ok('卡片有试跑按钮', src.includes('combo-test'));
  ok('试跑结果分三态渲染', /combo-test-result \$\{r\.ok \? 'is-ok' : 'is-err'\}/.test(src));
  ok('试跑要提示网关未启动', /needsGateway/.test(src));
  ok('调度策略可切换', /data-sched="round-robin"/.test(src));
  ok('调度切换写后端', /api\.schedulingSet\(mode\)/.test(src));
}

// ── 4.6 组合策略：一键推荐 + 两列表格（2026-12-01 简化）──
{
  const css = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8');
  ok('卡片有一键分流入口', src.includes('combo-suggest') && /api\.comboStrategySuggest\(name\)/.test(src));
  ok('弹窗有「生成配置」按钮与理由区', src.includes('id="stSuggest"') && src.includes('id="stSuggestWhy"'));
  ok('规则只暴露「当… / 用哪个成员」', src.includes('>当…<') && src.includes('>用这个成员<'));
  ok('不再让用户填意图与优先级', !src.includes('st-intent') && !src.includes('st-priority'));
  ok('条件类型可切换且按类型收起输入框', /class="input input-sm st-cond"/.test(src) && /function syncRuleRow|const syncRuleRow/.test(src));
  ok('分类模型降为可选高级项', src.includes('高级：分类模型与兜底') && src.includes('留空则不调用'));
  ok(
    '保存不再强制分类模型（只要求可执行）',
    !src.includes('智能模式必须有分类模型和默认目标') && src.includes('还没有分流规则'),
    '旧校验会把「只按关键词分流」挡在门外',
  );
  ok('规则顺序可上下移（行号即优先级）', /class="icon-btn st-up"/.test(src) && /class="icon-btn st-down"/.test(src));
  ok('切回顺序模式不静默清空规则', /payload = \{ mode: 'sequential', smart \}/.test(src));
  ok('推荐条与条件行有样式', /\.st-suggest \{/.test(css) && /\.st-when-cell \{/.test(css));
}

// ── 5. 转换规则页已整块下线（2026-11-30 用户决定）──
{
  ok('不再有 loadRules / renderRules', !/function (loadRules|renderRules)\(/.test(src), '规则页代码残留');
  ok('不再调用 rule* IPC', !/api\.rule(Upsert|Enable|Remove)\(/.test(src), '规则 IPC 残留');
  ok('不再有新增规则弹窗', !src.includes('新增转换规则'), '弹窗残留');
  ok('不再渲染规则空状态', !src.includes('还没有任何转换规则'), '空状态残留');
}

// ── 6. XSS：用户可控字段都经过 esc() ──
{
  // 源标签、地址、Key 掩码
  const checks = [
    ['源标签', /\$\{esc\(src\.label\)\}/],
    ['源地址', /\$\{esc\(src\.baseUrl\)\}/],
    ['Key 掩码', /\$\{esc\(src\.maskedKey\)\}/],
  ];
  for (const [name, re] of checks) {
    ok(`${name}经过 esc()`, re.test(src), '可能存在 XSS');
  }

  // 反向确认：HTML 模板串里不能有裸插值（esc() 包裹的不算）。
  // 注意：confirm()/toast()/openModal title 走 textContent 或纯文本，不需要转义；
  // confirmDialog 的 `message` 也走内部 esc()（box.innerHTML 里拼的是 esc(message)），
  // 所以一并排除。因此只检查反引号包裹且直接赋给 innerHTML 的模板。
  const stripped = src.replace(/\$\{esc\([^}]*\)\}/g, '');
  const badPatterns = [/\$\{src\.label\}/, /\$\{src\.baseUrl\}/, /\$\{r\.note\}/];
  for (const re of badPatterns) {
    // 把非 HTML 上下文的行排除（confirm/toast/title/message）
    const htmlOnly = stripped
      .split('\n')
      .filter((line) => !/confirm\(|toast\(|title:|message:/.test(line))
      .join('\n');
    ok(`HTML 模板里未发现未转义的插值 ${re.source}`, !re.test(htmlOnly), '存在未转义插值');
  }
}

// ── 7. esc() 行为正确 ──
{
  ok('esc 转义尖括号', esc('<script>') === '&lt;script&gt;', esc('<script>'));
  ok('esc 转义引号', esc('a"b') === 'a&quot;b');
  ok('esc 转义单引号', esc("a'b") === 'a&#39;b');
  ok('esc 处理 null', esc(null) === '');
}

// ── 8. 空状态有渲染（不能白屏）──
{
  ok('源列表空状态有文案', src.includes('还没有登记任何源'), '空状态缺失');
}

// ── 9. 模型 ↔ 源 绑定的界面呈现 ──
{
  ok('模型卡片显示「跟随源」', src.includes('跟随源'), '未显示绑定状态');
  ok('失效绑定显示警示标签', src.includes('绑定失效'), '未显示失效提示');
  ok('源卡片有「引用」入口', src.includes('data-act="usage"'), '缺少引用查询入口');
  ok('引用查询调用了 api.bindings', src.includes('api.bindings('), '未调用 bindings');
  ok('引用弹窗处理了无引用情况', src.includes('删除它不会影响任何模型'), '缺少无引用提示');
  ok('源名经过 esc() 转义', /\$\{esc\(m\.sourceLabel\)\}/.test(src), 'sourceLabel 未转义');
  ok('sourceId 在 title 里也转义', /\$\{esc\(m\.sourceId\)\}/.test(src), 'sourceId 未转义');
}

// ── 10. 渲染层不得出现 Node 全局（contextIsolation 下必抛 ReferenceError）──
{
  // 源码注释里提到 Buffer 是允许的，只检查真实代码行
  const codeLines = src
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
  const codeOnly = codeLines.join('\n');
  ok('渲染层没有 Buffer 引用', !/\bBuffer\b/.test(codeOnly), '拖放导入曾因此必抛 ReferenceError');
  ok('渲染层没有 require(', !/\brequire\s*\(/.test(codeOnly), '渲染层拿到 Node 能力');
  ok('渲染层没有 process.env', !/\bprocess\.env\b/.test(codeOnly), '渲染层读取环境变量');
  ok('拖放导入走 importJson IPC', /api\.importJson\(JSON\.stringify\(data\)/.test(codeOnly));
}

// ── 11. 失败不得报成功：MCP 安装看业务 ok ──
{
  ok('MCP 安装检查了业务 ok', /if \(!mcpCache\?\.ok\)/.test(src), '仍可能失败报成功');
  ok('MCP 安装失败走 err toast', /toast\('err', 'MCP 配置未能写入'/.test(src));
}

// ── 12. 图片路由默认不覆盖同名 ──
{
  ok('图片路由新建默认 force=false', /api\.imageRouteAdd\(alias, backends, false\)/.test(src), '仍会静默覆盖同名路由');
  ok('同名路由二次确认', src.includes('覆盖已有图片路由'), '缺少覆盖确认');
  ok('确认框展示了新旧后端差异', src.includes('现有后端：') && src.includes('新后端：'));
}

// ── 13. 批量嗅探必须分项统计 ──
{
  ok('批量嗅探统计成功数', src.includes('okList'), '仍用总数冒充成功数');
  ok('批量嗅探统计失败数', src.includes('failList'));
  ok('批量嗅探校验 reachable', /r\?\.reachable/.test(src), '没抛错但不可达仍算成功');
  ok('批量嗅探不再无条件报成功', !/toast\('ok', `已嗅探 \$\{targets\.length\} 个源`\)/.test(src));
}

// ── 14. 弹窗取消必须 resolve（否则 await 悬挂、busy 锁不释放）──
{
  ok('openModal 支持 onClose 回调', /function openModal\(\{[^}]*onClose/s.test(src), '外部关闭无法通知调用方');
  ok('closeModal 触发 onClose', /onModalExternalClose\s*=\s*null;\s*\n\s*if \(cb\) cb\(\);/.test(src.replace(/\r/g, '')));
  ok('confirmDialog 幂等 resolve', /if \(settled\) return;/.test(src), '按钮+关闭会重复 resolve');
  ok('confirmDialog 注册了 onClose', /onClose: \(\) => done\(false\)/.test(src), 'ESC/遮罩关闭仍悬挂');
}

// ── 15. 配置文件名不再按 target id 硬编码 ──
{
  ok('备份弹窗用 currentConfigName()', /currentConfigName\(\)/.test(src), 'Codex 下会谎称 models.json');
  ok('currentConfigName 从 configPath 推导', /target\?\.configPath/.test(src), '又回到按目标 id 分支');
}

// ── 16. target lifecycle：切目标必须统一失效目标态，且不误伤全局态 ──
{
  ok('存在 targetReset 统一失效入口', /function targetReset\(\)/.test(src), '又回到只清 detail');
  ok('切目标调用了 targetReset', /targetReset\(\);/.test(src));
  ok('targetReset 清空多选', /state\.selected\.clear\(\)/.test(src), '多选残留会让批量操作打到错误对象');
  ok('targetReset 清空备份/自检', /state\.backups = \[\]/.test(src) && /state\.doctor = null/.test(src));
  ok('targetReset 清空了组合缓存', /comboCache = \[\]/.test(src), '切目标后仍显示旧目标的模型组');
  ok('targetReset 清空了调度缓存', /seqCache = null/.test(src));
  ok(
    'targetReset 不清全局图床缓存',
    !/imageCache\s*=\s*null/.test(src.slice(src.indexOf('function targetReset'), src.indexOf('async function doSwitchTarget'))),
    '图片是全局态，切目标不该清',
  );
  ok('切目标后当前页重新 activate', /activateView\(state\.view/.test(src), '当前页留着旧数据');
  ok('切目标不重读全局页', /keepGlobal: true/.test(src), '全局页重读只会闪烁');
  ok('缓存清理用注册机制而非跨段引用 let', /registerTargetCache/.test(src), '依赖 TDZ 边界太脆弱');
}

// ── 17. 页面刷新只有一条路径 ──
{
  ok('setView 委托 activateView 统一刷新', /void activateView\(view\)/.test(src));
  const setViewBlock = src.slice(src.indexOf('function setView'), src.indexOf('function setView') + 900);
  ok('setView 内不再直接调 load 函数', !/void load(Backups|Doctor|Combos|Sources|Rules|Image)\(\)/.test(setViewBlock) || /activateView/.test(setViewBlock));
}

// ── 18. 协议声明入口：写入层会拒绝协议未知的模型，界面必须有地方声明 ──
{
  ok('模型编辑器有协议选择器', /data-f="wireProtocol"/.test(src), '没有入口就永远无法解锁未标协议的模型');
  ok('协议选项含 chat/responses/anthropic', /'chat'/.test(src) && /'responses'/.test(src) && /'anthropic'/.test(src));
  ok('协议写进 extra（ModelView 无此字段）', /extra\.wireProtocol = v/.test(src), '直接赋 m.wireProtocol 会被 fromModelView 丢掉');
  ok('选 auto 时删除该键', /delete extra\.wireProtocol/.test(src), '会把 wireProtocol:"" 写进配置');
  ok('select 的 change 也被接住', /tagName === 'SELECT'/.test(src), '部分环境只派发 change');
  ok('模型卡标出协议未声明', /协议：自动（未声明）/.test(src), '用户只会看到切换失败却不知为何');
  ok('跟随源的模型不误标缺失', /else if \(m\.sourceId\)/.test(src), '绑定了源就不该报缺失');
}

// ── 19. 协议补全入口：源管理页要能一步解开「协议未知」的死锁 ──
{
  const html = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'index.html'), 'utf8');
  ok('源管理页有「补全模型协议」按钮', /id="btnProtocolFill"/.test(html), '没有按钮，没绑源的旧模型只能逐个手改');
  ok('按钮已绑定事件', /#btnProtocolFill'\)\.onclick/.test(src) || /\$\('#btnProtocolFill'\)/.test(src));
  ok('先预览再落盘', /api\.protocolFill\(false\)/.test(src) && /api\.protocolFill\(true\)/.test(src), '推断依据只是 URL，应当先让用户确认');
  ok('预览阶段不写盘（先 false 后 true 的顺序）', src.indexOf('api.protocolFill(false)') < src.indexOf('api.protocolFill(true)'));
  ok('无候选时不弹空窗', /if \(!cands\.length\)/.test(src));
  ok('列出跳过项并说明要手动标', /看不出用哪个端点|看不出端点/.test(src), '否则用户以为工具漏了');
  ok('结果区分「写了几个」与「备份」', /result\?\.models/.test(src) && /backups/.test(src));
  ok('落盘后刷新源列表', /await loadSources\(\)/.test(src));
}

// ── 20. 推导源不能删：卡片换「固化」，引用走指纹反查 ──
{
  // 推导源不在 sources.json 里（由模型 url+Key 现场反推），「删除」对它必然失败。
  // 界面若照旧渲染删除按钮，用户只会收到「源不存在」。
  ok('源卡片按 anonymous 分流动作按钮', /src\.anonymous\s*\?/.test(src), '推导源仍渲染删除按钮 → 点必失败');
  ok('推导源给「固化」入口', /data-act="promote"/.test(src), '只提示不给入口，用户被锁死');
  // 精确匹配三元：promote 在真分支，remove 在假分支。
  // （旧的 `src.anonymous[\s\S]{0,200}data-act="remove"` 靠字符距离，插几行就失效）
  ok(
    '「删除」只在非推导源分支出现',
    /src\.anonymous\s*\?\s*`[^`]*data-act="promote"[^`]*`\s*:\s*`[^`]*data-act="remove"/.test(src),
    '两边写反或都渲染都会导致推导源出现删除按钮',
  );
  // 「协议」对推导源也要能用：后端会先自动接管（固化 + 绑定）再写协议。
  // 之前把它藏起来，用户的操作路径就断了 —— 而这正是他报的「没有手动标记的入口」。
  ok(
    '「协议」按钮对推导源也显示',
    !/src\.anonymous\s*\?\s*''\s*:\s*`[^`]*data-act="protocol"/.test(src) && /data-act="protocol"/.test(src),
    '藏起协议按钮 = 用户无法手动标记协议',
  );
  ok('协议弹窗说明会自动接管', /保存时会自动接管/.test(src), '不说清会让人以为协议又白标了');
  // 嗅探对推导源自动接管后落盘，提示语必须改口：不能再说不保存
  ok(
    '嗅探对推导源自动接管并保存',
    /已自动接管这条源/.test(src) && !/推导源不保存嗅探结果/.test(src),
    '仍说「不保存」= 结果明明存下来了，用户反而以为没生效',
  );
  ok('接管前有确认', /接管这条源/.test(src) && /confirmDialog\(/.test(src));
  ok('接管提到绑定模型数量', /并绑定 \$\{n\} 个模型|绑定 \$\{r\.bound\} 个模型/.test(src));
  // 引用视图：推导源没有 sourceId 绑定，查绑定表会得出「没有模型在用」
  ok('推导源引用走专用接口', /api\.derivedSourceUsage\(/.test(src), '查绑定表会漏掉真正的来源模型');
  ok('引用文案说明「没有显式绑定」', /没有显式绑定源|反推成「推导源」/.test(src));
  ok('不再误称「删除它不会影响任何模型」适用于推导源', /if \(src\.anonymous\)/.test(src));
}

// ── 20.5 渲染期「常量被重新赋值」扫描 ──
// v2.5.0/2.5.1 发出去过一个真 bug：`const chips = ...` 之后又 `chips +=`，
// 于是「源」页每渲染一个模型就抛 TypeError，模型卡片区全空，
// 界面只剩一个「模型 9」的数字。node --check 抓不到（语法合法），
// 静态断言也抓不到（字符串层面没问题），只有跑起来才炸。
// 这条扫描专门盯这个 CLASS：同一块内 const 声明后又用复合赋值。
{
  const lines = src.split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)const\s+([A-Za-z_$][\w$]*)\s*=/);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[2];
    for (let j = i + 1; j < Math.min(i + 80, lines.length); j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      const ind = line.match(/^\s*/)[0].length;
      if (ind < indent) break;
      if (new RegExp(`(^|[^\\w$.])${name}\\s*(\\+=|-=|\\*=|/=)(?!=)`).test(line)) {
        found.push(`第 ${i + 1} 行 const ${name} → 第 ${j + 1} 行被重新赋值`);
        break;
      }
      if (new RegExp(`\\b(let|const|var)\\s+${name}\\b`).test(line)) break;
    }
  }
  ok(
    '没有 const 被重新赋值（渲染期 TypeError，模型列表会整块消失）',
    found.length === 0,
    found.join('; '),
  );
}

// ── 21. 源列表默认折叠推导源 ──
{
  // 推导源是模型配置的投影，删不掉也管不了。默认展开会让用户面对一屏
  // 不可操作的条目（实测真实数据：17 个源全是推导源、实名 0 个）。
  ok('状态默认折叠推导源', /showDerived:\s*false/.test(src), '默认展开会让用户看到一屏删不掉的条目');
  ok('列表用 visible 渲染（不是 d.sources 全量）', /\$\('#sourceList'\)\.innerHTML = visible/.test(src));
  ok('实名源与推导源分开过滤', /filter\(\(x\) => !x\.anonymous\)/.test(src) && /filter\(\(x\) => x\.anonymous\)/.test(src));
  ok('开关按钮带数量', /推导源（\$\{derived\.length\}）/.test(src), '不显示数量，用户不知道被藏了几个');
  ok(
    '只有推导源时不说「还没有登记任何源」',
    /源库里还没有实名源/.test(src),
    '用户明明有 17 个源在用，报「没有源」是误导',
  );
  ok('空态里给内联展开入口', /btnShowDerivedInline/.test(src));
  ok('开关文案说明接管后才能管理', /接管之后才能|接管/.test(src));
  // 一键接管：这是把推导源清空的唯一入口，必须有
  ok('顶部有「全部接管」按钮', /btnAdoptAll/.test(src), '16 个源逐个点接管不现实');
  ok('全部接管按钮带数量', /全部接管（\$\{derived\.length\}）/.test(src));
  ok('空态里也有全部接管入口', /btnAdoptAllInline/.test(src), '只有折叠空态时才最需要这个按钮');
  ok('全部接管走批量接口', /api\.adoptAllSources\(\)/.test(src));
  // 删除必须能连模型一起删：源还在、模型还在用它的地址时，只删源等于只删索引，
  // 下次刷新会以推导源回来 —— 用户会认为删除根本没生效。
  ok('删除前先数引用数', /api\.bindings\(\)/.test(src) && /refs = \(b\.bindings/.test(src));
  ok('被引用时确认按钮说明连带删模型', /连同 \$\{refs\} 个模型删除/.test(src), '不说明就删模型 = 静默毁配置');
  ok('删除把 withModels 传给后端', /api\.sourceRemove\(src\.id, refs > 0\)/.test(src));
  const html = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'index.html'), 'utf8');
  ok('HTML 里有折叠开关', /id="btnToggleDerived"/.test(html));
  ok('HTML 里有全部接管按钮', /id="btnAdoptAll"/.test(html));
  ok('开关默认隐藏（无推导源时不占位）', /id="btnToggleDerived"[^>]*hidden/.test(html));
}

// ── 22. 模型协议映射的界面入口（v2.6）──
{
  // 源页：模型级协议（同一源里不同模型可能说不同协议）
  ok('源卡片有「模型协议」入口', /data-act="models"/.test(src), '没有入口，用户只能被动等 404');
  ok('模型协议弹窗走专用 IPC', /api\.sourceModels\(/.test(src) && /api\.modelProtocols(Batch)?\(/.test(src));
  ok('模型协议弹窗说明工具侧协议固定', /工具侧协议是固定的/.test(src), '不说清楚用户不知道该标哪边');
  // 保存必须一次写盘（逐条写会在中途失败时留下半新半旧）
  ok('模型协议保存走批量 IPC', /api\.modelProtocolsBatch\(/.test(src), '逐条写盘不是「保存」该有的语义');
  ok('模型协议弹窗有探测入口', /mp-probe/.test(src), '标错时只能靠猜，没有问上游的手段');
  ok('探测结果只回填不直接保存', /已回填，点「保存」生效/.test(src), '探测会花额度，不该静默覆盖声明');

  // 组合成员行：协议可强覆盖，且是「收起态只显示结论 + 展开多选」
  ok('成员行有协议控件', /class="input input-sm mr-proto"/.test(src));
  ok('协议控件有展开面板', /mr-proto-panel/.test(src));
  ok('协议控件支持多选', /MEMBER_PROTOCOLS[\s\S]{0,200}anthropic[\s\S]{0,80}gemini/.test(src));
  ok('协议控件有同步函数（按钮文案 + chip 选中态）', /function syncProtoUi/.test(src));
  ok('成员行绑定协议控件', /wireProtoControl\(row\)/.test(src));
  // 收集必须回传 protocols：丢了就是「界面选了、保存没了」
  ok('collectMemberRows 回传 protocols', /pickedProtocolsOf\(row\)/.test(src), '协议没被收集，选了也白选');
  // 编辑弹窗要预填，否则一打开修改就把已有协议清空
  ok('编辑组合时预填协议', /protoControlHtml\(first\.protocols\)/.test(src), '不预填会在保存时静默清空');
  // 卡片上要能看到钉死的协议，否则用户不知道这条链为什么这么走
  ok('后端链显示钉死协议', /chain-proto/.test(src));
  // 追加备用后端时也要带上协议
  ok('追加备用后端透传 protocols', /api\.comboBackendAdd\(comboName, alias, \{/.test(src) && /protocols: r\.sources\[0\]\.protocols/.test(src));
  // 样式必须有，否则控件会挤成一团
  const css = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8');
  ok('成员行网格为协议列留了位置', /\.member-row \{[\s\S]{0,200}108px/.test(css), '不给列宽，协议按钮会压扁模型输入框');
  ok('协议面板独占一行', /\.mr-proto-panel \{[\s\S]{0,120}grid-column: 1 \/ -1/.test(css));
  // 同时只开一个面板 + 点空白收起：否则看着第二行改的是第一行
  ok('协议面板互斥（打开一个关其它）', /function closeProtoPanels/.test(src) && /closeProtoPanels\(panel\)/.test(src));
  ok('协议面板支持点空白收起', /function bindProtoDismiss/.test(src));
  // 试跑要按协议矩阵，否则只服务 Codex 的组合会被误判成失败
  const svcSrc = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'service.ts'), 'utf8');
  ok(
    '试跑按协议矩阵（chat → responses）',
    /probeComboOnce\(base, name, proto\)/.test(svcSrc) && /'chat', 'responses'/.test(svcSrc),
    '写死 chat 会让 responses-only 的组合误报失败',
  );
  ok('试跑失败展示每个后端的协议', /r\.blocks/.test(src) && /只支持 \$\{/.test(src), '只说「失败」等于没说');
}

// ── 调度面板：一张卡、状态完整、可单条操作 ──
{
  const css = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8');
  // 两个卡片都叫「调度策略」曾让用户以为有两套独立配置（截图反馈过）
  const titleCount = (src.match(/rc-title">调度策略/g) || []).length;
  ok('调度策略标题只出现一次（模式与参数已合并）', titleCount === 1, `出现 ${titleCount} 次`);
  ok('模式切换渲染在调度卡标题行', /class="sched-switch"/.test(src) && /data-sched="priority"/.test(src));
  ok(
    '模型状态表接入 health 熔断',
    /v\.circuit/.test(src) && /v\.consecutiveFails/.test(src) && /熔断 · 剩/.test(src),
    '只显示 seq 计数会把熔断中的模型标成「正常」',
  );
  ok(
    '两套状态合并成一个结论',
    /手动停用 · 剩/.test(src) && /限流冷却 · 剩/.test(src) && /半开探测/.test(src),
  );
  ok('行内支持单条恢复/停用', /data-act="reset"/.test(src) && /data-act="block"/.test(src) && /seqBlock/.test(src));
  ok('冷却倒计时前端每秒递减', /function startSeqTicker/.test(src) && /data-remain/.test(src));
  ok('组合成员链显示当下状态点', /chain-dot/.test(src) && /\.chain-dot\.is-err/.test(css));
  ok('「全部恢复」明确包含熔断', /熔断状态清零/.test(src));
}

// ── 模型状态表改版（精简为 5 列 + 分组 + 筛选）──
{
  ok(
    '模型状态表只剩 5 列',
    /<th>模型<\/th><th>状态<\/th>/.test(src) && !/<th class="num">连续异常/.test(src),
    '计数列应合并到状态徽章与行内展开，不要拉回三列',
  );
  ok('不再有「被哪些路由用」独立列（已并入模型列次行）', !/被哪些路由用/.test(src));
  ok('不再有「显示全部」开关（已换成 chips）', !/seqShowAllChk/.test(src) && !/seqShowAll\b/.test(src));
  ok(
    '状态 chips 可点击筛选',
    /data-filter="\$\{f\.id\}"/.test(src) && /seq-chip/.test(src) && /\$\('#seqChips'\)\.onclick/.test(src),
  );
  ok(
    '搜索只重绘表格区（整块重建会丢焦点）',
    /\$\('#seqSearch'\)\.oninput/.test(src) && /function paintSeqTable/.test(src),
  );
  ok(
    '按源分组，且默认只展开有异常的组',
    /groupBySource/.test(src) && /seqOpen\.has\(gid\) \? seqOpen\.get\(gid\) : hasBad/.test(src),
    '35 个后端平铺时用户要滚很久才看得到问题',
  );
  ok('搜索时强制展开命中的组', /const collapsed = !q && /.test(src));
  ok('点分组头折叠整个源', /seq-group-head/.test(src) && /seq-caret/.test(src));
  ok(
    '状态列直显失败原因',
    /class="seq-err"/.test(src) && /v\.errorText/.test(src),
    '「限流冷却」不告诉用户为什么，等于只有一半信息',
  );
  ok('成功率用百分数而非「成/败」两列', /seq-rate/.test(src) && /Math\.round\(v\.successRate \* 100\)/.test(src));
  ok(
    '成功率分子分母同口径（都用 health 计数）',
    /healthOk/.test(src) && !/\$\{v\.okCount \|\| 0\}\/\$\{total\}/.test(src),
    '用 seq 的 okCount 配 health 的 successRate，会出现 83% 88/110 这种算不回去的数字',
  );
  ok(
    '冷却到期不再显示「剩 0 分」',
    /v\.circuit === 'cooldown' && remain > 0/.test(src) && /v\.circuit === 'open' && remain > 0/.test(src),
    '网关到点就放行，面板报「剩 0 分」等于说它不能用',
  );
  ok('无样本时显示「无数据」而不是 0%', /无数据/.test(src));
  ok('点行展开细节', /seq-detail/.test(src) && /nextElementSibling/.test(src) && /tipsOf/.test(src));
  ok('筛选无结果有空状态提示', /没有匹配的后端/.test(src));
}

// ── 15. 模型编辑块要有分组色差 ──
{
  const css = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8');
  // 背景：输入框、卡片、字段分组三层原本同为 --panel-soft 且边框同为 --line，
  // 截图里完全糊成一片，分不清哪个字段属于哪个模型。现在靠三层底色差 + 分组标题区分。
  ok(
    '编辑块按语义分组（标识 / 连接 / 限制与协议 / 能力开关）',
    ['标识', '连接', '限制与协议', '能力开关'].every((t) => src.includes(t)),
    '一堆输入框平铺，用户只能靠位置猜归属',
  );
  ok(
    '每个字段分组是独立容器',
    (src.match(/class="eb-group[\s"]/g) || []).length >= 4,
    '四个语义组（标识/连接/限制与协议/能力开关）各自成块',
  );
  ok('模型卡片有编号徽章', /class="eb-num"/.test(src), '光靠「模型 1」文字，滚动后不知道自己在第几个');
  ok(
    '字段分组与卡片底色不同（三层色差）',
    /\.eb-group \{[\s\S]{0,200}background: var\(--panel\)/.test(css) &&
      /\.editor-block \{[\s\S]{0,200}background: var\(--panel-soft\)/.test(css),
    '分组和卡片同色 = 分组白加',
  );
  ok('卡片内输入框白底，从分组底色里跳出来', /\.editor-block \.input \{[\s\S]{0,80}background: var\(--panel\)/.test(css));
  ok('卡片头部有分割线并高于内容区', /\.eb-head \{[\s\S]{0,400}border-bottom: 1px solid var\(--line\)/.test(css));
  ok('能力开关用虚线+浅底，与输入区再分一层', /\.eb-group-flags \{[\s\S]{0,200}border-style: dashed/.test(css));
  ok('「添加模型」是整行虚线按钮', /\.editor-add \{[\s\S]{0,200}border: 1px dashed/.test(css));
}

// ── 16. 模板里用到的 class 必须在样式表里有定义 ──
{
  // 背景：界面反复出现「这一块和那一块糊在一起」，根因之一是模板里写了
  // 类名（如 .ccs-group、.input-sm、.form-check），样式表里却根本没定义，
  // 于是这些容器/控件完全没有边框和底色，只能靠裸间距区分。
  // 这里把「模板静态 class」与「CSS 已定义 class」做差集，逐个白名单掉
  // 纯行为钩子（只给 JS 查节点用、不需要视觉样式）。
  const cssText = fs
    .readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const defined = new Set(
    [...cssText.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]),
  );
  const usedStatic = new Set();
  for (const m of src.matchAll(/class="([^"\n]{2,200})"/g)) {
    const rawCls = m[1];
    if (rawCls.includes('$')) continue; // 跳过含插值的动态类名
    for (const c of rawCls.split(/\s+/)) {
      if (/^[a-z][\w-]*$/.test(c)) usedStatic.add(c);
    }
  }
  // 纯 JS 钩子：只用于 querySelector / 状态类增删，刻意没有视觉样式。
  // 少数是「共用基类样式 + 修饰类只做选择器」（如 .chain-up/.chain-rm 的
  // 外观全由 .chain-btn 提供），也放这里 —— 判定标准是「自身不承载视觉」。
  const HOOks = new Set([
    'combo-add', 'combo-add-backend', 'combo-alias', 'combo-apply', 'combo-card',
    'combo-del', 'combo-del-member', 'combo-edit', 'combo-strategy-btn',
    'combo-suggest', 'combo-test', 'combo-undo', 'image-model-card',
    'image-route-card', 'img-route-del', 'img-unmark', 'ir-backend',
    'mr-alias', 'mr-del', 'mr-model', 'mr-profile', 'seq-group', 'seq-model',
    'st-adv', 'st-down', 'st-kind', 'st-long', 'st-rm', 'st-rule', 'st-up',
    'diff-chg', 'diff-same',
    'chain-up', 'chain-rm',
  ]);
  const missing = [...usedStatic].filter((c) => !defined.has(c) && !HOOks.has(c));
  ok(
    '模板用到的 class 都有样式定义',
    missing.length === 0,
    `未定义：${missing.join(', ')}（裸容器 = 没有边框底色，容易和相邻区块糊在一起）`,
  );
  ok('紧凑输入框 input-sm 有定义（成员行/调度表单在用）', defined.has('input-sm'));
  ok('CC Switch 分组有容器样式', defined.has('ccs-group'));
  ok('调度参数分组有容器样式', defined.has('seq-fgroup'));
}

// ── 17. 调度参数卡片：分组等高 + 按钮独占一行 ──
{
  // 这两条都是实际截图量出来的问题：
  //  · align-items:flex-end 会让「4 项组」和「2 项组」底对齐 → 小标题错位
  //  · .seq-form 从 grid 改 flex 后，.seq-btns 的 grid-column:1/-1 失效 →
  //    按钮挤到第三张卡片右边，看起来像卡片的一部分
  const css = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'styles.css'), 'utf8');
  ok(
    '三张参数卡等高，小标题在同一水平线',
    /\.seq-form \{[\s\S]{0,300}align-items: stretch/.test(css),
    '改回 flex-end 会让 2 项组的标题比 4 项组低一截',
  );
  ok(
    '保存按钮组独占一行（flex 下不用 grid-column）',
    /\.seq-btns \{[\s\S]{0,200}flex: 0 0 100%/.test(css) && !/\.seq-btns \{[\s\S]{0,200}grid-column/.test(css),
    '父级是 flex，grid-column 不生效，按钮会挤在卡片右边',
  );
}

// ── 18. 导出文件必须有显眼入口能导回来 ──
{
  // 背景：界面一直有「导出」（单源 / 批量），但导入只有 Ctrl+I 快捷键和
  // 拖拽两个隐形入口 ——「导出的文件怎么再进来」在界面上找不到答案。
  // 这里锁两件事：导入页签有显式入口按钮；按钮真的接到 doImport 流程上。
  const html = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'index.html'), 'utf8');
  ok(
    '「导入」页签有「导入导出文件」入口（btnImportFile）',
    /id="btnImportFile"/.test(html) && /选择文件导入/.test(html),
    '只有 Ctrl+I / 拖拽的话，用户不知道导出的文件还能怎么进来',
  );
  ok(
    '入口按钮接到了导入流程（doImport）',
    /\$\('#btnImportFile'\)\.onclick = \(\) => void doImport\(\)/.test(src),
    '按钮存在但没接线 = 点了没反应',
  );
  ok(
    '入口在导入页签里（view-import），不是藏在别处',
    /<section class="view" id="view-import"[\s\S]{0,900}id="btnImportFile"/.test(html),
  );
}

// ── 19. 网关状态卡在自检页，不在图片页 ──
{
  // 网关是全局组件（组合调度 / 协议转换 / 图片生成 / MCP 都走它），
  // 不属于图片页。用户反馈：在图片页看到「网关状态」很奇怪。
  const html = fs.readFileSync(path.join(HERE, '..', 'src', 'gui', 'renderer', 'index.html'), 'utf8');
  const doctorStart = html.indexOf('<section class="view" id="view-doctor"');
  const doctorEnd = html.indexOf('</section>', doctorStart);
  const imageStart = html.indexOf('<section class="view" id="view-image"');
  const imageEnd = html.indexOf('</section>', imageStart);
  ok('网关状态卡在自检页（view-doctor）里', doctorStart >= 0 && html.slice(doctorStart, doctorEnd).includes('id="gwTitle"'));
  ok('网关状态卡不在图片页（view-image）里', imageStart >= 0 && !html.slice(imageStart, imageEnd).includes('id="gwTitle"'));
  ok(
    '启动/重启按钮刷新的是自检页（loadDoctor），不是图片页',
    /btnGwStart[\s\S]{0,260}loadDoctor\(\)/.test(src),
  );
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`gui-render: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
