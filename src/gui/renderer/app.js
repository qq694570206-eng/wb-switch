/* ============================================================
   wb-switch 渲染进程
   - 无框架、无构建步骤，直接操作 DOM
   - 所有危险操作（切换/删除/还原）都二次确认
   ============================================================ */

(() => {
  'use strict';

  const api = window.wb;

  /**
   * 页面状态。按**生命周期**分区（对齐分级方案 §2.5）：
   *
   *   overview/detail/backups/doctor/sources/selected/switchError …
   *     → 目标态 T：切目标必须清空并重读
   *   sidebarKeyword/view/proxy
   *     → 页面态 page：可跨刷新保留，但按页面隔离
   *   busy/switching/lastActiveSeen
   *     → 瞬态 transient：操作结束即释放
   *
   * 全局态（imageCache/mcpCache）刻意不放在这里——它们跨目标有效，
   * 放在 state 里容易被「切目标就整体重置」误伤。见下方 targetReset()。
   */
  const state = {
    overview: null,
    detail: null,
    view: 'sources',
    backups: [],
    doctor: null,
    busy: false,
    proxy: '',
    selected: new Set(), // 多选的源名
    sidebarKeyword: '', // 侧栏源搜索关键词
    switching: null, // 正在切换的目标源名（驱动加载态）
    switchError: null, // 最近一次切换失败 { name, message }（驱动详情页内联错误条）
    lastActiveSeen: null, // 上次渲染时的生效源名（变了就滚动到可见）
    sources: null, // 上游源概览（含协议判定与规则）
    /**
     * 是否在「源列表」里展开推导源。
     *
     * 推导源是从模型配置的 url + Key 反推出来的**投影**，不在源库里 ——
     * 它删不掉、也不需要「管理」。默认折叠，否则真实用户在源管理页看到的
     * 会是一屏不可操作的条目（实测他 17 个源全是推导源，实名 0 个）。
     */
    showDerived: false,
  };

  const $ = (sel, root = document) => root.querySelector(sel);

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  /**
   * 归一化匹配：去掉 `-` `_` `.` 空格并转小写后做子串判断，
   * 这样 `glm5` 能命中 `glm-5.2`，`sensenova68` 能命中 `sensenova-6.8-flash-lite`。
   * 关键词按空格分词，多个词需同时命中（AND）。
   */
  function norm(s) {
    return String(s ?? '')
      .toLowerCase()
      .replace(/[-_.\s]+/g, '');
  }

  function fuzzyMatch(haystack, keyword) {
    const kw = String(keyword ?? '').trim();
    if (!kw) return true;
    const hay = norm(haystack);
    return kw
      .split(/\s+/)
      .filter(Boolean)
      .map(norm)
      .every((k) => hay.includes(k));
  }

  class ApiError extends Error {
    constructor(reply) {
      super(reply?.error || '操作失败');
      this.hint = reply?.hint || '';
    }
  }

  /** 统一拆包 IPC 回执：{ok, data} | {ok:false, error, hint} */
  async function call(promise) {
    const reply = await promise;
    if (!reply || reply.ok !== true) throw new ApiError(reply);
    return reply.data;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const now = Date.now();
    const diff = now - d.getTime();
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function sizeText(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  /**
   * 当前目标的配置文件显示名（models.json / config.toml / settings.json）。
   * 直接从 overview.target.configPath 取 basename，不再按目标 id 分支——
   * 否则 Codex/Claude 下备份弹窗会错误地说「覆盖当前 models.json」。
   */
  function currentConfigName() {
    const p = state.overview?.target?.configPath || '';
    const base = p.split(/[\\/]/).pop();
    return base || '当前配置';
  }

  /** token 数人性化：131072 → 128K，1000000 → 1M，1234 → 1.2K */
  function fmtTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return String(n);
    if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return String(n);
  }

  // ───────────────────────── Toast ─────────────────────────

  function toast(kind, text, hint) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const icon = kind === 'ok' ? '✓' : kind === 'err' || kind === 'warn' ? '!' : 'i';
    el.innerHTML =
      `<span class="ti">${icon}</span>` +
      `<div class="tx">${esc(text)}${hint ? `<span class="th">${esc(hint)}</span>` : ''}</div>`;
    $('#toasts').appendChild(el);
    setTimeout(
      () => {
        el.style.transition = 'opacity .2s ease';
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 240);
      },
      kind === 'err' ? 7000 : kind === 'warn' ? 5000 : 3200,
    );
  }

  function reportError(err) {
    if (err instanceof ApiError) toast('err', err.message, err.hint);
    else toast('err', err?.message ? String(err.message) : String(err));
    console.error(err);
  }

  // ───────────────────────── 模态 ─────────────────────────

  /**
   * 当前弹窗的「被外部关闭」回调。
   *
   * closeModal() 有三条不经过按钮的关闭路径：ESC、点遮罩、右上角 ✕。
   * confirmDialog 的 Promise 只能靠按钮 resolve，走这三条就会永远挂着，
   * 调用方的 await 既不继续也不结束（悬挂 Promise + busy 锁无法释放）。
   * 这里登记一个回调，让 confirmDialog 在任意关闭方式下都能 resolve(false)。
   */
  let onModalExternalClose = null;

  function openModal({ title, body, footer = [], wide = false, onClose = null }) {
    $('#modalTitle').textContent = title;
    const bodyEl = $('#modalBody');
    bodyEl.innerHTML = '';
    if (typeof body === 'string') bodyEl.innerHTML = body;
    else bodyEl.appendChild(body);

    const footEl = $('#modalFoot');
    footEl.innerHTML = '';
    for (const b of footer) {
      const btn = document.createElement('button');
      btn.className = b.className || 'btn btn-quiet';
      btn.textContent = b.label;
      if (b.id) btn.id = b.id;
      btn.onclick = b.onClick;
      footEl.appendChild(btn);
    }
    $('#modal').classList.toggle('wide', wide);
    onModalExternalClose = onClose;
    $('#overlay').hidden = false;
  }

  function closeModal() {
    $('#overlay').hidden = true;
    $('#modalBody').innerHTML = '';
    $('#modalFoot').innerHTML = '';
    // 取出并清空回调：按钮路径自己 resolve 后会把这里置空，
    // 因此这里只有在「非按钮关闭」时才会真正触发一次。
    const cb = onModalExternalClose;
    onModalExternalClose = null;
    if (cb) cb();
  }

  function confirmDialog({ title, message, hint, confirmLabel = '确定', danger = false }) {
    return new Promise((resolve) => {
      // 幂等 resolve：后到的调用一律无效，避免「按钮 + 关闭」重复触发
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        onModalExternalClose = null;
        resolve(v);
      };
      const box = document.createElement('div');
      box.innerHTML =
        `<p class="confirm-msg">${esc(message)}</p>` +
        (hint ? `<p class="form-hint">${esc(hint)}</p>` : '');
      openModal({
        title,
        body: box,
        // ESC / 遮罩 / ✕ 一律视为取消：不写库，且让 await 正常返回
        onClose: () => done(false),
        footer: [
          {
            label: '取消',
            className: 'btn btn-quiet',
            onClick: () => {
              done(false);
              closeModal();
            },
          },
          {
            label: confirmLabel,
            className: danger ? 'btn btn-danger' : 'btn btn-primary',
            onClick: () => {
              done(true);
              closeModal();
            },
          },
        ],
      });
    });
  }

  // ───────────────────────── 数据加载 ─────────────────────────

  async function loadDetail(name) {
    try {
      return await call(api.profile(name));
    } catch (err) {
      state.detail = null;
      toast('err', `读取源「${name}」失败`, err.hint || err.message);
      return null;
    }
  }

  async function reload(preselect) {
    const ov = await call(api.overview());
    state.overview = ov;

    let target = preselect || state.detail?.name || null;
    if (!target) {
      const active = ov.profiles.find((p) => p.active);
      target = active?.name ?? ov.profiles[0]?.name ?? null;
    }
    if (target && !ov.profiles.some((p) => p.name === target)) target = null;

    state.detail = target ? await loadDetail(target) : null;
    renderAll();
  }

  /** 包一层忙碌锁，避免连点重复执行 */
  async function guarded(fn) {
    if (state.busy) return;
    state.busy = true;
    document.body.classList.add('is-busy');
    try {
      await fn();
    } catch (err) {
      reportError(err);
    } finally {
      state.busy = false;
      document.body.classList.remove('is-busy');
    }
  }

  // ───────────────────────── 渲染：侧栏 ─────────────────────────

  function renderSidebar() {
    const o = state.overview;
    const activeProfile = o.profiles.find((p) => p.active);

    $('#currentName').textContent = o.state.active || '未设置';
    // 卡片左缘颜色随生效状态变化：一致=绿、改动/未匹配=黄、无源=灰
    const card = $('#currentCard');
    card.classList.toggle('is-drift', Boolean(activeProfile && !activeProfile.inSync));
    card.classList.toggle('is-empty', o.profiles.length === 0);
    if (!o.profiles.length) {
      $('#currentMeta').textContent = '还没有源';
    } else if (activeProfile) {
      const host = activeProfile.hosts[0] || '无地址';
      const sync = activeProfile.inSync ? '与源一致' : '磁盘已改动';
      $('#currentMeta').textContent = `${activeProfile.modelCount} 个模型 · ${host} · ${sync}`;
    } else {
      $('#currentMeta').textContent = '磁盘配置未匹配任何源';
    }

    $('#profileCount').textContent = String(o.profiles.length);
    $('#backupBadge').textContent = String(o.backupCount);

    const list = $('#profileList');
    list.innerHTML = '';
    if (!o.profiles.length) {
      list.innerHTML = '<div class="list-empty">暂无源</div>';
      renderBatchBar();
      return;
    }

    // 侧栏搜索：按源名 + 网关模糊过滤
    const kw = state.sidebarKeyword || '';
    const shown = kw
      ? o.profiles.filter((p) => fuzzyMatch(`${p.name} ${(p.hosts || []).join(' ')}`, kw))
      : o.profiles;
    $('#profileCount').textContent = kw
      ? `${shown.length}/${o.profiles.length}`
      : String(o.profiles.length);

    if (!shown.length) {
      list.innerHTML = `<div class="list-empty">没有匹配「${esc(kw)}」的源</div>`;
      renderBatchBar();
      return;
    }

    for (const p of shown) {
      const btn = document.createElement('button');
      const multi = state.selected.has(p.name);
      const isSwitching = state.switching === p.name;
      btn.className = `profile-item${state.detail?.name === p.name ? ' is-selected' : ''}${multi ? ' is-multi' : ''}${isSwitching ? ' is-switching' : ''}`;
      btn.dataset.name = p.name;
      btn.innerHTML =
        `<div class="pi-top">
           ${multi ? '<span class="multi-check">✓</span>' : ''}
           ${
             isSwitching
               ? '<span class="pi-spin" aria-hidden="true"></span>'
               : `<span class="dot${p.active ? ' active' : ''}"></span>`
           }
           <span class="pi-name">${esc(p.name)}</span>
           ${p.active ? '<span class="tag-live">生效中</span>' : ''}
           ${p.inSync ? '<span class="tag-sync">同步</span>' : ''}
         </div>
         <div class="pi-meta">${p.modelCount} 个模型 · ${esc(p.hosts.join(' / ') || '无地址')}</div>`;
      btn.onclick = (e) => {
        // Ctrl/Cmd 或 Shift 点击 → 多选
        if (e.ctrlKey || e.metaKey) {
          if (state.selected.has(p.name)) state.selected.delete(p.name);
          else state.selected.add(p.name);
          renderSidebar();
          return;
        }
        // 普通点击：清空多选，切到该源
        if (state.selected.size) {
          state.selected.clear();
          renderSidebar();
        }
        if (state.detail?.name === p.name) {
          // 已选中但不在「源」页：跳回去，让点击始终有可见反馈
          if (state.view !== 'sources') setView('sources');
          return;
        }
        void guarded(async () => {
          state.detail = await loadDetail(p.name);
          renderAll();
          if (state.view !== 'sources') setView('sources');
        });
      };
      list.appendChild(btn);
    }

    // 生效源变化时（本页切换 / CLI、托盘外部切换后轮询发现），把对应列表项滚进可视区
    const activeNow = o.profiles.find((p) => p.active)?.name || null;
    if (activeNow && activeNow !== state.lastActiveSeen) {
      state.lastActiveSeen = activeNow;
      const item = list.querySelector(`[data-name="${CSS.escape(activeNow)}"]`);
      item?.scrollIntoView({ block: 'nearest' });
    }

    renderBatchBar();
  }

  /** 批量操作栏：仅在多选时出现 */
  function renderBatchBar() {
    const bar = $('#batchBar');
    if (!bar) return;
    const n = state.selected.size;
    bar.hidden = n === 0;
    if (!n) return;
    bar.querySelector('#batchCount').textContent = `已选 ${n} 个源`;
  }

  // ───────────────────────── 渲染：源详情 ─────────────────────────

  function renderDetail() {
    const o = state.overview;
    const d = state.detail;
    const empty = o.profiles.length === 0;

    $('#emptyState').hidden = !empty;
    $('#detail').hidden = empty || !d;
    if (empty || !d) return;

    // 切换失败的内联提示：只在失败目标 == 当前查看的源时显示，点「重试」直接重切
    const errBox = $('#switchErr');
    const se = state.switchError;
    if (se && se.name === d.name) {
      errBox.hidden = false;
      errBox.innerHTML =
        `<span class="se-icon">!</span><div class="se-body"><b>切换到「${esc(d.name)}」失败</b>` +
        `<span>${esc(se.message)}</span></div>` +
        '<button class="btn btn-sm btn-quiet" id="seRetry">重试</button>';
      $('#seRetry', errBox).onclick = () => void doSwitch(d.name);
    } else {
      errBox.hidden = true;
      errBox.innerHTML = '';
    }

    $('#dName').textContent = d.name;
    $('#dDesc').textContent = d.description || '';
    $('#dDesc').hidden = !d.description;

    const badges = ['<span class="badge">源库快照</span>'];
    if (d.active) badges.push('<span class="badge accent">当前生效源</span>');
    if (d.inSync) badges.push('<span class="badge ok">与磁盘一致</span>');
    if (d.active && !d.inSync) badges.push('<span class="badge warn">磁盘内容已变</span>');
    if (!d.active) badges.push('<span class="badge">未启用</span>');
    $('#dBadges').innerHTML = badges.join('');

    const hosts = [...new Set(d.models.map((m) => m.host).filter((h) => h && h !== '-'))];
    $('#dMeta').innerHTML = [
      ['模型数量', `${d.models.length} 个`],
      ['网关', hosts.join(' / ') || '—'],
      ['创建时间', fmtTime(d.origin?.createdAt)],
      ['源文件', d.filePath.split(/[\\/]/).pop()],
    ]
      .map(
        ([k, v]) =>
          `<div class="meta-cell"><div class="k">${esc(k)}</div><div class="v" title="${esc(v)}">${esc(v)}</div></div>`,
      )
      .join('');

    $('#dModelCount').textContent = String(d.models.length);
    const switching = state.switching === d.name;
    $('#btnSwitch').disabled = Boolean(switching || (d.active && d.inSync));
    $('#btnSwitch').textContent = switching
      ? '切换中…'
      : d.active && d.inSync
        ? '已在此源'
        : d.active && !d.inSync
          ? '重新切换（覆盖磁盘改动）'
          : '切换到此源';

    const flags = [
      ['supportsToolCall', '工具调用'],
      ['supportsImages', '图像'],
      ['supportsReasoning', '推理'],
      ['useCustomProtocol', '自定义协议'],
    ];

    $('#dModels').innerHTML = d.models.length
      ? d.models
          .map((m, i) => {
        // 必须是 let：下面要往 chips 里继续追加协议提示。
        // 写成 const 会让第一个模型就抛「Assignment to constant variable」，
        // 整个模型列表渲染中断（界面只剩「模型 9」这个数字，卡片区全空）。
        let chips = flags
          .map(
            ([k, label]) =>
              `<span class="chip${m[k] ? ' on' : ''}">${label}${m[k] ? '' : ' 关'}</span>`,
          )
          .join('');
        if (m.onlyReasoning) chips += '<span class="chip on">仅推理</span>';
        // 协议声明：只用来告诉网关「该把什么协议转成什么协议」。
        // 没声明不等于不能用（不需要转换的照样直连透传），所以这里只是
        // 一条提示，不是错误标记——文案说清后果即可，别吓唬人。
        const proto = wireProtoOf(m);
        if (proto !== 'auto') {
          chips += `<span class="chip on">协议 ${esc(proto)}</span>`;
        } else if (m.sourceId) {
          // 跟随源：源上有标记就够，不算缺失
        } else {
          chips += `<span class="chip chip-warn" title="没有声明协议：不需要转换时直接透传（按客户端协议直试）；若该源实际是其它协议，可在「模型协议」里声明">协议：自动（未声明）</span>`;
        }
        const spec = [];
        if (m.maxInputTokens) spec.push(`上下文 ${fmtTokens(m.maxInputTokens)}`);
        if (m.maxOutputTokens) spec.push(`输出 ${fmtTokens(m.maxOutputTokens)}`);
        if (Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length) {
          spec.push(`思考强度 ${m.reasoningEfforts.join('/')}`);
        }
        return `<div class="model-card">
          <div class="mc-head">
            <span class="mc-name">${esc(m.name || m.id)}</span>
            ${m.name && m.name !== m.id ? `<span class="mc-id">${esc(m.id)}</span>` : ''}
            <span class="mc-vendor">${esc(m.vendor || '未标注')}</span>
            ${
              m.sourceId
                ? m.sourceMissing
                  ? `<span class="tag tag-warn" title="源 ${esc(m.sourceId)} 已不存在">绑定失效</span>`
                  : `<span class="tag tag-info" title="地址与 Key 由源「${esc(m.sourceLabel)}」统一提供">跟随源 ${esc(m.sourceLabel)}</span>`
                : ''
            }
          </div>
          <div class="mc-grid">
            <div class="field">
              <div class="k">接口地址</div>
              <div class="v" title="${esc(m.url)}">${esc(m.url || '—')}</div>
            </div>
            <div class="field">
              <div class="k">API Key</div>
              <div class="key-line">
                <span class="v" data-key="${i}">${esc(m.keyMasked || '未设置')}</span>
                ${
                  m.apiKey
                    ? `<button class="icon-btn" data-reveal="${i}" title="显示 / 隐藏">${eyeSvg()}</button>
                       <button class="icon-btn" data-copykey="${i}" title="复制">${copySvg()}</button>`
                    : ''
                }
              </div>
            </div>
          </div>
          <div class="chips">${chips}</div>
          ${spec.length ? `<div class="mc-spec">${spec.map((s) => `<span class="spec-item">${esc(s)}</span>`).join('')}</div>` : ''}
        </div>`;
      })
      .join('')
      : '<div class="model-empty">这个源还没有模型。点上方「编辑」→「获取模型」从网关拉取，或手工添加后再切换。</div>';

    // Key 显示切换
    $('#dModels').onclick = (e) => {
      if (d.models.length === 0) return;
      const reveal = e.target.closest('[data-reveal]');
      if (reveal) {
        const i = Number(reveal.dataset.reveal);
        const span = $(`[data-key="${i}"]`);
        const shown = span.dataset.shown === '1';
        span.textContent = shown ? d.models[i].keyMasked : d.models[i].apiKey;
        span.dataset.shown = shown ? '0' : '1';
        return;
      }
      const copy = e.target.closest('[data-copykey]');
      if (copy) {
        const i = Number(copy.dataset.copykey);
        void call(api.copy(d.models[i].apiKey)).then(() =>
          toast('ok', 'API Key 已复制到剪贴板'),
        );
      }
    };
  }

  function eyeSvg() {
    return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.6"/></svg>`;
  }

  function copySvg() {
    return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>`;
  }

  function renderAll() {
    renderBanner();
    renderEffective();
    renderTargetSwitcher();
    renderSidebar();
    renderDetail();
    // 目标感知：协议转换代理只服务于 WorkBuddy 的 models.json，
    // 非 WorkBuddy 目标（如 Codex）走网关转发（自带协议转换），按钮隐藏避免误导。
    const isWb = (state.overview?.target?.id || 'workbuddy') === 'workbuddy';
    const protocolBtn = $('#btnProtocol');
    if (protocolBtn) protocolBtn.style.display = isWb ? '' : 'none';
    $('#statusPath').textContent = `${state.overview.configRoot}`;
    $('#statusVersion').textContent = `v${state.overview.appVersion}`;
  }

  // ───────────────────── 目标工具切换器（WorkBuddy / Codex） ─────────────────────

  /** 目标工具列表缓存（切换后重新拉） */
  let targetListCache = null;

  function renderTargetSwitcher() {
    const o = state.overview;
    if (!o?.target) return;
    $('#targetName').textContent = o.target.name;
    const dot = $('#targetDot');
    // 未安装的工具用警示色提示
    dot.style.background = o.target.installed ? 'var(--ok)' : 'var(--warn)';
    dot.style.boxShadow = o.target.installed
      ? '0 0 0 3px var(--ok-soft)'
      : '0 0 0 3px var(--warn-soft)';
    // 标题上给出配置文件路径，鼠标悬停即可确认切的是哪个文件
    $('#targetBtn').title = `当前：${o.target.name}\n配置文件：${o.target.configPath}`;
  }

  async function openTargetMenu() {
    const menu = $('#targetMenu');
    const btn = $('#targetBtn');
    if (!menu.hidden) {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      return;
    }
    try {
      targetListCache = await call(api.targets());
    } catch (err) {
      toast('err', '读取目标工具失败', err.message);
      return;
    }
    menu.innerHTML = targetListCache.targets
      .map((t) => {
        const badge = t.installed ? '' : '<span class="target-item-badge">未安装</span>';
        return `
          <button class="target-item${t.current ? ' is-current' : ''}" role="option"
                  aria-selected="${t.current}" data-target="${esc(t.id)}">
            <span class="target-item-mark">${t.current ? '✓' : ''}</span>
            <span class="target-item-body">
              <span class="target-item-name">${esc(t.name)}${badge}</span>
              <span class="target-item-path">${esc(t.configPath)}</span>
            </span>
          </button>`;
      })
      .join('');
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    menu.querySelectorAll('[data-target]').forEach((el) => {
      el.addEventListener('click', () => {
        menu.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        if (el.dataset.target && el.dataset.target !== state.overview.target.current) {
          doSwitchTarget(el.dataset.target);
        }
      });
    });
  }

  /**
   * 目标切换的统一失效入口。
   *
   * 旧实现只清 `state.detail` 然后整页 reload，导致切目标后残留：
   *   - 多选集合里还留着上一个目标的源名（后续批量操作会作用到错误对象）
   *   - comboCache/seqCache 仍是旧目标的组合与调度（界面显示错目标的模型组）
   *   - 当前页还在用旧数据，直到用户手动刷新
   *
   * 分区原则（分级方案 §2.3）：
   *   T 目标态 → 全部清空，由 reload/activate 重读
   *   G 全局态 → **不清**，图片/网关/MCP 跨目标有效，重读纯属浪费
   *   page 态 → 保留当前页签与侧栏筛选，这是用户的操作上下文，不该被切目标重置
   *
   * 组合/调度的缓存变量声明在文件后段（组合页附近），这里通过
   * registerTargetCache 注册清理函数，避免依赖 let 的 TDZ 边界。
   */
  const targetCacheCleaners = [];

  /** 由各页面模块注册「切目标时必须失效」的缓存清理函数 */
  function registerTargetCache(cleaner) {
    targetCacheCleaners.push(cleaner);
  }

  function targetReset() {
    // T：目标态
    state.detail = null;
    state.backups = [];
    state.doctor = null;
    state.selected.clear();
    state.switchError = null;
    state.lastActiveSeen = null;
    state.sources = null; // 上游源是 G，但其中的协议判定含目标上下文，重读更稳妥
    for (const clean of targetCacheCleaners) {
      try {
        clean();
      } catch {
        /* 单个清理失败不应阻塞切目标 */
      }
    }
    // page/transient 不动：view、sidebarKeyword、busy、proxy 保持用户上下文
  }

  async function doSwitchTarget(id) {
    await guarded(async () => {
      const res = await call(api.switchTarget(id));
      toast('ok', `已切换到 ${res.name}`, res.configPath);
      // 目标变了 → 先统一失效目标态，再重载；当前页随后重新 activate
      targetReset();
      targetListCache = null; // 当前项变了，下拉菜单需重建
      await reload();
      await activateView(state.view, { keepGlobal: true });
    });
  }

  /**
   * 进入/重进某个页面，按页签拉取数据。
   *
   * @param opts.keepGlobal 切目标场景：跳过全局页（图片/上游源）的重读。
   *   它们的数据与目标无关，重读只会制造闪烁；页签切换时才需要读。
   */
  async function activateView(view, opts = {}) {
    const keep = opts.keepGlobal === true;
    if (view === 'backups') return void loadBackups();
    if (view === 'doctor') return void loadDoctor();
    if (view === 'combos') return void loadCombos();
    if (view === 'image') return keep ? undefined : void loadImage();
    if (view === 'upstream') return keep ? undefined : void loadSources();
    // sources/import 由 reload() 与 renderAll() 负责
  }

  /**
   * 渲染「当前生效」卡片。
   *
   * 它展示的是磁盘上 models.json 的真实状态（真正作用于 WorkBuddy 的配置），
   * 与下方「源详情」分开：源详情 = 源库里某份快照的内容；本卡 = 切换结果。
   * 状态判定：
   *   ok   → 与某个源完全一致（正常生效）
   *   warn → 有 active 指针但内容已被手动改动 / 内容匹配了别的源
   *   err  → models.json 缺失或解析失败
   */
  function renderEffective() {
    const card = $('#effectiveCard');
    if (!card) return;
    const o = state.overview;
    if (!o) return;
    card.hidden = false;

    let tone = 'ok';
    let title = '—';
    let desc = '';
    const activeName = o.state?.active || null;
    const activeProfile = o.profiles.find((p) => p.name === activeName && p.inSync);
    const anySyncProfile = o.profiles.find((p) => p.inSync);
    // 文案跟着目标工具走：WorkBuddy 说 models.json，Codex 说 config.toml
    const cfgName = o.target?.id === 'workbuddy' ? 'models.json' : (o.target?.name || '配置');
    // Codex 只记录「当前选中的那一个模型」，磁盘模型数没有全量意义
    const diskCountText = o.target?.id === 'workbuddy'
      ? `当前磁盘 ${o.currentModels.length} 个模型`
      : `当前选中「${(o.currentModels?.[0]?.id) || '—'}」`;

    if (o.currentError) {
      tone = 'err';
      title = `${cfgName} 解析失败`;
      desc = `${o.currentError} · 切换任意源会覆盖这个文件（覆盖前自动备份）`;
    } else if (!o.hasModels || o.currentModels === null) {
      tone = 'err';
      title = '磁盘上还没有生效的模型配置';
      desc = `${cfgName} 不存在或为空，点任意源里的「切换到此源」生成它`;
    } else if (activeName && activeProfile) {
      tone = 'ok';
      title = `已生效：「${activeName}」`;
      desc = o.target?.id === 'workbuddy'
        ? `写入 ${o.currentModels.length} 个模型 · 与源库内容一致`
        : `当前选中「${(o.currentModels?.[0]?.id) || '—'}」 · 属于「${activeName}」的模型清单`;
    } else if (activeName && anySyncProfile && anySyncProfile.name !== activeName) {
      tone = 'warn';
      title = `内容与源「${anySyncProfile.name}」一致，但指针记录的是「${activeName}」`;
      desc = '重新切换一次即可对齐；不影响实际使用';
    } else if (activeName) {
      tone = 'warn';
      title = `「${activeName}」生效后，${cfgName} 又被改过`;
      desc = `${diskCountText}，与源库内容不一致；重新切换可恢复`;
    } else if (anySyncProfile) {
      tone = 'warn';
      title = `内容与源「${anySyncProfile.name}」一致，但不是通过本工具切换的`;
      desc = `${diskCountText} · 在源列表选中它可查看详情`;
    } else {
      tone = 'warn';
      title = '未匹配任何源';
      desc = `${diskCountText}，不是源库中任何一份快照；可点「保存当前配置」把它存为源`;
    }

    const toneText = { ok: '生效中', warn: '待确认', err: '异常' };
    const when = o.state?.updatedAt ? fmtTime(o.state.updatedAt) : null;
    card.innerHTML =
      `<div class="eff-head">
         <span class="eff-label">当前生效</span>
         <span class="eff-tone ${tone}"><span class="eff-dot"></span>${toneText[tone]}</span>
         ${when ? `<span class="eff-time">上次切换 ${esc(when)}</span>` : ''}
       </div>
       <div class="eff-title">${esc(title)}</div>
       <div class="eff-desc">${esc(desc)}</div>`;
  }

  /** 磁盘上的 models.json 读不出来时，在主区域顶部说明清楚 */
  function renderBanner() {
    const el = $('#errBanner');
    const err = state.overview?.currentError;
    if (!err) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = `<span>⚠</span><span><b>读取 models.json 失败</b>：${esc(err)}<br />切换任意源会覆盖这个文件（覆盖前会自动备份）。</span>`;
  }

  // ───────────────────────── 渲染：备份 ─────────────────────────

  async function loadBackups() {
    try {
      state.backups = await call(api.backups());
      renderBackups();
    } catch (err) {
      reportError(err);
    }
    // 顺带同步自动备份开关（设置可能存在备份页之外被改）
    try {
      const s = await call(api.settings());
      const toggle = $('#autoBackupToggle');
      if (toggle) toggle.checked = !!s.autoBackup;
    } catch {
      /* 设置读取失败不影响备份列表 */
    }
  }

  function renderBackups() {
    const box = $('#backupList');
    if (!state.backups.length) {
      box.innerHTML =
        '<div class="check-row"><div class="check-body"><div class="check-name">还没有备份</div>' +
        '<div class="check-detail">点右上角「立即备份」保存一份当前配置；开启「切换时自动备份」后每次切换也会自动留档。</div></div></div>';
      return;
    }
    const kindLabel = {
      switch: '切换前',
      manual: '手动备份',
      restore: '还原前',
      deleted: '已删除的源',
      other: '其它',
    };
    box.innerHTML = state.backups
      .map(
        (b) => `<div class="row-card">
          <div class="rc-main">
            <div class="rc-title" title="${esc(b.file)}">${esc(b.file)}</div>
            <div class="rc-sub">${esc(kindLabel[b.kind] || '其它')} · ${esc(fmtTime(b.mtime))} · ${sizeText(b.size)}</div>
          </div>
          <div class="mc-actions">
            <button class="btn btn-quiet btn-sm" data-restore="${esc(b.file)}">还原</button>
            <button class="btn btn-danger-quiet btn-sm" data-delbackup="${esc(b.file)}">删除</button>
          </div>
        </div>`,
      )
      .join('');
    box.onclick = (e) => {
      const restoreBtn = e.target.closest('[data-restore]');
      if (restoreBtn) void doRestore(restoreBtn.dataset.restore);
      const delBtn = e.target.closest('[data-delbackup]');
      if (delBtn) void doDeleteBackup(delBtn.dataset.delbackup);
    };
  }

  async function doDeleteBackup(file) {
    const okToGo = await confirmDialog({
      title: '删除备份',
      message: `删除备份「${file}」？`,
      hint: `只删备份归档，不影响当前的 ${currentConfigName()} 与现有源。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!okToGo) return;
    await guarded(async () => {
      const r = await call(api.backupDelete(file));
      await loadBackups();
      await reload(state.detail?.name);
      toast('ok', `已删除备份 ${r.file}`);
    });
  }

  async function doRestore(file) {
    const okToGo = await confirmDialog({
      title: '还原备份',
      message: `用「${file}」覆盖当前 ${currentConfigName()}？`,
      hint: '还原前会再备份一次当前配置，可以再还原回来。',
      confirmLabel: '还原',
    });
    if (!okToGo) return;
    await guarded(async () => {
      const r = await call(api.restore(file));
      await reload(r.active);
      await loadBackups();
      toast(
        'ok',
        '已还原配置',
        r.active ? `当前源已回填为「${r.active}」` : '内容未匹配任何源，当前源指针已清空',
      );
    });
  }

  // ───────────────────────── 渲染：自检 ─────────────────────────

  async function loadDoctor() {
    try {
      state.doctor = await call(api.doctor());
      renderDoctor();
    } catch (err) {
      reportError(err);
    }
    // 网关状态卡在本页顶部：真实探活（图片页不再持有它）。
    // imageOverview 里带探活结果，缓存够新就直接画，否则补拉一次。
    if (imageCache) {
      renderGatewayCard();
    } else {
      try {
        imageCache = await call(api.imageOverview());
        renderGatewayCard();
      } catch {
        /* 探活失败时卡片保持「检查中…」，点「重新检测」可重试 */
      }
    }
  }

  function renderDoctor() {
    const r = state.doctor;
    if (!r) return;
    const mark = { ok: '✓', warn: '!', fail: '✕' };
    $('#doctorList').innerHTML = r.checks
      .map(
        (c) => `<div class="check-row">
          <div class="check-icon ${c.level}">${mark[c.level]}</div>
          <div class="check-body">
            <div class="check-name">${esc(c.name)}</div>
            <div class="check-detail">${esc(c.detail)}</div>
          </div>
        </div>`,
      )
      .join('');
    const fails = r.checks.filter((c) => c.level === 'fail').length;
    const warns = r.checks.filter((c) => c.level === 'warn').length;
    $('#doctorSub').textContent = r.ok
      ? warns
        ? `全部通过，${warns} 项提示`
        : '全部通过'
      : `${fails} 项异常，${warns} 项提示`;
  }

  // ───────────────────────── 动作：切换 ─────────────────────────

  async function doSwitch(name) {
    const o = state.overview;
    const target = o.profiles.find((p) => p.name === name);
    if (!target) return;
    if (target.active && target.inSync) {
      toast('info', `已经在「${name}」上了`);
      return;
    }

    const unmatched =
      o.currentModels !== null && o.profiles.length > 0 && !o.profiles.some((p) => p.inSync);
    if (unmatched) {
      const go = await confirmDialog({
        title: '磁盘上的配置与任何源都不一致',
        message: `当前 models.json 不是任何一个源的副本，切换到「${name}」会用源的配置覆盖它。`,
        hint: '覆盖前会自动备份，可在「备份」页还原。',
        confirmLabel: '继续切换',
      });
      if (!go) return;
    }

    // 模型数量过多提醒：不硬拦，但要让人知道会写入多少
    if (target.modelCount > 50) {
      const toolName = (state.overview?.target?.name) || 'WorkBuddy';
      const dest = toolName === 'Codex' ? 'config.toml' : 'models.json';
      const go = await confirmDialog({
        title: `这个源有 ${target.modelCount} 个模型`,
        message: `切换会把 ${target.modelCount} 个模型全部写入 ${dest}，${toolName} 的模型列表会被这份清单整体替换。`,
        hint: '如果只是想要少数几个模型，可以先在「编辑」里删掉不需要的，再切换。',
        confirmLabel: '仍然切换',
      });
      if (!go) return;
    }

    await guarded(async () => {
      state.switching = name;
      state.switchError = null;
      renderAll(); // 先进入加载态：按钮「切换中…」+ 侧栏对应源转圈
      try {
        const r = await call(api.switchTo(name));
        await reload(name); // 成功后自动选中并展示切换目标
        if (r.identical) {
          toast('info', `「${name}」已同步`, '内容一致，无需重启');
        } else {
          // 按当前目标工具措辞：WorkBuddy 重启生效；Codex 下次会话生效
          const toolName = (state.overview?.target?.name) || 'WorkBuddy';
          const rebootHint = toolName === 'Codex'
            ? `需重启 Codex 或新开会话才能生效`
            : `需重启 WorkBuddy 或新开对话才能生效`;
          toast(
            'ok',
            `已切换到「${name}」`,
            `写入 ${r.modelCount} 个模型${r.backup ? ` · 已备份原配置` : ''} · ${rebootHint}`,
          );
        }
        // 刷新托盘菜单（当前源变了）
        if (api.refreshTray) api.refreshTray();
      } catch (err) {
        // 失败：磁盘配置不动（switcher 内部已回滚），在详情页内联展示错误 + 重试
        state.switchError = { name, message: err?.hint ? `${err.message}（${err.hint}）` : String(err?.message || err) };
        renderAll();
        throw err; // 交给 guarded 统一 toast，保持错误可见
      } finally {
        state.switching = null;
        renderAll(); // 成功：刷新掉加载态；失败：保留错误条 + 恢复按钮可用
      }
    });
  }

  // ───────────────────────── 动作：删除 ─────────────────────────

  async function doDelete() {
    const d = state.detail;
    if (!d) return;
    const go = await confirmDialog({
      title: '删除源',
      message: `删除源「${d.name}」？`,
      hint: '源文件会被移到备份目录，之后仍可从「备份」页找回。当前 models.json 不会被修改。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!go) return;
    await guarded(async () => {
      const r = await call(api.remove(d.name));
      await reload();
      toast('ok', `已删除「${r.name}」`, r.keptCopy ? '源文件已保留在备份目录' : '');
    });
  }

  // ───────────────────────── 动作：导出 ─────────────────────────

  async function doExport() {
    const d = state.detail;
    if (!d) return;
    await guarded(async () => {
      const r = await call(api.exportProfile(d.name));
      if (!r) return;
      toast('ok', `已导出 ${r.modelCount} 个模型`, r.file);
    });
  }

  /** 批量删除选中的源 */
  async function batchDelete() {
    const names = [...state.selected];
    if (!names.length) return;
    const ok = await confirmDialog({
      title: '批量删除',
      message: `确定要删除 ${names.length} 个源吗？`,
      hint: names.join('、'),
      confirmLabel: '全部删除',
      danger: true,
    });
    if (!ok) return;
    await guarded(async () => {
      for (const name of names) {
        await call(api.remove(name));
      }
      state.selected.clear();
      await reload(null);
      toast('ok', `已删除 ${names.length} 个源`);
    });
  }

  /** 批量导出选中的源到一个文件夹 */
  async function batchExport() {
    const names = [...state.selected];
    if (!names.length) return;
    await guarded(async () => {
      // 逐个导出，文件名为 源名-models.json
      const dir = await call(api.pickExportDir());
      if (!dir) return;
      for (const name of names) {
        await call(api.exportProfileTo(name, dir));
      }
      toast('ok', `已导出 ${names.length} 个源`, dir);
    });
  }

  async function doImport() {
    await guarded(async () => {
      const file = await call(api.pickImportFile());
      if (!file) return;
      const baseName = file.split(/[\\/]/).pop().replace(/\.json$/i, '');
      openModal({
        title: '导入模型配置',
        body: (() => {
          const box = document.createElement('div');
          box.innerHTML =
            `<p class="confirm-msg">导入文件 <b>${esc(baseName)}</b></p>` +
            `<div class="form-row" style="margin-top:8px"><label class="form-label">源名称</label>` +
            `<input class="input" id="impName" value="${esc(baseName)}" maxlength="64" /></div>`;
          return box;
        })(),
        footer: [
          { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
          {
            label: '导入',
            className: 'btn btn-primary',
            onClick: () => {
              const name = $('#impName')?.value.trim();
              if (!name) { toast('err', '请填写源名称'); return; }
              void (async () => {
                await guarded(async () => {
                  const r = await call(api.importAs(file, name));
                  closeModal();
                  await reload(r.name);
                  toast('ok', `已导入「${r.name}」`, `${r.modelCount} 个模型`);
                });
              })();
            },
          },
        ],
      });
    });
  }

  /** 重命名当前源 */
  function openRenameModal() {
    const d = state.detail;
    if (!d) return;
    const box = document.createElement('div');
    box.innerHTML =
      `<div class="form-row"><label class="form-label">新名称</label>` +
      `<input class="input" id="rnName" value="${esc(d.name)}" maxlength="64" /></div>`;
    openModal({
      title: '重命名源',
      body: box,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '保存',
          className: 'btn btn-primary',
          onClick: () => {
            const name = $('#rnName')?.value.trim();
            if (!name) { toast('err', '请填写名称'); return; }
            void (async () => {
              await guarded(async () => {
                const r = await call(api.rename(d.name, name));
                closeModal();
                await reload(r.to);
                toast('ok', `已重命名为「${r.to}」`);
              });
            })();
          },
        },
      ],
    });
    setTimeout(() => $('#rnName')?.focus(), 30);
  }

  /** Ctrl+F：聚焦侧栏搜索框（如果有的话），否则选第一个源 */
  function focusSidebarSearch() {
    const search = $('#sidebarSearch');
    if (search) { search.focus(); search.select(); return; }
    const first = document.querySelector('.profile-item');
    if (first) first.click();
  }

  /** 源对比 diff：选另一个源，显示模型差异 */
  function openDiffModal() {
    const d = state.detail;
    if (!d) return;
    const others = state.overview.profiles.filter((p) => p.name !== d.name);
    if (!others.length) {
      toast('err', '没有其他源可对比');
      return;
    }

    const box = document.createElement('div');
    box.innerHTML = `
      <div class="form-row">
        <label class="form-label">对比对象</label>
        <select class="input" id="diffSel">
          ${others.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}（${p.modelCount} 个模型）</option>`).join('')}
        </select>
      </div>
      <div id="diffResult"></div>`;

    const sel = box.querySelector('#diffSel');
    const result = box.querySelector('#diffResult');

    async function render() {
      const otherName = sel.value;
      const other = await loadDetail(otherName);
      if (!other) return;
      const a = new Map(d.models.map((m) => [m.id, m]));
      const b = new Map(other.models.map((m) => [m.id, m]));
      const allIds = [...new Set([...a.keys(), ...b.keys()])].sort();

      const added = [];
      const removed = [];
      const changed = [];
      const same = [];
      for (const id of allIds) {
        const ma = a.get(id);
        const mb = b.get(id);
        if (ma && !mb) removed.push(id);
        else if (!ma && mb) added.push(id);
        else if (ma && mb) {
          const fields = ['url', 'apiKey', 'vendor', 'supportsToolCall', 'supportsImages', 'supportsReasoning'];
          const diff = fields.filter((f) => String(ma[f]) !== String(mb[f]));
          if (diff.length) changed.push({ id, fields: diff, a: ma, b: mb });
          else same.push(id);
        }
      }

      const parts = [];
      if (added.length) parts.push(`<div class="diff-section diff-add">
        <h3>仅在「${esc(other.name)}」中有（+${added.length}）</h3>
        ${added.map((id) => `<div class="diff-row add"><span class="diff-id">${esc(id)}</span></div>`).join('')}
      </div>`);
      if (removed.length) parts.push(`<div class="diff-section diff-rem">
        <h3>仅在「${esc(d.name)}」中有（-${removed.length}）</h3>
        ${removed.map((id) => `<div class="diff-row rem"><span class="diff-id">${esc(id)}</span></div>`).join('')}
      </div>`);
      if (changed.length) parts.push(`<div class="diff-section diff-chg">
        <h3>两侧都有但字段不同（${changed.length}）</h3>
        ${changed.map((c) => `<div class="diff-row chg">
          <span class="diff-id">${esc(c.id)}</span>
          <span class="diff-fields">${c.fields.map((f) => esc(f)).join('、')}</span>
        </div>`).join('')}
      </div>`);
      if (same.length) parts.push(`<div class="diff-section diff-same">
        <h3>完全相同（${same.length}）</h3>
        <div class="diff-hint">${same.length} 个模型在两个源中配置一致</div>
      </div>`);
      if (!parts.length) parts.push('<div class="diff-hint">两个源完全相同</div>');

      result.innerHTML = parts.join('');
    }

    sel.onchange = () => void render();
    void render();

    openModal({
      title: `对比：${d.name} ⇄ ?`,
      body: box,
      wide: true,
      footer: [{ label: '关闭', className: 'btn btn-quiet', onClick: closeModal }],
    });
  }

  // ───────────────────────── 模型编辑组件 ─────────────────────────

  const FLAGS = [
    ['supportsToolCall', '工具调用'],
    ['supportsImages', '图像'],
    ['supportsReasoning', '推理'],
    ['useCustomProtocol', '自定义协议'],
    ['onlyReasoning', '仅推理'],
  ];

  function blankModel() {
    return {
      id: '',
      name: '',
      vendor: 'Custom',
      url: '',
      host: '',
      apiKey: '',
      keyMasked: '',
      supportsToolCall: true,
      supportsImages: false,
      supportsReasoning: false,
      useCustomProtocol: false,
      onlyReasoning: false,
      maxInputTokens: null,
      maxOutputTokens: null,
      reasoningEfforts: null,
      extra: {},
    };
  }

  function modelBlock(m, i) {
    const flags = FLAGS.map(
      ([k, label]) => `<label class="switch-line">
        <input type="checkbox" data-i="${i}" data-f="${k}" ${m[k] ? 'checked' : ''} />${label}
      </label>`,
    ).join('');
    const tokVal = (v) => (v == null ? '' : String(v));
    return `<div class="editor-block" draggable="true" data-idx="${i}">
      <div class="eb-head">
        <span class="eb-drag" title="拖拽排序">⣿</span>
        <span class="eb-num">${i + 1}</span>
        <span class="eb-title">模型</span>
        <span class="eb-id-hint">${esc(m.id || '未填写')}</span>
        <button class="btn btn-danger-quiet btn-sm" data-del="${i}">移除</button>
      </div>

      <div class="eb-group">
        <div class="eb-group-head">标识</div>
        <div class="grid-2">
          <div class="form-row">
            <label class="form-label">id<span class="req">*</span></label>
            <input class="input mono" data-i="${i}" data-f="id" value="${esc(m.id)}" placeholder="deepseek-flash" />
          </div>
          <div class="form-row">
            <label class="form-label">显示名称</label>
            <input class="input" data-i="${i}" data-f="name" value="${esc(m.name)}" placeholder="留空则用 id" />
          </div>
        </div>
      </div>

      <div class="eb-group">
        <div class="eb-group-head">连接</div>
        <div class="form-row">
          <label class="form-label">接口地址<span class="req">*</span></label>
          <input class="input mono" data-i="${i}" data-f="url" value="${esc(m.url)}"
            placeholder="https://api.example.com/v1/chat/completions" />
        </div>
        <div class="grid-2">
          <div class="form-row">
            <label class="form-label">API Key</label>
            <input class="input mono" type="password" data-i="${i}" data-f="apiKey" value="${esc(m.apiKey)}" placeholder="sk-..." />
          </div>
          <div class="form-row">
            <label class="form-label">供应商</label>
            <input class="input" data-i="${i}" data-f="vendor" value="${esc(m.vendor)}" placeholder="Custom" />
          </div>
        </div>
      </div>

      <div class="eb-group">
        <div class="eb-group-head">限制与协议</div>
        <div class="grid-2">
          <div class="form-row">
            <label class="form-label">最大输入 tokens</label>
            <input class="input mono" type="number" min="0" step="1" data-i="${i}" data-f="maxInputTokens" value="${esc(tokVal(m.maxInputTokens))}" placeholder="如 131072，留空不写入" />
          </div>
          <div class="form-row">
            <label class="form-label">最大输出 tokens</label>
            <input class="input mono" type="number" min="0" step="1" data-i="${i}" data-f="maxOutputTokens" value="${esc(tokVal(m.maxOutputTokens))}" placeholder="如 32768，留空不写入" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-row">
            <label class="form-label">思考强度档位</label>
            <input class="input mono" data-i="${i}" data-f="reasoningEfforts" value="${esc(Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts.join(',') : '')}" placeholder="如 low,medium,high（逗号分隔）" />
          </div>
          <div class="form-row">
            <label class="form-label">协议</label>
            <select class="input" data-i="${i}" data-f="wireProtocol">
              ${WIRE_PROTOCOLS.map(([v, label]) =>
                `<option value="${v}" ${wireProtoOf(m) === v ? 'selected' : ''}>${label}</option>`,
              ).join('')}
            </select>
          </div>
        </div>
        <div class="hint-text">协议声明上游原生协议；选「跟随源 / 自动」时按所属源的标记判定。</div>
      </div>

      <div class="eb-group eb-group-flags">
        <div class="eb-group-head">能力开关</div>
        <div class="checks">${flags}</div>
      </div>
    </div>`;
  }

  /**
   * 模型的协议声明（存放在 extra 里：ModelView 没有 wireProtocol 字段，
   * 未知字段统一进 extra 透传）。'auto' 与缺省同义。
   */
  function wireProtoOf(m) {
    const v = m?.extra?.wireProtocol;
    return typeof v === 'string' && v ? v : 'auto';
  }

  /**
   * 可选的协议声明（与网关 egress 的 wireProtocol 取值一致）。
   *
   * `unsupported: true` 标记「枚举里有、但网关没有对应转换器」的协议。
   * 当前只有 gemini：`translate/install.ts` 只注册了 chat/responses/anthropic
   * 三者的两两互转，没有任何 gemini 边 —— 把它列进可选却不说明，用户选中后
   * 请求会直接判 blocked（表现为「这个后端用不了」，但看不出是协议没实现）。
   */
  const WIRE_PROTOCOLS = [
    ['auto', '跟随源 / 自动'],
    ['chat', 'chat（OpenAI Chat）'],
    ['responses', 'responses（OpenAI Responses）'],
    ['anthropic', 'anthropic（Claude Messages）'],
    ['gemini', 'gemini（暂不支持转换）', true],
  ];

  /** 协议中文名（含不支持标注），UI 各处统一用它 */
  const PROTO_SHORT = {
    chat: 'chat',
    responses: 'responses',
    anthropic: 'anthropic',
    gemini: 'gemini（暂不支持）',
  };
  /** 该协议是否有网关转换能力：没有就只能直连透传，选中会导致后端不可用 */
  const PROTO_UNSUPPORTED = { gemini: true };
  const isProtoUnsupported = (p) => PROTO_UNSUPPORTED[p] === true;

  function buildEditor(initial) {
    const list = initial.map((m) => ({ ...blankModel(), ...m, extra: { ...(m.extra || {}) } }));
    const wrap = document.createElement('div');

    function draw() {
      wrap.innerHTML =
        list.map((m, i) => modelBlock(m, i)).join('') +
        `<button class="btn btn-quiet btn-sm editor-add" data-add>＋ 添加模型</button>`;
    }
    draw();

    // ── 拖拽排序：拖动一个 block 放到另一个 block 上方，交换位置 ──
    let dragIdx = null;
    wrap.addEventListener('dragstart', (e) => {
      const block = e.target.closest('.editor-block');
      if (!block) return;
      dragIdx = Number(block.dataset.idx);
      block.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    wrap.addEventListener('dragend', () => {
      wrap.querySelectorAll('.editor-block.dragging').forEach((b) => b.classList.remove('dragging'));
      wrap.querySelectorAll('.editor-block.drag-over').forEach((b) => b.classList.remove('drag-over'));
      dragIdx = null;
    });
    wrap.addEventListener('dragover', (e) => {
      if (dragIdx === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const block = e.target.closest('.editor-block');
      if (!block) return;
      const overIdx = Number(block.dataset.idx);
      if (overIdx === dragIdx) return;
      wrap.querySelectorAll('.editor-block.drag-over').forEach((b) => b.classList.remove('drag-over'));
      block.classList.add('drag-over');
    });
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      if (dragIdx === null) return;
      const block = e.target.closest('.editor-block');
      if (!block) return;
      const overIdx = Number(block.dataset.idx);
      if (overIdx === dragIdx) return;
      // 把拖动的项移到目标位置
      const item = list.splice(dragIdx, 1)[0];
      list.splice(overIdx, 0, item);
      draw();
    });

    wrap.addEventListener('input', onFieldChange);
    // select 在部分场景只派发 change 不派发 input，两个都接住（幂等赋值）
    wrap.addEventListener('change', (e) => {
      if (e.target?.tagName === 'SELECT') onFieldChange(e);
    });

    function onFieldChange(e) {
      const t = e.target;
      const i = Number(t.dataset.i);
      const f = t.dataset.f;
      if (!Number.isInteger(i) || !f) return;
      if (t.type === 'checkbox') {
        list[i][f] = t.checked;
        return;
      }
      if (f === 'maxInputTokens' || f === 'maxOutputTokens') {
        const v = t.value.trim();
        list[i][f] = v === '' ? null : Number(v);
        return;
      }
      if (f === 'reasoningEfforts') {
        const v = t.value.trim();
        list[i][f] = v === '' ? null : v.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
        return;
      }
      if (f === 'wireProtocol') {
        // 协议声明放进 extra（ModelView 无此字段，未知字段统一走 extra 透传）。
        // 'auto' = 不声明，直接删掉该键，保持配置文件干净。
        const v = t.value;
        const extra = { ...(list[i].extra || {}) };
        if (v && v !== 'auto') extra.wireProtocol = v;
        else delete extra.wireProtocol;
        list[i].extra = extra;
        return;
      }
      list[i][f] = t.value;
    }


    wrap.addEventListener('click', (e) => {
      if (e.target.closest('[data-add]')) {
        list.push(blankModel());
        draw();
        const blocks = wrap.querySelectorAll('.editor-block');
        blocks[blocks.length - 1]?.scrollIntoView({ block: 'nearest' });
        return;
      }
      const del = e.target.closest('[data-del]');
      if (del) {
        if (list.length === 1) {
          toast('err', '至少要保留一个模型');
          return;
        }
        list.splice(Number(del.dataset.del), 1);
        draw();
      }
    });

    return {
      el: wrap,
      getModels: () => list,
      /** 追加若干模型（编辑源时从网关拉取用） */
      append: (models) => {
        for (const m of models) {
          list.push({ ...blankModel(), ...m, extra: { ...(m.extra || {}) } });
        }
        draw();
      },
    };
  }

  function validateModels(list) {
    if (!list.length) return '至少要有一个模型条目。';
    const ids = new Set();
    for (const m of list) {
      const id = (m.id || '').trim();
      if (!id) return '每个模型都要填 id。';
      if (ids.has(id)) return `模型 id 重复：「${id}」。`;
      ids.add(id);
      const url = (m.url || '').trim();
      if (!url) return `模型「${id}」缺少接口地址。`;
      if (!/^https?:\/\//i.test(url)) return `模型「${id}」的地址需以 http:// 或 https:// 开头。`;
    }
    return null;
  }

  // ───────────────────── 从网关获取模型的面板 ─────────────────────

  /**
   * 构建「获取模型 → 搜索 → 勾选（启用/禁用）→ 指定写入」的面板。
   * 只负责交互与展示，真正的网络请求走 IPC（主进程），URL 推导也在服务层完成。
   */
  /**
   * 构建拉取面板。
   * @param options.onSelectionChange 勾选数变化回调（编辑源的「追加」栏用它实时显示已选数）
   */
  function buildFetchPanel(options = {}) {
    const onSelectionChange = typeof options.onSelectionChange === 'function' ? options.onSelectionChange : null;
    const el = document.createElement('div');
    el.className = 'fetch-panel';
    // 左：连接信息（地址 / 密钥 / 供应商 / 能力默认值）；右：模型列表（搜索 + 勾选）
    el.innerHTML = `
      <div class="fetch-split">
        <div class="fetch-left">
          <div class="form-row">
            <label class="form-label">接口地址<span class="req">*</span></label>
            <input class="input mono" id="fmUrl" placeholder="https://网关地址/v1/chat/completions" spellcheck="false" />
          </div>
          <div class="form-row">
            <label class="form-label">API Key<span class="req">*</span></label>
            <div class="input-wrap">
              <input class="input mono" id="fmKey" type="password" placeholder="sk-..." spellcheck="false" />
              <button class="icon-btn in-input" id="fmEye" type="button" title="显示 / 隐藏密钥">${eyeSvg()}</button>
            </div>
          </div>
          <div class="form-row">
            <label class="form-label">供应商</label>
            <input class="input" id="fmVendor" placeholder="Custom" />
          </div>
          <div class="fetch-bar">
            <button class="btn btn-primary btn-sm" id="fmFetch" type="button">获取模型</button>
            <button class="btn btn-quiet btn-sm" id="fmUseCurrent" type="button">带入当前源</button>
          </div>
          <div class="fetch-status" id="fmStatus">填写地址与密钥后点「获取模型」</div>
          <div class="checks" id="fmFlags">
            <span class="flags-label">默认能力</span>
            <label class="switch-line"><input type="checkbox" data-flag="supportsToolCall" checked />工具调用</label>
            <label class="switch-line"><input type="checkbox" data-flag="supportsImages" />图像</label>
            <label class="switch-line"><input type="checkbox" data-flag="supportsReasoning" />推理</label>
          </div>
          <div class="checks" style="margin-top:6px">
            <label class="switch-line" title="按模型名自动推断推理/图像/仅推理/思考强度档位，识别错的可在编辑页手动改">
              <input type="checkbox" id="fmAuto" checked />自动识别能力（推理 / 图像 / 思考强度）
            </label>
          </div>
        </div>
        <div class="fetch-right">
          <div class="picker" id="fmPicker">
            <div class="picker-head">
              <input class="input" id="fmSearch" placeholder="搜索模型 id（空格分隔多个关键词）" spellcheck="false" />
              <div class="picker-bulk">
                <button class="btn btn-quiet btn-sm" data-sel="all" type="button">全选</button>
                <button class="btn btn-quiet btn-sm" data-sel="none" type="button">全不选</button>
                <button class="btn btn-quiet btn-sm" data-sel="invert" type="button">反选</button>
              </div>
              <span class="picker-count" id="fmCount">已选 0 / 0</span>
            </div>
            <div class="picker-list" id="fmList"><div class="pick-empty">点左侧「获取模型」拉取列表</div></div>
          </div>
        </div>
      </div>`;

    const q = (sel) => el.querySelector(sel);
    const urlEl = q('#fmUrl');
    const keyEl = q('#fmKey');
    const vendorEl = q('#fmVendor');
    const statusEl = q('#fmStatus');
    const listEl = q('#fmList');
    const countEl = q('#fmCount');
    const searchEl = q('#fmSearch');
    const fetchBtn = q('#fmFetch');

    let all = [];
    const chosen = new Set();
    let keyword = '';
    let touched = false;
    let endpoint = '';
    /** 自动识别出的能力（id → 能力摘要），列表行右侧预览用 */
    let abilities = {};

    const setStatus = (kind, text) => {
      statusEl.className = `fetch-status ${kind || ''}`;
      statusEl.textContent = text;
      if (kind !== 'ok') statusEl.title = '';
    };

    function updateCount() {
      const shown = keyword ? all.filter(matches).length : all.length;
      countEl.textContent = keyword
        ? `已选 ${chosen.size} / ${all.length}（筛出 ${shown}）`
        : `已选 ${chosen.size} / ${all.length}`;
      if (onSelectionChange) onSelectionChange(chosen.size, all.length);
    }

    function matches(m) {
      if (!keyword) return true;
      return fuzzyMatch(`${m.id} ${m.owner || ''}`, keyword);
    }

    function renderList() {
      if (!all.length) {
        listEl.innerHTML = '<div class="pick-empty">还没有获取到模型</div>';
        updateCount();
        return;
      }
      const rows = all.filter(matches);
      if (!rows.length) {
        listEl.innerHTML = `<div class="pick-empty">没有匹配「${esc(keyword)}」的模型</div>`;
        updateCount();
        return;
      }
      listEl.innerHTML = rows
        .map(
          (m) => {
            const a = abilities[m.id];
            const tags = [];
            if (a) {
              if (a.supportsReasoning) tags.push('推理');
              if (a.supportsImages) tags.push('图像');
              if (a.onlyReasoning) tags.push('仅推理');
              if (Array.isArray(a.reasoningEfforts) && a.reasoningEfforts.length) tags.push(a.reasoningEfforts.join('/'));
            }
            return `<label class="pick-row${chosen.has(m.id) ? ' on' : ''}" data-id="${esc(m.id)}">
            <input type="checkbox"${chosen.has(m.id) ? ' checked' : ''} />
            <span class="pr-id">${esc(m.id)}</span>
            ${m.owner ? `<span class="pr-owner">${esc(m.owner)}</span>` : ''}
            ${tags.length ? `<span class="pr-ability">${esc(tags.join(' · '))}</span>` : ''}
          </label>`;
          },
        )
        .join('');
      updateCount();
    }

    // 勾选 / 取消（启用 / 禁用）
    listEl.addEventListener('change', (e) => {
      const cb = e.target.closest('input[type="checkbox"]');
      if (!cb) return;
      const row = cb.closest('.pick-row');
      if (!row) return;
      const id = row.dataset.id;
      if (cb.checked) chosen.add(id);
      else chosen.delete(id);
      row.classList.toggle('on', cb.checked);
      updateCount();
    });

    searchEl.addEventListener('input', () => {
      keyword = searchEl.value.trim().toLowerCase();
      renderList();
    });

    el.querySelector('.picker-bulk').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sel]');
      if (!btn) return;
      const visible = all.filter(matches);
      if (btn.dataset.sel === 'all') visible.forEach((m) => chosen.add(m.id));
      if (btn.dataset.sel === 'none') visible.forEach((m) => chosen.delete(m.id));
      if (btn.dataset.sel === 'invert') {
        visible.forEach((m) => {
          if (chosen.has(m.id)) chosen.delete(m.id);
          else chosen.add(m.id);
        });
      }
      renderList();
    });

    q('#fmEye').addEventListener('click', () => {
      keyEl.type = keyEl.type === 'password' ? 'text' : 'password';
    });

    for (const node of [urlEl, keyEl]) {
      node.addEventListener('input', () => {
        touched = true;
      });
    }

    async function doFetch() {
      const url = urlEl.value.trim();
      const apiKey = keyEl.value.trim();
      if (!url) {
        setStatus('err', '请先填写接口地址');
        urlEl.focus();
        return;
      }
      if (!apiKey) {
        setStatus('err', '请先填写 API Key');
        keyEl.focus();
        return;
      }
      fetchBtn.disabled = true;
      listEl.innerHTML = '<div class="pick-empty">正在获取…</div>';
      setStatus('busy', '正在获取模型…');
      try {
        const r = await call(api.fetchModels({ url, apiKey, proxyUrl: state.proxy || undefined }));
        all = r.models;
        endpoint = r.endpoint;
        chosen.clear();
        all.forEach((m) => chosen.add(m.id));
        keyword = '';
        searchEl.value = '';
        // 自动识别能力并标注到列表行（识别开关关掉时不显示）
        try {
          const auto = q('#fmAuto');
          if (!auto || auto.checked) {
            abilities = await call(api.detectAbilities(all.map((m) => m.id)));
          } else {
            abilities = {};
          }
        } catch {
          abilities = {}; // 识别失败不影响拉取流程
        }
        renderList();
        setStatus('ok', `已获取 ${all.length} 个模型 · ${r.elapsedMs} ms`);
        statusEl.title = `端点：${r.endpoint}`;
        // 只聚焦不滚动，避免把上面的地址/密钥挤出可视区
        searchEl.focus({ preventScroll: true });
      } catch (err) {
        all = [];
        chosen.clear();
        listEl.innerHTML = '<div class="pick-empty">获取失败，见左侧提示</div>';
        updateCount();
        const msg = err instanceof ApiError ? err.message : String(err?.message || err);
        const hint = err instanceof ApiError && err.hint ? `\n${err.hint}` : '';
        setStatus('err', `${msg}${hint}`);
      } finally {
        fetchBtn.disabled = false;
      }
    }

    fetchBtn.addEventListener('click', () => void doFetch());
    urlEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        keyEl.focus();
      }
    });
    keyEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void doFetch();
      }
    });

    q('#fmUseCurrent').addEventListener('click', () => {
      void (async () => {
        try {
          const s = await call(api.suggestConnection(state.detail?.name));
          if (!s) {
            setStatus('err', '当前没有可复用的地址与密钥');
            return;
          }
          fill(s);
          setStatus('info', `已带入${s.from}的地址与密钥`);
        } catch (err) {
          reportError(err);
        }
      })();
    });

    function fill(s) {
      if (s.url && !urlEl.value.trim()) urlEl.value = s.url;
      if (s.apiKey && !keyEl.value.trim()) keyEl.value = s.apiKey;
      if (s.vendor && !touched) vendorEl.value = s.vendor;
      if (s.from) setStatus('info', `已带入${s.from}的地址与密钥`);
    }

    return {
      el,
      fill,
      isPristine: () => !touched && !all.length,
      fetchNow: doFetch,
      selectedIds: () => [...chosen],
      /** 在左侧状态条上显示一条错误提示（自动带入失败时用，别让面板静默空着） */
      error: (text) => setStatus('err', text),
      connection: () => ({
        url: urlEl.value.trim(),
        apiKey: keyEl.value.trim(),
        vendor: vendorEl.value.trim() || 'Custom',
      }),
      flags: () => {
        const out = {};
        el.querySelectorAll('[data-flag]').forEach((cb) => {
          out[cb.dataset.flag] = cb.checked;
        });
        return out;
      },
      /** 自动识别开关状态（默认开） */
      autoDetect: () => {
        const cb = el.querySelector('#fmAuto');
        return !cb || cb.checked;
      },
      summary: () => ({ total: all.length, selected: chosen.size, endpoint }),
    };
  }

  // ───────────────────────── 新建源 ─────────────────────────

  function openNewModal(mode = 'template') {
    const current = state.overview.currentModels || [];
    if (mode === 'snapshot' && current.length === 0) mode = 'fetch';

    const body = document.createElement('div');
    body.innerHTML = `
      <div class="seg">
        <button data-mode="template">从模板创建</button>
        <button data-mode="fetch">从网关获取</button>
        <button data-mode="snapshot">从当前配置复制</button>
        <button data-mode="manual">手工填写</button>
      </div>
      <div class="grid-2">
        <div class="form-row">
          <label class="form-label">源名称<span class="req">*</span></label>
          <input class="input" id="npName" placeholder="例如 work / 官方 / 备用网关" maxlength="64" />
        </div>
        <div class="form-row">
          <label class="form-label">描述（可选）</label>
          <input class="input" id="npDesc" placeholder="给自己看的备注" />
        </div>
      </div>
      <div id="npBody"></div>`;

    const seg = body.querySelector('.seg');
    const segButtons = [...seg.querySelectorAll('button')];
    const bodyHost = body.querySelector('#npBody');
    let editor = null;
    let fetchPanel = null;
    let templateState = null;

    let templateData = null;

    function paint(m) {
      segButtons.forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
      bodyHost.innerHTML = '';
      editor = null;
      fetchPanel = null;
      templateData = null;

      if (m === 'template') {
        const wrap = document.createElement('div');
        wrap.innerHTML = `
          <div class="template-bar">
            <select class="input" id="tplSelect"></select>
            <a class="tpl-key-link" id="tplKeyLink" href="#" target="_blank" hidden>获取 API Key ↗</a>
          </div>
          <div class="form-row">
            <label class="form-label">API Key<span class="req">*</span></label>
            <div class="input-wrap">
              <input class="input mono" id="tplKey" type="password" placeholder="sk-..." spellcheck="false" />
              <button class="icon-btn in-input" id="tplEye" type="button">${eyeSvg()}</button>
            </div>
          </div>
          <div class="fetch-bar">
            <button class="btn btn-primary btn-sm" id="tplFetch" type="button">获取模型列表</button>
            <span class="fetch-status" id="tplStatus">选择厂商后填入 API Key，点「获取模型」</span>
          </div>
          <div class="picker" id="tplPicker">
            <div class="picker-head">
              <input class="input" id="tplSearch" placeholder="搜索模型 id" spellcheck="false" />
              <div class="picker-bulk">
                <button class="btn btn-quiet btn-sm" data-sel="all" type="button">全选</button>
                <button class="btn btn-quiet btn-sm" data-sel="none" type="button">全不选</button>
                <button class="btn btn-quiet btn-sm" data-sel="invert" type="button">反选</button>
              </div>
              <span class="picker-count" id="tplCount">已选 0 / 0</span>
            </div>
            <div class="picker-list" id="tplList"><div class="pick-empty">选择厂商后获取模型列表</div></div>
          </div>`;

        bodyHost.appendChild(wrap);

        const selEl = wrap.querySelector('#tplSelect');
        const keyEl = wrap.querySelector('#tplKey');
        const statusEl = wrap.querySelector('#tplStatus');
        const listEl = wrap.querySelector('#tplList');
        const countEl = wrap.querySelector('#tplCount');
        const searchEl = wrap.querySelector('#tplSearch');
        const fetchBtn = wrap.querySelector('#tplFetch');
        const keyLink = wrap.querySelector('#tplKeyLink');

        let all = [];
        const chosen = new Set();
        let keyword = '';
        let currentTpl = null;

        // 加载模板列表
        void (async () => {
          try {
            const list = await call(api.templates());
            templateData = list;
            selEl.innerHTML = '<option value="">— 选择厂商 —</option>' +
              list.map(t => `<option value="${esc(t.id)}">${esc(t.name)} — ${esc(t.description)}</option>`).join('');
          } catch (err) { reportError(err); }
        })();

        const setStatus = (kind, text) => {
          statusEl.className = 'fetch-status ' + (kind || '');
          statusEl.textContent = text;
        };

        function updateCount() {
          const shown = keyword ? all.filter(matches).length : all.length;
          countEl.textContent = keyword
            ? '已选 ' + chosen.size + ' / ' + all.length + '（筛出 ' + shown + '）'
            : '已选 ' + chosen.size + ' / ' + all.length;
        }

        function matches(m) {
          if (!keyword) return true;
          return fuzzyMatch(m.id + ' ' + (m.owner || ''), keyword);
        }

        function renderList() {
          if (!all.length) {
            listEl.innerHTML = '<div class="pick-empty">还没有获取到模型</div>';
            updateCount();
            return;
          }
          const rows = all.filter(matches);
          if (!rows.length) {
            listEl.innerHTML = '<div class="pick-empty">没有匹配「' + esc(keyword) + '」的模型</div>';
            updateCount();
            return;
          }
          listEl.innerHTML = rows.map(m =>
            '<label class="pick-row' + (chosen.has(m.id) ? ' on' : '') + '" data-id="' + esc(m.id) + '">' +
            '<input type="checkbox"' + (chosen.has(m.id) ? ' checked' : '') + ' />' +
            '<span class="pr-id">' + esc(m.id) + '</span>' +
            (m.owner ? '<span class="pr-owner">' + esc(m.owner) + '</span>' : '') +
            '</label>'
          ).join('');
          updateCount();
        }

        listEl.addEventListener('change', (e) => {
          const cb = e.target.closest('input[type="checkbox"]');
          if (!cb) return;
          const row = cb.closest('.pick-row');
          if (!row) return;
          const id = row.dataset.id;
          if (cb.checked) chosen.add(id); else chosen.delete(id);
          row.classList.toggle('on', cb.checked);
          updateCount();
        });

        searchEl.addEventListener('input', () => {
          keyword = searchEl.value.trim().toLowerCase();
          renderList();
        });

        wrap.querySelector('.picker-bulk').addEventListener('click', (e) => {
          const btn = e.target.closest('[data-sel]');
          if (!btn) return;
          const visible = all.filter(matches);
          if (btn.dataset.sel === 'all') visible.forEach(m => chosen.add(m.id));
          if (btn.dataset.sel === 'none') visible.forEach(m => chosen.delete(m.id));
          if (btn.dataset.sel === 'invert') visible.forEach(m => { if (chosen.has(m.id)) chosen.delete(m.id); else chosen.add(m.id); });
          renderList();
        });

        wrap.querySelector('#tplEye').addEventListener('click', () => {
          keyEl.type = keyEl.type === 'password' ? 'text' : 'password';
        });

        selEl.addEventListener('change', () => {
          const id = selEl.value;
          currentTpl = (templateData || []).find(t => t.id === id);
          if (!currentTpl) { keyLink.hidden = true; return; }
          keyLink.hidden = false;
          keyLink.href = currentTpl.keyUrl;
          keyLink.textContent = '获取 ' + currentTpl.name + ' API Key ↗';
          // 预填模板模型（静态列表）
          all = currentTpl.models.map(m => ({ id: m.id, owner: '' }));
          chosen.clear();
          all.forEach(m => chosen.add(m.id));
          keyword = '';
          searchEl.value = '';
          renderList();
          // 已停服务的厂商显示警告
          if (currentTpl.discontinued) {
            setStatus('err', '⚠ 该服务已停止，无法获取模型');
          } else {
            setStatus('info', '已预填 ' + all.length + ' 个常见模型，填入 Key 后可点「获取模型」刷新');
          }
        });

        async function doFetch() {
          if (!currentTpl) { setStatus('err', '请先选择厂商'); return; }
          const apiKey = keyEl.value.trim();
          if (!apiKey) { setStatus('err', '请先填写 API Key'); keyEl.focus(); return; }
          fetchBtn.disabled = true;
          listEl.innerHTML = '<div class="pick-empty">正在获取…</div>';
          setStatus('busy', '正在从 ' + currentTpl.name + ' 获取模型…');
          try {
            const r = await call(api.fetchModels({ url: currentTpl.baseUrl, apiKey, proxyUrl: state.proxy || undefined }));
            all = r.models;
            chosen.clear();
            all.forEach(m => chosen.add(m.id));
            keyword = '';
            searchEl.value = '';
            renderList();
            setStatus('ok', '已获取 ' + all.length + ' 个模型 · ' + r.elapsedMs + 'ms');
            searchEl.focus({ preventScroll: true });
          } catch (err) {
            all = [];
            chosen.clear();
            listEl.innerHTML = '<div class="pick-empty">获取失败，见上方提示</div>';
            updateCount();
            const msg = err instanceof ApiError ? err.message : String(err?.message || err);
            const hint = err instanceof ApiError && err.hint ? '\n' + err.hint : '';
            setStatus('err', msg + hint);
          } finally {
            fetchBtn.disabled = false;
          }
        }

        fetchBtn.addEventListener('click', () => void doFetch());
        keyEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); void doFetch(); }
        });

        // 把接口存到外层，save() 能取到
        templateState = {
          selectedIds: () => [...chosen],
          templateId: () => currentTpl?.id || '',
          apiKey: () => keyEl.value.trim(),
        };
        return;
      }

      if (m === 'fetch') {
        const panel = buildFetchPanel();
        fetchPanel = panel;
        bodyHost.appendChild(panel.el);
        // 自动带入当前源的地址与密钥，并立即拉一次模型列表
        void (async () => {
          try {
            const s = await call(api.suggestConnection(state.detail?.name));
            if (!s || fetchPanel !== panel) return;
            panel.fill(s);
            await panel.fetchNow();
          } catch {
            /* 复用失败就让用户手填，不打扰 */
          }
        })();
        return;
      }

      if (m === 'snapshot') {
        if (!current.length) {
          bodyHost.innerHTML =
            '<div class="form-hint">磁盘上还没有 models.json，请改用「从网关获取」或「手工填写」。</div>';
          return;
        }
        bodyHost.innerHTML =
          `<div class="form-hint" style="margin-bottom:8px">将复制磁盘上当前的 ${current.length} 个模型：</div>` +
          `<div class="preview-list">${current
            .map(
              (x) =>
                `<div class="preview-item"><span>${esc(x.name || x.id)}</span><span class="pi-id">${esc(x.id)}</span><span class="pi-host">${esc(x.host)}</span></div>`,
            )
            .join('')}</div>`;
        return;
      }

      editor = buildEditor([blankModel()]);
      bodyHost.appendChild(editor.el);
    }

    segButtons.forEach((b) => {
      b.onclick = () => paint(b.dataset.mode);
    });
    paint(mode);

    const nameInput = body.querySelector('#npName');
    setTimeout(() => nameInput.focus(), 30);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void save();
    });

    async function save() {
      const name = nameInput.value.trim();
      const desc = body.querySelector('#npDesc').value.trim();
      const activeMode = segButtons.find((b) => b.classList.contains('on')).dataset.mode;

      if (!name) {
        toast('err', '请填写源名称');
        nameInput.focus();
        return;
      }

      if (activeMode === 'manual' && editor) {
        const bad = validateModels(editor.getModels());
        if (bad) {
          toast('err', bad);
          return;
        }
      }

      if (activeMode === 'template') {
        if (!templateState) return;
        if (!templateState.templateId()) {
          toast('err', '请先选择厂商');
          return;
        }
        if (!templateState.apiKey()) {
          toast('err', '请填写 API Key');
          return;
        }
        if (!templateState.selectedIds().length) {
          toast('err', '请至少勾选一个模型');
          return;
        }
      }

      if (activeMode === 'fetch') {
        if (!fetchPanel) return;
        const conn = fetchPanel.connection();
        if (!conn.url) {
          toast('err', '请先填写接口地址');
          return;
        }
        if (!conn.apiKey) {
          toast('err', '请先填写 API Key');
          return;
        }
        if (!fetchPanel.selectedIds().length) {
          toast('err', '请至少勾选一个要写入的模型', '可以先点「获取模型」再取消不要的');
          return;
        }
      }

      await guarded(async () => {
        let r;
        if (activeMode === 'snapshot') {
          r = await call(api.createFromCurrent(name, desc || undefined));
        } else if (activeMode === 'manual') {
          r = await call(api.createManual({ name, description: desc, models: editor.getModels() }));
        } else if (activeMode === 'template') {
          const models = await call(
            api.composeFromTemplate(templateState.templateId(), templateState.apiKey(), templateState.selectedIds()),
          );
          r = await call(api.createManual({ name, description: desc, models }));
        } else {
          const conn = fetchPanel.connection();
          const models = await call(
            api.composeModels({
              url: conn.url,
              apiKey: conn.apiKey,
              vendor: conn.vendor,
              ids: fetchPanel.selectedIds(),
              flags: fetchPanel.flags(),
              autoDetect: fetchPanel.autoDetect(),
            }),
          );
          r = await call(api.createManual({ name, description: desc, models }));
        }
        closeModal();
        await reload(r.name);
        toast(
          'ok',
          `已创建源「${r.name}」`,
          activeMode === 'snapshot'
            ? `复制了 ${r.modelCount} 个模型，并设为当前源`
            : `${r.modelCount} 个模型，点「切换到此源」后生效`,
        );
      });
    }

    openModal({
      title: '新建源',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        { label: '创建', className: 'btn btn-primary', onClick: () => void save() },
      ],
    });
  }

  // ───────────────────────── 编辑源 ─────────────────────────

  function openEditModal() {
    const d = state.detail;
    if (!d) return;

    const body = document.createElement('div');
    body.innerHTML = `
      <div class="grid-2">
        <div class="form-row">
          <label class="form-label">源名称<span class="req">*</span></label>
          <input class="input" id="epName" value="${esc(d.name)}" maxlength="64" />
        </div>
        <div class="form-row">
          <label class="form-label">描述</label>
          <input class="input" id="epDesc" value="${esc(d.description)}" placeholder="可选" />
        </div>
      </div>
      <div class="edit-toolbar">
        <span class="form-hint">改动当前源会同时写入 models.json（写入前自动备份）。</span>
        <button class="btn btn-quiet btn-sm" id="epFetch" type="button">从网关追加模型</button>
      </div>`;

    const editor = buildEditor(d.models);
    body.appendChild(editor.el);

    // 「从网关追加模型」：复用新建源里的拉取面板，只取勾选的、且当前源里没有的。
    // 位置很关键：必须紧贴工具栏（模型列表上方）。之前挂在编辑器之后，
    // 7 个模型的源就有 2500px 高，面板展开在可视区外，看着像点了没反应。
    let appendPanel = null;
    const appendHost = document.createElement('div');
    appendHost.className = 'append-host';
    appendHost.hidden = true;
    editor.el.before(appendHost);

    /** 收起追加区，并把入口按钮恢复成未展开态 */
    function collapseAppend() {
      appendHost.hidden = true;
      appendHost.innerHTML = '';
      appendPanel = null;
      const btn = body.querySelector('#epFetch');
      if (btn) {
        btn.textContent = '从网关追加模型';
        btn.classList.remove('on');
        // 收起后回到工具栏位置，让用户看到模型列表（新追加的就在里面）
        requestAnimationFrame(() => btn.scrollIntoView({ block: 'nearest' }));
      }
    }

    body.querySelector('#epFetch').onclick = () => {
      const btn = body.querySelector('#epFetch');
      if (!appendHost.hidden) {
        collapseAppend();
        return;
      }
      btn.textContent = '收起';
      btn.classList.add('on');
      appendHost.hidden = false;
      appendHost.innerHTML = '';

      // 动作栏：勾选计数 + 明确的「追加到源」按钮。
      // 之前只能靠底部「保存」隐式并入，勾完看不出任何变化，像没反应。
      const bar = document.createElement('div');
      bar.className = 'append-bar';
      bar.innerHTML = `
        <span class="append-count" id="apCount">展开后会自动带入当前源的地址与密钥</span>
        <span class="append-actions">
          <button class="btn btn-quiet btn-sm" id="apClose" type="button">关闭</button>
          <button class="btn btn-primary btn-sm" id="apDo" type="button">追加到源</button>
        </span>`;
      appendHost.appendChild(bar);

      const countEl = bar.querySelector('#apCount');
      const doBtn = bar.querySelector('#apDo');

      const panel = buildFetchPanel({
        onSelectionChange: (sel, total) => {
          if (!total) {
            countEl.textContent = '还没有获取到模型';
            doBtn.disabled = true;
            return;
          }
          doBtn.disabled = sel === 0;
          countEl.textContent = `已勾选 ${sel} / ${total} 个模型`;
        },
      });
      appendPanel = panel;
      appendHost.appendChild(panel.el);
      doBtn.disabled = true;

      // 展开后立刻把面板滚进视野（弹窗内容可能很长，不滚等于没反应）
      requestAnimationFrame(() => appendHost.scrollIntoView({ block: 'nearest' }));

      bar.querySelector('#apClose').onclick = () => collapseAppend();
      doBtn.onclick = () => {
        void (async () => {
          doBtn.disabled = true;
          try {
            const r = await appendSelected();
            if (r.added) {
              toast(
                'ok',
                `已追加 ${r.added} 个模型`,
                r.skipped ? `${r.skipped} 个已存在，已跳过` : '记得点「保存」写入磁盘',
              );
            } else {
              toast('info', '勾选的模型都已在源里', '没有需要追加的内容');
            }
          } catch (err) {
            toast('err', err.message || String(err));
          } finally {
            if (appendPanel) doBtn.disabled = !appendPanel.selectedIds().length;
          }
        })();
      };

      // 带入当前源的连接信息并自动拉取
      void (async () => {
        try {
          const s = await call(api.suggestConnection(d.name));
          if (!s || (!s.url && !s.apiKey)) {
            panel.error('没能自动带入地址与密钥，请在左侧手工填写后点「获取模型」');
            return;
          }
          panel.fill(s);
          await panel.fetchNow();
        } catch (err) {
          const msg = err instanceof ApiError ? err.message : String(err?.message || err);
          panel.error(`自动带入失败：${msg}（可手工填写）`);
        }
        if (appendPanel === panel) {
          requestAnimationFrame(() => appendHost.scrollIntoView({ block: 'nearest' }));
        }
      })();
    };

    /** 把面板里勾选、且当前源还没有的模型追加进编辑器 */
    async function appendSelected() {
      if (!appendPanel) return { added: 0, skipped: 0 };
      const conn = appendPanel.connection();
      const ids = appendPanel.selectedIds();
      if (!conn.url) throw new Error('请先填写接口地址');
      if (!conn.apiKey) throw new Error('请先填写 API Key');
      if (!ids.length) throw new Error('请至少勾选一个模型');

      const existing = new Set(editor.getModels().map((m) => (m.id || '').trim()));
      const fresh = ids.filter((id) => !existing.has(id.trim()));
      if (!fresh.length) return { added: 0, skipped: ids.length };

      const models = await call(
        api.composeModels({
          url: conn.url,
          apiKey: conn.apiKey,
          vendor: conn.vendor,
          ids: fresh,
          flags: appendPanel.flags(),
          autoDetect: appendPanel.autoDetect(),
        }),
      );
      editor.append(models);
      collapseAppend();
      return { added: fresh.length, skipped: ids.length - fresh.length };
    }

    // 保存前若有展开的追加面板，先把它勾选的模型并进来
    async function save() {
      if (appendPanel && appendPanel.selectedIds().length) {
        try {
          const r = await appendSelected();
          if (r.added) toast('ok', `已追加 ${r.added} 个模型`, r.skipped ? `${r.skipped} 个已存在，已跳过` : '');
        } catch (err) {
          toast('err', err.message);
          return;
        }
      }
      await saveInner();
    }

    async function saveInner() {
      const name = body.querySelector('#epName').value.trim();
      const desc = body.querySelector('#epDesc').value.trim();
      if (!name) {
        toast('err', '请填写源名称');
        return;
      }
      const bad = validateModels(editor.getModels());
      if (bad) {
        toast('err', bad);
        return;
      }

      await guarded(async () => {
        let target = d.name;
        if (name.toLowerCase() !== d.name.toLowerCase()) {
          const r = await call(api.rename(d.name, name));
          target = r.to;
        }
        const r = await call(api.saveModels(target, editor.getModels(), desc));
        closeModal();
        await reload(target);
        toast(
          'ok',
          `已保存「${target}」`,
          r.synced ? '已同步写入 models.json' : `${r.modelCount} 个模型`,
        );
      });
    }

    openModal({
      title: '编辑源',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        { label: '保存', className: 'btn btn-primary', onClick: () => void save() },
      ],
    });
  }

  // ───────────────────────── 视图切换 ─────────────────────────

  // ───────────────────────── 导入与迁移 ─────────────────────────

  /** 把 ImportResult 渲染成结果卡片 */
  function renderImportResult(r, sourceLabel) {
    const box = $('#importResult');
    if (!box) return;
    if (!r) {
      box.innerHTML = '';
      return;
    }

    if (r.total === 0) {
      box.innerHTML = `<div class="check-row">
        <div class="check-icon warn">!</div>
        <div class="check-body">
          <div class="check-name">没找到可导入的数据</div>
          <div class="check-detail">${
            sourceLabel === 'sources.json'
              ? '旧版 sources.json 不存在，可能已经迁移过，或从来没用过旧版 CLI。'
              : 'CC Switch 数据库里没有可用的 provider（或缺少 URL / Key）。'
          }</div>
        </div>
      </div>`;
      return;
    }

    const chips = [];
    if (r.imported.length) chips.push(`<span class="badge ok">导入 ${r.imported.length}</span>`);
    if (r.skipped.length) chips.push(`<span class="badge">跳过 ${r.skipped.length}</span>`);
    if (r.failed.length) chips.push(`<span class="badge fail">失败 ${r.failed.length}</span>`);

    const detail = [];
    if (r.imported.length) {
      detail.push(`<div class="imp-line"><span class="imp-k ok">导入</span>${r.imported.map(esc).join('、')}</div>`);
    }
    if (r.skipped.length) {
      detail.push(
        `<div class="imp-line"><span class="imp-k">跳过</span>${r.skipped.map(esc).join('、')}<em class="dim">（同名源已存在，如需覆盖请勾选「覆盖同名」）</em></div>`,
      );
    }
    if (r.failed.length) {
      detail.push(
        `<div class="imp-line"><span class="imp-k fail">失败</span>${r.failed
          .map((f) => `${esc(f.name)}（${esc(f.reason)}）`)
          .join('、')}</div>`,
      );
    }

    box.innerHTML = `<div class="row-card imp-result">
      <div class="rc-main">
        <div class="rc-title">上次导入：共 ${r.total} 个 ${chips.join(' ')}</div>
        <div class="imp-detail">${detail.join('')}</div>
        ${
          r.imported.length
            ? '<div class="imp-hint">导入的源只带外部工具里记录的模型；模型数看着偏少的话，打开该源「编辑 → 获取模型」补全后再切换。</div>'
            : ''
        }
      </div>
    </div>`;
  }

  /** 迁移旧 sources.json */
  async function doMigrate() {
    await guarded(async () => {
      const r = await call(api.migrate(false));
      renderImportResult(r, 'sources.json');
      if (r.imported.length) {
        toast('ok', `已导入 ${r.imported.length} 个源`);
        await reload();
      } else if (r.total === 0) {
        toast('err', '没找到旧版 sources.json');
      } else {
        toast('ok', `没有新源（${r.skipped.length} 个已存在）`);
      }
    });
  }

  /** 打开 CC Switch 导入弹窗：先扫描，再勾选要导入的 provider */
  async function openCcsImport() {
    const sub = $('#ccsSub');
    await guarded(async () => {
      const data = await call(api.ccsList());
      const providers = data?.providers || [];
      if (sub) {
        sub.textContent = providers.length
          ? `找到 ${providers.length} 个 provider（${data.dbPath}）`
          : 'CC Switch 数据库不存在，或里面没有可用的 provider';
      }
      if (!providers.length) {
        toast('err', '没有可导入的 provider');
        return;
      }
      paintCcsModal(providers);
    });
  }

  const CCS_APP_LABEL = {
    claude: 'Claude Code',
    'claude-desktop': 'Claude Desktop',
    codex: 'Codex',
    gemini: 'Gemini',
    opencode: 'OpenCode',
  };

  function paintCcsModal(providers) {
    // 已存在的源，用来事先标记「同名」
    const existing = new Set((state.overview.profiles || []).map((p) => p.name.toLowerCase()));

    const groups = new Map();
    for (const p of providers) {
      if (!groups.has(p.appType)) groups.set(p.appType, []);
      groups.get(p.appType).push(p);
    }

    const body = document.createElement('div');
    body.innerHTML = `
      <div class="ccs-toolbar">
        <button class="btn btn-quiet btn-sm" id="ccsAll" type="button">全选</button>
        <button class="btn btn-quiet btn-sm" id="ccsNone" type="button">全不选</button>
        <label class="ccs-overwrite">
          <input type="checkbox" id="ccsOverwrite" /> 覆盖同名源
        </label>
        <span class="picker-count" id="ccsCount">已选 0 / ${providers.length}</span>
      </div>
      <div class="ccs-groups">
        ${[...groups.entries()]
          .map(
            ([appType, list]) => `
          <div class="ccs-group">
            <div class="ccs-group-head">
              <label>
                <input type="checkbox" data-group="${esc(appType)}" />
                <strong>${esc(CCS_APP_LABEL[appType] || appType)}</strong>
              </label>
              <span class="dim">${list.length} 个</span>
            </div>
            ${list
              .map(
                (p) => `<label class="ccs-row${existing.has(p.name.toLowerCase()) ? ' is-dup' : ''}">
                  <input type="checkbox" data-name="${esc(p.name)}" data-app="${esc(appType)}" />
                  <span class="ccs-name">${esc(p.name)}</span>
                  <span class="ccs-url" title="${esc(p.url)}">${esc(p.url)}</span>
                  ${p.apiFormat ? `<span class="ccs-fmt">${esc(p.apiFormat)}</span>` : ''}
                  ${existing.has(p.name.toLowerCase()) ? '<span class="tag-sync">已存在</span>' : ''}
                </label>`,
              )
              .join('')}
          </div>`,
          )
          .join('')}
      </div>`;

    const countEl = body.querySelector('#ccsCount');
    const boxes = () => [...body.querySelectorAll('input[data-name]')];
    const groupBoxes = () => [...body.querySelectorAll('input[data-group]')];

    function refreshCount() {
      const n = boxes().filter((b) => b.checked).length;
      countEl.textContent = `已选 ${n} / ${providers.length}`;
      // 组头三态
      for (const g of groupBoxes()) {
        const items = boxes().filter((b) => b.dataset.app === g.dataset.group);
        const on = items.filter((b) => b.checked).length;
        g.checked = on === items.length && on > 0;
        g.indeterminate = on > 0 && on < items.length;
      }
    }

    body.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('input[data-group]')) {
        const items = boxes().filter((b) => b.dataset.app === t.dataset.group);
        items.forEach((b) => (b.checked = t.checked));
      }
      refreshCount();
    });

    body.querySelector('#ccsAll').onclick = () => {
      boxes().forEach((b) => (b.checked = true));
      refreshCount();
    };
    body.querySelector('#ccsNone').onclick = () => {
      boxes().forEach((b) => (b.checked = false));
      refreshCount();
    };

    openModal({
      title: '从 CC Switch 导入',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '导入选中',
          className: 'btn btn-primary',
          id: 'ccsDo',
          onClick: () => {
            const names = boxes().filter((b) => b.checked).map((b) => b.dataset.name);
            if (!names.length) {
              toast('err', '先勾选要导入的源');
              return;
            }
            const overwrite = body.querySelector('#ccsOverwrite').checked;
            closeModal();
            void guarded(async () => {
              const r = await call(api.ccsImport(undefined, overwrite, names));
              renderImportResult(r, 'CC Switch');
              if (r.imported.length) {
                toast('ok', `已导入 ${r.imported.length} 个源`);
                await reload();
              } else {
                toast('ok', '没有导入任何源');
              }
            });
          },
        },
      ],
    });

    refreshCount();
  }

  /** 切换主区域视图 */
  function setView(view) {
    state.view = view;
    for (const v of ['sources', 'backups', 'combos', 'upstream', 'image', 'doctor', 'import']) {
      const el = $(`#view-${v}`);
      if (el) el.hidden = v !== view;
    }
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.view === view);
    });
    // 刷新规则只在 activateView 一处维护：切页签与切目标走同一条路径，
    // 避免「点页签会刷新、切目标不会」这类两套规则并存的老问题。
    void activateView(view);
  }

  // ───────────────────────── 上游源 ─────────────────────────

  const PROTO_LABEL = { chat: 'chat', responses: 'responses', anthropic: 'anthropic', gemini: 'gemini（暂不支持）' };

  async function loadSources() {
    const data = await call(api.sourcesOverview());
    state.sources = data;
    renderSources(data);
  }

  /** 展开/收起推导源（纯界面偏好，不落盘：它只影响这一屏怎么摆） */
  function toggleDerived() {
    state.showDerived = !state.showDerived;
    renderSources(state.sources);
  }

  function renderSources(d) {
    if (!d) return;
    const s = d.summary;

    // 概览卡片：总数 + 各协议可用源数
    const protoCards = ['chat', 'responses', 'anthropic', 'gemini']
      .map((p) => {
        const n = s.byProtocol[p] || 0;
        return `<div class="mini-card">
          <div class="mc-num">${n}</div>
          <div class="mc-label">${esc(PROTO_LABEL[p])}</div>
        </div>`;
      })
      .join('');
    $('#sourceSummaryCards').innerHTML = `<div class="mini-cards">
      <div class="mini-card">
        <div class="mc-num">${s.total}</div>
        <div class="mc-label">源总数（实名 ${s.named} · 推导 ${s.anonymous}）</div>
      </div>
      ${protoCards}
    </div>`;

    // 源列表：默认只列实名源。推导源是模型配置的投影，不是可管理的记录
    const named = d.sources.filter((x) => !x.anonymous);
    const derived = d.sources.filter((x) => x.anonymous);
    const visible = state.showDerived ? d.sources : named;

    // 开关按钮：数量始终显示，让用户知道「被折叠的有几个」
    const toggle = $('#btnToggleDerived');
    if (toggle) {
      const hasDerived = derived.length > 0;
      toggle.hidden = !hasDerived;
      toggle.textContent = `${state.showDerived ? '隐藏' : '显示'}推导源（${derived.length}）`;
      toggle.title = state.showDerived
        ? '收起推导源'
        : '推导源由模型的地址与 Key 反推而来，不在源库里：接管之后才能标协议、删除';
    }

    // 「全部接管」：这是把推导源一次清空的唯一入口，有推导源时才出现
    const adoptAll = $('#btnAdoptAll');
    if (adoptAll) {
      adoptAll.hidden = derived.length === 0;
      adoptAll.textContent = `全部接管（${derived.length}）`;
    }

    if (!visible.length) {
      // 空态要分清三件事：真的一个源都没有 / 只有推导源被折叠了 / 折叠后确实为空
      if (derived.length && !state.showDerived) {
        $('#sourceList').innerHTML = `<div class="empty-state">
          <div class="empty-icon">⇄</div>
          <h2>源库里还没有实名源</h2>
          <p>当前有 ${derived.length} 个「推导源」，它们是各模型自己的地址与 Key 汇总出来的，
             不在源库里 —— 所以标不了协议、也删不掉。</p>
          <p>点「全部接管」可以一次把它们变成真正可管理的源：建记录、把模型绑上去、写入协议。
             之后协议标一次全部生效，Key 改一处全部同步。</p>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
            <button class="btn btn-primary" id="btnAdoptAllInline">全部接管（${derived.length}）</button>
            <button class="btn btn-quiet" id="btnShowDerivedInline">先看看（${derived.length}）</button>
          </div>
        </div>`;
        const adoptInline = $('#btnAdoptAllInline');
        if (adoptInline) adoptInline.onclick = () => void doAdoptAll();
        const inline = $('#btnShowDerivedInline');
        if (inline) inline.onclick = () => toggleDerived();
        return;
      }
      $('#sourceList').innerHTML = `<div class="empty-state">
        <div class="empty-icon">⇄</div>
        <h2>还没有登记任何源</h2>
        <p>添加一个源（地址 + Key），系统会嗅探它支持哪些协议，之后各客户端就能按协议自动选用。</p>
      </div>`;
      return;
    }

    $('#sourceList').innerHTML = visible
      .map((src) => {
        const protoChips = src.protocols.length
          ? src.protocols.map((p) => `<span class="proto-chip is-on">${esc(p)}</span>`).join('')
          : `<span class="proto-chip">未标记</span>`;
        const modeChips = ['chat', 'responses', 'anthropic', 'gemini']
          .map((p) => {
            const m = src.modes[p] || '—';
            const cls = m === '原生' ? 'is-native' : m.startsWith('转换') ? 'is-conv' : m.includes('未标记') ? 'is-unknown' : 'is-blocked';
            return `<span class="mode-chip ${cls}" title="${esc(p)}">${esc(p)}: ${esc(m)}</span>`;
          })
          .join('');
        const keyLine = src.hasKey
          ? `<span class="src-key">Key ${esc(src.maskedKey)}</span>`
          : `<span class="src-key is-warn">未设置 Key</span>`;
        const deriveTag = src.anonymous ? `<span class="tag tag-quiet">推导</span>` : '';
        const staleTag = src.stale ? `<span class="tag tag-warn">协议待确认</span>` : '';
        const prefTag = src.preferredProtocol
          ? `<span class="tag tag-info">强制 ${esc(src.preferredProtocol)}</span>`
          : '';

        return `<div class="row-card src-card" data-id="${esc(src.id)}">
          <div class="rc-main">
            <div class="rc-title">
              ${esc(src.label)} ${deriveTag} ${staleTag} ${prefTag}
            </div>
            <div class="rc-sub">${esc(src.baseUrl)} · ${keyLine}</div>
            <div class="chip-row">${protoChips}</div>
            <div class="chip-row">${modeChips}</div>
          </div>
          <div class="rc-actions">
            <button class="btn btn-quiet btn-sm" data-act="sniff">嗅探</button>
            <button class="btn btn-quiet btn-sm" data-act="edit">编辑</button>
            <button class="btn btn-quiet btn-sm" data-act="protocol">协议</button>
            <button class="btn btn-quiet btn-sm" data-act="models" title="同一个源里各模型可能说不同协议：在这里逐个模型指定">模型协议</button>
            <button class="btn btn-quiet btn-sm" data-act="usage" title="哪些模型在用这个源">引用</button>
            ${
              // 推导源不在源库里（由模型配置现场反推），「删除」对它永远失败 ——
              // 换成「接管」：固化 + 把这个地址下的模型绑到新源上。
              // 只固化不绑定是没用的（模型没 sourceId 时协议根本不会被读到，
              // 删掉源之后下次刷新又冒出来），所以接管必须连绑定一起做。
              src.anonymous
                ? `<button class="btn btn-quiet btn-sm" data-act="promote" title="固化这条源，并把这个地址下的模型绑到它上面；之后协议标一次全部生效，也能删除">接管</button>`
                : `<button class="btn btn-quiet btn-sm btn-danger" data-act="remove">删除</button>`
            }
          </div>
        </div>`;
      })
      .join('');

    // 解绑后重新绑定（innerHTML 重建，旧监听自然失效）
    $('#sourceList').querySelectorAll('.src-card').forEach((card) => {
      const id = card.dataset.id;
      const src = d.sources.find((x) => x.id === id);
      card.querySelectorAll('[data-act]').forEach((btn) => {
        btn.onclick = () => {
          const act = btn.dataset.act;
          if (act === 'sniff') void doSniffSource(src);
          else if (act === 'edit') openSourceEditModal(src);
          else if (act === 'protocol') openProtocolModal(src);
          else if (act === 'models') void openModelProtocolsModal(src);
          else if (act === 'usage') void openSourceUsage(src);
          else if (act === 'promote') void doAdoptSource(src);
          else if (act === 'remove') void doRemoveSource(src);
        };
      });
    });
  }

  async function doSniffSource(src) {
    await guarded(async () => {
      const r = await call(api.sourceSniff(src.id));
      const lines = r.probes.map((p) => {
        const mark = p.verdict === 'supported' ? '✓' : p.verdict === 'unsupported' ? '✕' : '?';
        return `${mark} ${p.protocol}  ${p.detail}`;
      });
      // 推导源没有记录可存嗅探结果：现在会先自动接管（固化 + 绑定）再嗅探，
      // 所以结果确实落盘了 —— 必须告诉用户「这条源已经不在推导区了」，
      // 否则他刷新后找不到刚才那条卡片，会以为被删了。
      if (r.adopted) {
        lines.push('');
        lines.push('（已自动接管这条源：固化 + 绑定模型，嗅探结果已保存并生效）');
      }
      toast(
        r.supported.length ? 'ok' : 'info',
        r.supported.length ? `支持：${r.supported.join(' / ')}` : '无法判定协议',
        lines.join('\n'),
      );
      await loadSources();
    });
  }

  /**
   * 补全模型协议（按 URL 端点推断）。
   *
   * 先预览再落盘：推断依据只是 URL 字面量，用户应当先看一眼结论。
   * 只补「协议未知」的模型，已有声明的绝不覆盖（后端 applyProtocolFill
   * 落盘前会再确认一次）。
   *
   * 注意这不是「修复错误」——没声明协议的模型照样能切换（不需要转换时
   * 就是直连透传）。补声明是为了让网关明确知道「该把什么协议转成什么协议」，
   * 少靠 host 指纹猜。
   */
  async function openProtocolFillModal() {
    await guarded(async () => {
      const preview = await call(api.protocolFill(false));
      const cands = preview?.candidates ?? [];
      const skips = preview?.skipped ?? [];

      if (!cands.length) {
        toast(
          'info',
          skips.length ? '没有可自动补全的模型' : '所有模型都已有协议声明',
          skips.length
            ? `另有 ${skips.length} 个模型的 URL 看不出用哪个端点，需要在模型编辑里手动选「协议」。`
            : '',
        );
        return;
      }

      // 按目标分组：同一目标下的模型往往一起切换，分组看起来更清楚
      const groups = new Map();
      for (const c of cands) {
        const list = groups.get(c.targetId);
        if (list) list.push(c);
        else groups.set(c.targetId, [c]);
      }
      const rows = [...groups.entries()]
        .map(([targetId, list]) => {
          const lines = list
            .map(
              (c) =>
                `<div class="proto-line"><code>${esc(c.modelId)}</code>` +
                `<span class="proto-arrow">→</span><b>${esc(c.protocol)}</b>` +
                `<span class="proto-src">${esc(c.profileName)}</span></div>`,
            )
            .join('');
          return `<div class="proto-group"><div class="proto-group-head">${esc(targetId)} · ${list.length} 个</div>${lines}</div>`;
        })
        .join('');

      const box = document.createElement('div');
      box.innerHTML =
        `<p class="hint-text">协议声明的用途：告诉网关「把什么协议转成什么协议」。` +
        `不需要转换的请求本来就是直连透传，所以未声明的模型也能正常使用 —— ` +
        `补上只是让网关少猜。<br />依据模型 URL 的端点路径推断（如 <code>/chat/completions</code> → chat、` +
        `<code>/responses</code> → responses）。只补协议未知的模型，已有声明的不会被改动；写前自动备份。</p>` +
        `<div class="proto-list">${rows}</div>` +
        (skips.length
          ? `<p class="hint-text">另有 ${skips.length} 个模型的 URL 只有 base 地址，看不出端点，不会被改动 —— 需在模型编辑里手动选协议。</p>`
          : '');

      openModal({
        title: `补全模型协议（${cands.length} 个）`,
        body: box,
        wide: true,
        footer: [
          { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
          {
            label: `写入 ${cands.length} 个`,
            className: 'btn btn-primary',
            onClick: () => {
              void (async () => {
                await guarded(async () => {
                  const r = await call(api.protocolFill(true));
                  closeModal();
                  const n = r?.result?.models ?? 0;
                  const files = r?.result?.files ?? 0;
                  if (n) {
                    toast('ok', `已补全 ${n} 个模型的协议`, `${files} 个源文件已备份到 backups/protocol-fill`);
                  } else {
                    toast('info', '没有写入任何文件', '可能已被其它操作修改，请刷新后重试。');
                  }
                  await loadSources();
                });
              })();
            },
          },
        ],
      });
    });
  }

  async function doRemoveSource(src) {
    // 先数一下有多少模型绑着它：这个数字决定弹窗是「直接删」还是「要不要连模型一起删」。
    // 源还在、模型也还在用它的地址，那这个上游就还在 —— 只删源等于只删了个索引，
    // 下次刷新会以推导源的形式重新出现。这是用户点「删除」时最容易被骗的地方。
    let refs = 0;
    try {
      const b = await call(api.bindings());
      refs = (b.bindings || []).filter((x) => x.sourceId === src.id).length;
    } catch {
      refs = 0; // 数不出来就按无引用处理，后端仍会拦一次
    }

    // 用局部变量：这段是 confirmDialog 的纯文本消息（内部会 esc），
    // 不放进 HTML 模板，静态检查只需盯真正的 innerHTML。
    const label = src.label;
    const okToDel = await confirmDialog({
      title: refs ? '删除源（含模型）' : '删除源',
      message: refs
        ? `「${label}」还有 ${refs} 个模型在用它。删除这些模型一起删掉吗？`
        : `删除源「${label}」？`,
      hint: refs
        ? `模型条目会被一并删除（${refs} 个，跨全部目标）。只想让它们换到别的源，` +
          '请先去模型页改绑，别在这里删。此操作不可撤销（源与模型配置都会从快照里移除）。'
        : '这条源没有模型绑定，删除只影响源记录本身，模型配置不受影响。',
      confirmLabel: refs ? `连同 ${refs} 个模型删除` : '删除',
      danger: true,
    });
    if (!okToDel) return;
    await guarded(async () => {
      const r = await call(api.sourceRemove(src.id, refs > 0));
      toast(
        'ok',
        `已删除源「${label}」`,
        r?.deletedModels ? `同时删除了 ${r.deletedModels} 个模型条目` : '',
      );
      await loadSources();
    });
  }

  /**
   * 固化推导源。
   *
   * 推导源（anon-*）由模型的地址 + Key 现场反推，不在 sources.json 里 ——
   * 它不是一条记录，而是投影，所以「删除」对它没有任何意义（删了下次还出现）。
   * 固化会按相同地址与 Key 建一条实名源，之后才能改名、标协议、删除。
   */
  async function doAdoptSource(src) {
    // 接管会改动模型绑定（把模型挂到这个源上），属于会动用户配置的操作，必须先说清
    let n = 0;
    try {
      const u = await call(api.derivedSourceUsage(src.id));
      n = u?.rows?.length ?? 0;
    } catch {
      n = 0; // 算不出模型数不影响接管，只是确认框里少一句「并绑定 N 个模型」
    }
    const ok = await confirmDialog({
      title: '接管这条源',
      message: `把「${src.label}」接管为可管理的源${n ? `，并绑定 ${n} 个模型` : ''}？`,
      hint:
        '接管会做三件事：① 在源库里建一条相同地址与 Key 的记录；' +
        '② 把这些模型绑到这条源上（模型的地址不变，只是改为跟随源）；' +
        '③ 从模型地址读出的协议写进源。之后协议标一次、Key 改一处，所有绑定它的模型同步生效，源也能正常删除。',
      confirmLabel: '接管',
    });
    if (!ok) return;
    await guarded(async () => {
      const r = await call(api.sourcePromote(src.id));
      const proto = r.protocols?.length ? r.protocols.join(' / ') : '未识别（按透传处理）';
      toast('ok', `已接管「${r.label}」${r.bound ? `，绑定 ${r.bound} 个模型` : ''}`, `协议：${proto}`);
      await loadSources();
    });
  }

  /** 一键接管全部推导源 */
  async function doAdoptAll() {
    const list = (state.sources?.sources ?? []).filter((s) => s.anonymous);
    if (!list.length) {
      toast('info', '没有需要接管的推导源');
      return;
    }
    let totalModels = 0;
    for (const s of list) {
      try {
        const u = await call(api.derivedSourceUsage(s.id));
        totalModels += u?.rows?.length ?? 0;
      } catch {
        /* 单个源算不出来就跳过，不影响整体接管 */
      }
    }
    const ok = await confirmDialog({
      title: '全部接管',
      message: `把 ${list.length} 个推导源全部接管${totalModels ? `，并绑定 ${totalModels} 个模型` : ''}？`,
      hint:
        '每个源会建一条实名记录、把用该地址的模型绑上去，并从模型地址读出协议写进源。' +
        '模型的地址与 Key 不变，只是改为跟随源；之后协议只标一次、Key 只改一处。' +
        '这会改动模型绑定关系，但不会改动目标工具的配置文件（下次切换才写入）。',
      confirmLabel: '全部接管',
    });
    if (!ok) return;
    await guarded(async () => {
      const r = await call(api.adoptAllSources());
      const tail = r.failed.length ? `；${r.failed.length} 个失败：${r.failed.map((f) => f.reason).join('；')}` : '';
      toast(
        r.failed.length ? 'warn' : 'ok',
        `已接管 ${r.adopted} 个源，绑定 ${r.bound} 个模型`,
        `剩余推导源 ${r.remaining} 个${tail}`,
      );
      await loadSources();
    });
  }

  /** 添加/编辑源的表单模态 */
  function openSourceEditModal(src) {
    const isNew = !src;
    const html = `<div class="form-row">
      <label>地址（到 /v1 为止）</label>
      <input id="srcUrl" class="input" placeholder="https://api.example.com/v1" value="${esc(src?.baseUrl ?? '')}" />
    </div>
    <div class="form-row">
      <label>API Key${isNew ? '' : '（留空表示不修改）'}</label>
      <input id="srcKey" class="input" type="password" placeholder="sk-..." value="" />
    </div>
    <div class="form-row">
      <label>显示名称（可选）</label>
      <input id="srcLabel" class="input" placeholder="留空则用域名" value="${esc(src?.label ?? '')}" />
    </div>
    ${isNew ? `<div class="form-row form-check">
      <label><input type="checkbox" id="srcSniff" checked /> 添加后立即嗅探协议</label>
    </div>` : ''}`;

    openModal({
      title: isNew ? '添加源' : `编辑源「${src.label}」`,
      body: html,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: () => closeModal() },
        {
          label: isNew ? '添加' : '保存',
          className: 'btn btn-primary',
          onClick: () => {
            void guarded(async () => {
              await submit();
              closeModal();
            });
          },
        },
      ],
    });

    async function submit() {
      const baseUrl = $('#srcUrl').value.trim();
      const apiKey = $('#srcKey').value.trim();
      const label = $('#srcLabel').value.trim();
      if (!baseUrl) throw new Error('地址不能为空');
      if (isNew) {
        const sniff = $('#srcSniff')?.checked !== false;
        const r = await call(api.sourceAdd({ baseUrl, ...(apiKey ? { apiKey } : {}), ...(label ? { label } : {}), sniff }));
        toast('ok', `已添加源「${r.source.label}」`, r.sniff?.supported?.length ? `支持：${r.sniff.supported.join(' / ')}` : undefined);
      } else {
        await call(api.sourceUpdate(src.id, { baseUrl, ...(apiKey ? { apiKey } : {}), ...(label ? { label } : {}) }));
        toast('ok', '已更新源');
      }
      await loadSources();
    }
  }

  /** 手动强制协议 */
  function openProtocolModal(src) {
    const opts = ['auto', 'chat', 'responses', 'anthropic', 'gemini'];
    const html = `<p class="hint-text">强制指定该源使用的协议，会覆盖嗅探与运行观测的结果。选「自动」则回到自动判定。</p>
      <p class="hint-text is-warn">注意：gemini 目前<strong>没有网关转换器</strong>。选它只对「客户端也说 gemini」的直连场景有意义；否则该源会被判定为不可用。</p>
      ${src.anonymous ? `<p class="hint-text">这条源还没接管：保存时会自动接管（建记录 + 把这个地址下的模型绑上来），否则协议无处保存、也不会被路由读到。</p>` : ''}
      <div class="form-row">
        <label>协议</label>
        <select id="protoSel" class="input">
          ${opts.map((o) => `<option value="${o}" ${(src.preferredProtocol ?? 'auto') === o ? 'selected' : ''}>${o === 'auto' ? '自动判定' : esc(PROTO_SHORT[o] || o)}</option>`).join('')}
        </select>
      </div>`;
    openModal({
      title: `「${src.label}」协议`,
      body: html,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: () => closeModal() },
        {
          label: '保存',
          className: 'btn btn-primary',
          onClick: () => {
            void guarded(async () => {
              const v = $('#protoSel').value;
              await call(api.sourceProtocol(src.id, v === 'auto' ? null : v));
              toast(
                'ok',
                v === 'auto' ? '已恢复自动判定' : `已强制为 ${v}`,
                src.anonymous ? '这条源已接管（固化 + 绑定模型），协议已生效' : '',
              );
              closeModal();
              await loadSources();
            });
          },
        },
      ],
    });
  }

  /**
   * 「模型协议」弹窗：同一源里各模型可能说不同协议。
   *
   * 为什么必须到模型粒度：公共 API 源（如 SenseNova）内部协议并不统一，
   * 有的模型只会 chat、有的只会 responses。源级只能标「这个接入点会说什么」，
   * 标粗了就会让网关把请求打到错的端点（404）；标细了又表达不了差异。
   *
   * 交互：每行 4 个协议 chip 可多选，选「自动」= 清除声明、回落源级。
   */
  async function openModelProtocolsModal(src) {
    await guarded(async () => {
      const d = await call(api.sourceModels(src.id));
      const PROTO = ['chat', 'responses', 'anthropic', 'gemini'];
      const fallback = (d.sourceProtocols || []).join(' / ');
      /** 拉取上游清单后重新打开：清单变了要重画，不能拿旧的 rows 糊弄 */
      const doFetch = () => {
        void guarded(async () => {
          const r = await call(api.sourceModelsFetch(src.id));
          toast(
            r.fetched ? 'ok' : 'warn',
            r.fetched ? `拉到 ${r.fetched} 个模型` : '上游没有返回可识别的模型',
            r.note ? `原始响应：${esc(r.note)}` : '可以在这里先把协议标好，模型绑定到这个源之后自动生效',
          );
          closeModal();
          await openModelProtocolsModal(src);
          await loadSources();
        });
      };

      /**
       * 两类模型一起列：
       *   bound=true  已被某个 target 引用（有流量，标错立刻会撞 404）
       *   bound=false 只是上游列出来了（标了是预配置，绑定后生效）
       * 不把后者列出来，「新建源 → 先标协议 → 再绑模型」这条顺序就走不通。
       */
      const allRows = [
        ...d.models.map((m) => ({ ...m, bound: true })),
        ...(d.listed || []).map((m) => ({
          modelId: m.modelId,
          profile: '',
          declared: m.declared,
          effective: d.sourceProtocols,
          image: false,
          bound: false,
        })),
      ];

      const fetchBtn = {
        label: '从上游拉取模型',
        className: 'btn btn-quiet',
        onClick: doFetch,
      };

      if (!allRows.length) {
        openModal({
          title: `「${src.label}」的模型协议`,
          body: `<p class="hint-text">这个源下还没有模型：既没有客户端引用它，也还没拉过上游清单。</p>
            <p class="hint-text">先拉一次清单，就能在这里把每个模型的协议标好；等模型绑定到这个源，声明自动生效。
            当前源级：${esc(fallback || '未声明（按客户端协议直试）')}。</p>`,
          footer: [
            { label: '关闭', className: 'btn btn-quiet', onClick: () => closeModal() },
            { label: '从上游拉取模型', className: 'btn btn-primary', onClick: doFetch },
          ],
        });
        return;
      }

      const rows = allRows
        .map((m, i) => {
          const picked = m.declared || [];
          const chips = [`<button class="proto-chip ${picked.length ? '' : 'is-on'}" data-p="auto">自动</button>`]
            .concat(
              PROTO.map(
                (p) => {
                  // data-p 必须保持协议原值（逻辑依赖它）；只有显示文案带标注
                  const label = isProtoUnsupported(p) ? `${p}（暂不支持）` : p;
                  const title = isProtoUnsupported(p)
                    ? '网关没有该协议的转换器：只有「客户端也发这个协议」的直连才可用，否则会被判为不可用'
                    : '';
                  return `<button class="proto-chip ${picked.includes(p) ? 'is-on' : ''}" data-p="${p}" title="${title}">${label}</button>`;
                },
              ),
            )
            .join('');
          return `<div class="mp-row" data-idx="${i}" data-orig="${esc(picked.join(','))}">
            <div class="mp-name">
              <span class="mono">${esc(m.modelId)}</span>
              ${m.profile ? `<span class="dim">${esc(m.profile)}</span>` : ''}
              ${m.image ? '<span class="tag tag-quiet">图片</span>' : ''}
              ${m.bound ? '' : '<span class="tag tag-quiet" title="上游有这个模型，但还没有客户端引用它。现在标的协议会在绑定后自动生效。">未绑定</span>'}
            </div>
            <div class="mp-chips" data-picked="${esc(picked.join(','))}">${chips}</div>
            <button class="btn btn-quiet btn-sm mp-probe" title="向这个模型逐个协议各发一个最小请求，看上游实际吃哪个。会消耗极少量额度；结果只回填、不保存。">探测</button>
          </div>`;
        })
        .join('');

      openModal({
        title: `「${src.label}」的模型协议`,
        body: `<p class="hint-text">声明<b>这个模型实际上游说什么协议</b>。工具侧协议是固定的（WorkBuddy=chat、Codex=responses），
            两边不一致时网关会自动转换；转不了会在切换/请求时明确报错，不会静默打错端点。</p>
          <p class="hint-text">留「自动」= 跟随源级（当前：${esc(fallback || '未声明，按客户端协议直试')}）。
            不确定时点行尾「探测」，会逐个协议问一次上游并回填结果；多选时<b>点击顺序即偏好顺序</b>。
            清单不全就「从上游拉取模型」${d.modelsFetchedAt ? `（上次拉取：${esc(d.modelsFetchedAt.slice(0, 10))}）` : ''}。</p>
          <div class="mp-list">${rows}</div>`,
        footer: [
          fetchBtn,
          { label: '取消', className: 'btn btn-quiet', onClick: () => closeModal() },
          {
            label: '保存',
            className: 'btn btn-primary',
            onClick: () => {
              void guarded(async () => {
                const changed = [];
                document.querySelectorAll('.mp-row').forEach((row) => {
                  const idx = Number(row.dataset.idx);
                  const orig = row.dataset.orig || '';
                  const now = row.querySelector('.mp-chips').dataset.picked || '';
                  if (orig !== now) changed.push({ m: allRows[idx], protocols: now ? now.split(',') : [] });
                });
                if (!changed.length) {
                  toast('info', '没有改动');
                  closeModal();
                  return;
                }
                // 一次写盘：全部成功或全部不生效，不留半新半旧的中间态
                await call(
                  api.modelProtocolsBatch(
                    d.sourceId,
                    changed.map((c) => ({ model: c.m.modelId, protocols: c.protocols })),
                  ),
                );
                toast('ok', `已更新 ${changed.length} 个模型的协议`, changed.map((c) => `${c.m.modelId}：${c.protocols.join('/') || '自动'}`).join('\n'));
                closeModal();
                await loadSources();
              });
            },
          },
        ],
      });

      /** 把一串协议写成 chip 的选中态（点选与探测回填共用同一套规则） */
      function applyPicked(box, list) {
        box.dataset.picked = list.join(',');
        box.querySelectorAll('.proto-chip').forEach((c) => {
          const cp = c.dataset.p;
          c.classList.toggle('is-on', cp === 'auto' ? list.length === 0 : list.includes(cp));
        });
      }

      // chip 交互：单选「自动」清空；协议可多选（点击顺序 = 偏好顺序）
      document.querySelectorAll('.mp-row .mp-chips').forEach((box) => {
        box.querySelectorAll('.proto-chip').forEach((chip) => {
          chip.onclick = () => {
            const p = chip.dataset.p;
            const cur = box.dataset.picked ? box.dataset.picked.split(',') : [];
            let next;
            if (p === 'auto') next = [];
            else if (cur.includes(p)) next = cur.filter((x) => x !== p);
            else next = cur.concat([p]);
            applyPicked(box, next);
          };
        });
      });

      /**
       * 探测：问上游「你会说什么协议」。
       *
       * 只回填到 chip，不直接保存 —— 探测会花额度，也可能因为限流/模型名错
       * 得到一个不准的结论，让用户看过再点保存，比自动覆盖声明安全。
       */
      document.querySelectorAll('.mp-row').forEach((row) => {
        const btn = row.querySelector('.mp-probe');
        if (!btn) return;
        btn.onclick = () => {
          void guarded(async () => {
            const m = allRows[Number(row.dataset.idx)];
            const label = btn.textContent;
            btn.disabled = true;
            btn.textContent = '探测中';
            try {
              const rep = await call(api.probeProtocols(d.sourceId, m.modelId));
              const detail = (rep.results || [])
                .map((r) => `${r.protocol}：${r.status || r.detail || '无响应'}（${r.ms}ms）`)
                .join('\n');
              if (rep.supported && rep.supported.length) {
                applyPicked(row.querySelector('.mp-chips'), rep.supported);
                toast('ok', `${m.modelId}：${rep.hint}`, `${detail}\n已回填，点「保存」生效`);
              } else {
                toast('warn', `${m.modelId}：${rep.hint}`, detail);
              }
            } finally {
              btn.disabled = false;
              btn.textContent = label;
            }
          });
        };
      });
    });
  }

  /** 查看哪些模型在引用这个源（也是删除前的安全检查） */
  async function openSourceUsage(src) {
    await guarded(async () => {
      /**
       * 推导源要单独走一条路。
       *
       * `bindings` 记录的是「模型 → 源」的显式绑定，而推导源恰恰是**没绑定**的
       * 模型（url/key 内联）被反推出来的。若照原样查绑定表，结论永远是
       * 「没有模型在用」—— 与事实完全相反，用户会以为删掉它没影响。
       */
      if (src.anonymous) {
        const d = await call(api.derivedSourceUsage(src.id));
        const rows = d.rows || [];
        const groups = new Map();
        for (const r of rows) {
          const k = `${r.target}/${r.profile}`;
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(r.modelId);
        }
        const body = rows.length
          ? `<p class="hint-text">共有 ${rows.length} 个模型使用这个地址与 Key（它们没有显式绑定源，所以由模型配置反推成「推导源」）。</p>
             <p class="hint-text">想让这个源不再出现，需要修改或删除这些模型的地址/Key；想独立管理它，点源卡片上的「固化」。</p>` +
            [...groups.entries()]
              .map(
                ([k, ids]) =>
                  `<div class="form-row"><label>${esc(k)}</label><div class="v mono">${ids.map(esc).join(', ')}</div></div>`,
              )
              .join('')
          : `<p class="hint-text">没有模型能反推出这个推导源（可能已被修改或删除，刷新列表即可）。</p>`;

        openModal({
          title: `「${src.label}」的来源模型`,
          body,
          footer: [{ label: '关闭', className: 'btn btn-quiet', onClick: () => closeModal() }],
        });
        return;
      }

      const b = await call(api.bindings());
      const mine = b.bindings.filter((x) => x.sourceId === src.id);
      const groups = new Map();
      for (const x of mine) {
        const k = `${x.target}/${x.profile}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(x.modelId);
      }
      const body = mine.length
        ? `<p class="hint-text">共 ${mine.length} 个模型绑定到「${esc(src.label)}」。修改该源的地址或 Key，这些模型会一起变化。</p>` +
          [...groups.entries()]
            .map(
              ([k, ids]) =>
                `<div class="form-row"><label>${esc(k)}</label><div class="v mono">${ids.map(esc).join(', ')}</div></div>`,
            )
            .join('')
        : `<p class="hint-text">没有模型绑定到「${esc(src.label)}」。删除它不会影响任何模型。</p>`;

      openModal({
        title: `「${src.label}」的引用`,
        body,
        footer: [{ label: '关闭', className: 'btn btn-quiet', onClick: () => closeModal() }],
      });
    });
  }

  // ───────────────────────── 事件绑定 ─────────────────────────

  function bind() {
    // 目标工具切换器（WorkBuddy / Codex）
    $('#targetBtn').onclick = () => void openTargetMenu();
    // 点菜单外部关闭
    document.addEventListener('click', (e) => {
      const sw = $('#targetSwitcher');
      const menu = $('#targetMenu');
      if (!sw || !menu || menu.hidden) return;
      if (!sw.contains(e.target)) {
        menu.hidden = true;
        $('#targetBtn').setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', (e) => {
      const menu = $('#targetMenu');
      if (e.key === 'Escape' && menu && !menu.hidden) {
        menu.hidden = true;
        $('#targetBtn').setAttribute('aria-expanded', 'false');
      }
    });

    $('#btnNew').onclick = () => openNewModal('template');
    $('#btnSnapshot').onclick = () => openNewModal('snapshot');
    $('#emptySnapshot').onclick = () => openNewModal('snapshot');
    $('#emptyNew').onclick = () => openNewModal('template');

    // 侧栏源搜索
    const sbSearch = $('#sidebarSearch');
    if (sbSearch) {
      sbSearch.addEventListener('input', () => {
        state.sidebarKeyword = sbSearch.value.trim();
        renderSidebar();
      });
      sbSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          sbSearch.value = '';
          state.sidebarKeyword = '';
          renderSidebar();
          sbSearch.blur();
        } else if (e.key === 'Enter') {
          // 回车：直接选中第一条匹配结果
          const first = document.querySelector('.profile-item');
          if (first) first.click();
        }
      });
    }

    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.onclick = () => setView(b.dataset.view);
    });

    $('#btnSwitch').onclick = () => {
      if (state.detail) void doSwitch(state.detail.name);
    };
    $('#btnEdit').onclick = () => openEditModal();
    $('#btnDiff').onclick = () => openDiffModal();
    $('#btnExport').onclick = () => void doExport();
    $('#btnDelete').onclick = () => void doDelete();

    $('#btnRefreshBackups').onclick = () => void loadBackups();
    // 上游源
    $('#btnSourceRefresh').onclick = () => void loadSources();
    $('#btnSourceAdd').onclick = () => openSourceEditModal(null);
    $('#btnProtocolFill').onclick = () => void openProtocolFillModal();
    $('#btnToggleDerived').onclick = () => toggleDerived();
    $('#btnAdoptAll').onclick = () => void doAdoptAll();
    $('#btnSourceSniffAll').onclick = () => {
      void guarded(async () => {
        const list = state.sources?.sources ?? [];
        // 批量嗅探只针对实名源：推导源嗅探会触发自动接管（建记录 + 绑定模型），
        // 一键把 16 个源全部接管属于会动模型绑定的操作，必须由用户显式点「全部接管」。
        const targets = list.filter((s) => !s.anonymous);
        if (!targets.length) {
          const n = list.filter((s) => s.anonymous).length;
          toast(
            'info',
            n ? '没有可批量嗅探的实名源' : '没有可嗅探的源',
            n ? `另有 ${n} 个推导源：先点「全部接管」把它们变成实名源，之后就能统一嗅探。` : '',
          );
          return;
        }
        // 分项统计：不要用「尝试了几个」冒充「成功了几个」。
        // 之前无论成败都提示「已嗅探 N 个源」，失败源被静默吞掉。
        const okList = [];
        const failList = [];
        for (const s of targets) {
          try {
            const r = await call(api.sourceSniff(s.id));
            // 业务可达才算成功：请求没抛错但探不到上游，仍是失败
            if (r?.reachable) okList.push(s.label || s.id);
            else failList.push(`${s.label || s.id}（不可达）`);
          } catch (err) {
            failList.push(`${s.label || s.id}（${err?.message || '嗅探失败'}）`);
          }
        }
        if (!failList.length) {
          toast('ok', `嗅探完成：${okList.length} 个源全部可达`);
        } else if (!okList.length) {
          toast('err', `${failList.length} 个源全部失败`, failList.join('、'));
        } else {
          toast(
            'warn',
            `嗅探完成：${okList.length} 成功、${failList.length} 失败`,
            `失败：${failList.join('、')}`,
          );
        }
        await loadSources();
      });
    };
    $('#btnComboRefresh').onclick = () => void loadCombos();
    $('#btnComboNew').onclick = () => openComboNewModal();
    $('#btnImageRefresh').onclick = () => void loadImage();
    // 网关启动/重启：按钮在「自检」页，刷新的是那一页的网关状态卡
    $('#btnGwStart').onclick = () => {
      void guarded(async () => {
        const r = await call(api.gatewayStart());
        toast(r.ok ? 'ok' : 'err', r.message);
        await loadDoctor();
      });
    };
    $('#btnGwRestart').onclick = () => {
      void guarded(async () => {
        const r = await call(api.gatewayRestart());
        toast(r.ok ? 'ok' : 'err', r.message);
        await loadDoctor();
      });
    };
    $('#btnMcpInstall').onclick = () => {
      void guarded(async () => {
        mcpCache = await call(api.mcpInstall());
        renderMcpCard();
        // IPC 成功 ≠ 配置可用：installMcpConfig 在找不到可写目录时会返回 ok=false，
        // 之前无条件 toast 成功，属于「失败报成功」。这里以业务 ok 为准。
        if (!mcpCache?.ok) {
          toast('err', 'MCP 配置未能写入', mcpCache?.hint || '启动器或 mcp.json 状态异常');
          return;
        }
        toast(
          'ok',
          'MCP 配置已写入',
          '投递给 WorkBuddy：重启 WorkBuddy（或重新加载 MCP）后即可看到 wb-switch-image',
        );
      });
    };
    $('#btnMcpCopy').onclick = () => {
      const s = mcpCache;
      const snippet = JSON.stringify(
        { mcpServers: { 'wb-switch-image': { command: s?.launcherPath || '<launcher>', args: ['mcp'] } } },
        null,
        2,
      );
      void call(api.copy(snippet)).then(() => toast('ok', 'MCP 配置已复制到剪贴板'));
    };
    $('#btnImageMark').onclick = () => openImageMarkModal();
    $('#btnImageRouteNew').onclick = () => openImageRouteModal();
    $('#btnImageGen').onclick = () => void guarded(doGenerate);
    $('#btnOpenBackups').onclick = () => {
      void call(api.reveal(state.overview.backupsPath)).catch(reportError);
    };
    $('#btnBackupNow').onclick = () => {
      void guarded(async () => {
        const r = await call(api.backupNow());
        toast('ok', '已备份当前配置', r.file);
        await loadBackups();
      });
    };
    $('#autoBackupToggle').onchange = (e) => {
      const on = e.target.checked;
      void (async () => {
        try {
          await call(api.saveSettings({ autoBackup: on }));
          toast(
            'ok',
            on ? '已开启切换时自动备份' : '已改为手动备份',
            // autoBackup 存在全局 settings.json，不是当前目标的设置，
            // 文案必须说清「所有目标」，否则用户会以为只影响当前页签。
            on ? '全局生效：所有目标每次切换前都会归档到各自 backups/' : '全局生效：所有目标切换都不再留历史备份，失败仍会自动回滚',
          );
        } catch (err) {
          e.target.checked = !on; // 保存失败就还原开关，别让界面说谎
          reportError(err);
        }
      })();
    };
    $('#btnRerunDoctor').onclick = () => void loadDoctor();
    $('#btnOpenRoot').onclick = () => {
      void call(api.reveal(state.overview.configRoot)).catch(reportError);
    };

    // 导入与迁移
    $('#btnMigrate').onclick = () => void doMigrate();
    $('#btnCcsScan').onclick = () => void openCcsImport();
    // 导入本工具导出的源文件（与 Ctrl+I / 拖拽同一条路径）
    $('#btnImportFile').onclick = () => void doImport();

    $('#modalClose').onclick = closeModal;
    $('#overlay').addEventListener('mousedown', (e) => {
      if (e.target.id === 'overlay') closeModal();
    });
    document.addEventListener('keydown', (e) => {
      // 弹窗打开时只处理 Esc
      if (!$('#overlay').hidden) {
        if (e.key === 'Escape') closeModal();
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      // Ctrl+N 新建源
      if (mod && key === 'n') { e.preventDefault(); openNewModal('template'); return; }
      // Ctrl+S 切换到当前选中的源
      if (mod && key === 's') { e.preventDefault(); if (state.detail) void doSwitch(state.detail.name); return; }
      // Ctrl+E 编辑当前选中的源
      if (mod && key === 'e') { e.preventDefault(); openEditModal(); return; }
      // Ctrl+I 导入（打开文件选择）
      if (mod && key === 'i') { e.preventDefault(); void doImport(); return; }
      // Ctrl+R / F5 刷新
      if ((mod && key === 'r') || e.key === 'F5') { e.preventDefault(); void reload(state.detail?.name); return; }
      // Delete 删除当前选中的源
      if (e.key === 'Delete') { if (state.detail) void doDelete(); return; }
      // Ctrl+F 聚焦搜索（如果源列表有搜索框则聚焦，否则快速跳转第一个匹配的源）
      if (mod && key === 'f') { e.preventDefault(); focusSidebarSearch(); return; }
      // F2 重命名当前选中的源
      if (e.key === 'F2') { if (state.detail) void openRenameModal(); return; }
    });

    // ── 代理设置 ──
    $('#btnProxy').onclick = () => openProxyModal();

    // ── 协议转换代理 ──
    $('#btnProtocol').onclick = () => void toggleProtocolProxy();

    // ── 主题切换 ──
    $('#btnTheme').onclick = () => toggleTheme();

    // ── 托盘切源后自动刷新 ──
    if (api.onTraySwitched) {
      api.onTraySwitched((name) => {
        void guarded(async () => {
          await reload(name);
          toast('ok', `已从托盘切换到「${name}」`);
          if (api.refreshTray) api.refreshTray();
        });
      });
    }

    // ── 批量操作 ──
    $('#batchDelete').onclick = () => void batchDelete();
    $('#batchExport').onclick = () => void batchExport();
    $('#batchClear').onclick = () => { state.selected.clear(); renderSidebar(); };

    window.addEventListener('error', (e) => console.error('renderer error', e.error || e.message));

    // ── 拖拽导入 JSON 文件 ──
    // 把 .json 文件拖到窗口上：如果 models.json 格式（数组）→ 直接导入为新源
    const dropZone = document.querySelector('.app');
    dropZone.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        dropZone.classList.add('drag-active');
      }
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('drag-active');
    });
    dropZone.addEventListener('drop', (e) => {
      dropZone.classList.remove('drag-active');
      if (!e.dataTransfer?.files?.length) return;
      const file = [...e.dataTransfer.files].find((f) => f.name.endsWith('.json'));
      if (!file) return;
      e.preventDefault();
      void handleDropImport(file);
    });

    async function handleDropImport(file) {
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!Array.isArray(data)) {
          toast('err', '拖入的文件不是 models.json 格式', '需要是模型条目数组');
          return;
        }
        if (!data.length) {
          toast('err', '文件为空', '没有模型条目');
          return;
        }
        const baseName = file.name.replace(/\.json$/i, '');
        // 弹出导入确认
        const box = document.createElement('div');
        box.innerHTML =
          `<p class="confirm-msg">文件 <b>${esc(file.name)}</b> 包含 ${data.length} 个模型，导入为新源：</p>` +
          `<div class="form-row" style="margin-top:10px"><label class="form-label">源名称</label>` +
          `<input class="input" id="dropName" value="${esc(baseName)}" maxlength="64" /></div>`;
        openModal({
          title: '导入模型配置',
          body: box,
          footer: [
            { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
            {
              label: '导入',
              className: 'btn btn-primary',
              onClick: () => {
                const name = box.querySelector('#dropName').value.trim();
                if (!name) { toast('err', '请填写源名称'); return; }
                void (async () => {
                  await guarded(async () => {
                    // 渲染层无 Node 能力（contextIsolation + nodeIntegration:false），
                    // 直接把 JSON 字符串交给主进程写临时文件再导入，不在这里构造 Buffer/Blob。
                    const r = await call(api.importJson(JSON.stringify(data), name));
                    closeModal();
                    await reload(r.name);
                    toast('ok', `已导入「${r.name}」`, `${r.modelCount} 个模型`);
                  });
                })();
              },
            },
          ],
        });
      } catch (err) {
        toast('err', '解析失败', err?.message || String(err));
      }
    }
  }

  // ───────────────────────── 代理设置 ─────────────────────────

  function updateProxyLabel() {
    const btn = $('#btnProxy');
    if (!btn) return;
    if (state.proxy) {
      btn.textContent = '代理: ' + state.proxy.replace(/^https?:\/\//, '').slice(0, 24);
      btn.classList.add('on');
    } else {
      btn.textContent = '代理: 自动';
      btn.classList.remove('on');
    }
  }

  function openProxyModal() {
    const box = document.createElement('div');
    box.innerHTML = `
      <div class="form-hint" style="margin-bottom:10px">
        设置 HTTP/HTTPS 代理后，获取模型列表的请求会走代理。<br>
        留空 = 自动读取系统环境变量 HTTP_PROXY / HTTPS_PROXY。<br>
        支持 http、https、socks5 协议。
      </div>
      <div class="form-row">
        <label class="form-label">代理地址</label>
        <input class="input mono" id="proxyInput" value="${esc(state.proxy)}"
          placeholder="http://127.0.0.1:7890（留空=自动）" spellcheck="false" />
      </div>
      <div class="form-row">
        <label class="form-label">快速设置</label>
        <div class="proxy-presets">
          <button class="btn btn-quiet btn-sm" data-proxy="">自动（环境变量）</button>
          <button class="btn btn-quiet btn-sm" data-proxy="http://127.0.0.1:7890">Clash 7890</button>
          <button class="btn btn-quiet btn-sm" data-proxy="http://127.0.0.1:1080">SOCKS 1080</button>
          <button class="btn btn-quiet btn-sm" data-proxy="http://127.0.0.1:10809">V2Ray 10809</button>
        </div>
      </div>`;
    openModal({
      title: '代理设置',
      body: box,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '保存',
          className: 'btn btn-primary',
          onClick: () => {
            state.proxy = box.querySelector('#proxyInput').value.trim();
            updateProxyLabel();
            closeModal();
            toast('ok', state.proxy ? '代理已设为 ' + state.proxy : '已恢复自动代理（环境变量）');
          },
        },
      ],
    });
    const input = box.querySelector('#proxyInput');
    setTimeout(() => input.focus(), 30);
    box.querySelectorAll('[data-proxy]').forEach((b) => {
      b.onclick = () => { input.value = b.dataset.proxy; };
    });
  }

  // ───────────────────────── 协议转换代理 ─────────────────────────

  /** 切换协议代理：未开则启动，已开则停止 */
  async function toggleProtocolProxy() {
    const btn = $('#btnProtocol');
    const status = await call(api.proxyStatus());
    if (status?.running) {
      // 停止
      await call(api.proxyStop());
      updateProtocolBtn({ running: false, port: 0, models: [] });
      toast('ok', '协议代理已停止');
    } else {
      // 启动
      const r = await call(api.proxyStart(state.proxy || undefined));
      if (!r) {
        toast('info', '当前没有需要协议转换的模型',
          'Anthropic 和 Gemini 原生 API 需要转换，OpenAI 兼容端点不需要');
        return;
      }
      updateProtocolBtn({ running: true, port: r.port, models: r.needsProxy });
      toast('ok', `协议代理已启动（端口 ${r.port}）`,
        `${r.needsProxy.length} 个模型通过代理转换：${r.needsProxy.join(', ')}`);
    }
  }

  function updateProtocolBtn(status) {
    const btn = $('#btnProtocol');
    if (!btn) return;
    if (status.running) {
      btn.textContent = '协议: 开 ' + status.port;
      btn.classList.add('on');
      btn.title = `协议转换代理运行中（端口 ${status.port}）\n代理模型：${status.models.join(', ')}\n点击停止`;
    } else {
      btn.textContent = '协议: 关';
      btn.classList.remove('on');
      btn.title = '启动协议转换代理（Anthropic/Gemini 原生 API → OpenAI 格式）';
    }
  }

  // ───────────────────────── 主题切换 ─────────────────────────

  /** 三档循环：自动 → 亮色 → 暗色 → 自动 */
  function getTheme() {
    return document.documentElement.dataset.theme || 'auto';
  }

  function setTheme(theme) {
    if (theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    // 持久化
    try { localStorage.setItem('wb-theme', theme); } catch { /* 无 localStorage 时忽略 */ }
    updateThemeBtn();
  }

  function updateThemeBtn() {
    const btn = $('#btnTheme');
    if (!btn) return;
    const t = getTheme();
    btn.textContent = t === 'dark' ? '☾' : t === 'light' ? '☀' : '◐';
    btn.title = t === 'dark' ? '暗色（点击切到自动）' : t === 'light' ? '亮色（点击切到暗色）' : '自动（点击切到亮色）';
  }

  function toggleTheme() {
    const t = getTheme();
    setTheme(t === 'auto' ? 'light' : t === 'light' ? 'dark' : 'auto');
  }

  // ───────────────────────── 模型组（组合） ─────────────────────────

  let comboCache = [];
  /** datalist 的唯一 id 计数（每行一个，不能复用） */
  let modelListSeq = 0;

  // ───────────────────────── 调度策略（顺序调度） ─────────────────────────

  let seqCache = null;
  /**
   * 模型状态表的界面状态（纯前端，不落盘）：
   * filter = 当前 chip，query = 搜索词，open = 每个源分组的展开/收起。
   *
   * 分组默认「有异常就展开、全正常就收起」——用户打开这个面板是想看问题，
   * 不想先滚过 30 行正常后端；点组头或「全部展开」可以覆盖这个默认。
   */
  let seqFilter = 'all';
  let seqQuery = '';
  let seqOpen = new Map();
  let seqGroups = [];

  // 组合与调度都是**当前目标**的数据：切目标必须失效，否则界面会显示
  // 上一个目标的模型组/调度状态，用户改的却是新目标（最坏情况是误删）。
  registerTargetCache(() => {
    comboCache = [];
    seqCache = null;
    seqFilter = 'all';
    seqQuery = '';
    seqOpen = new Map();
    seqGroups = [];
  });

  /** 毫秒 → 「2 小时 13 分」 */
  function durText(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0 分';
    const totalMin = Math.ceil(ms / 60_000);
    if (totalMin < 60) return `${totalMin} 分`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }

  async function loadSeqPanel() {
    const wrap = $('#seqPanel');
    try {
      seqCache = await call(api.seqPanel());
      renderSeqPanel();
      // 组合卡片的成员状态点依赖这份数据，跟着一起刷新
      if (comboCache.length) renderCombos();
    } catch (err) {
      if (wrap)
        wrap.innerHTML =
          '<div class="row-card"><div class="rc-main"><div class="rc-title">调度状态读取失败</div>' +
          `<div class="rc-sub">${esc(err?.message || String(err))}</div></div></div>`;
    }
  }

  function renderSeqPanel() {
    const wrap = $('#seqPanel');
    if (!wrap || !seqCache) return;
    const d = seqCache;
    const cfg = d.config;
    const cooldownMin = Math.max(1, Math.round(cfg.cooldownMs / 60_000));
    const jitterPct = Math.round(cfg.cooldownJitter * 100);
    const srcText =
      d.source === 'gateway'
        ? `状态来自网关实时内存 · 127.0.0.1:${d.port}`
        : d.source === 'file'
          ? `网关未运行 · 显示上次落盘状态（${fmtTime(d.stateSavedAt)}）`
          : '网关未运行 · 还没有任何异常记录';

    const all = d.backends || [];

    /**
     * 状态分类：徽章、chips 计数、排序共用同一套判断。
     *
     * 以前徽章是一条 if-else 链、hot/attention 又各写一份 filter 条件，
     * 阈值一改要同步三处，漏一处就会出现「显示正常但其实在冷却」。
     */
    function kindOf(v) {
      if (v.blocked) return 'blocked';
      if (v.skipped) return 'cooling';
      /**
       * 冷却/熔断的剩余时间已归零时，不再算「不可用」。
       *
       * 网关的 `isAvailable()` 是 `Date.now() >= cooldownUntil`，到点就放行；
       * 但 circuit 字段要等下一次请求才翻回 closed。中间这段窗口里如果照旧
       * 显示「限流冷却 · 剩 0 分」，用户会以为还不能用（实测截图里三条都这样）。
       */
      const remain = Number(v.circuitRemainMs) || 0;
      if (v.circuit === 'cooldown' && remain > 0) return 'limited';
      if (v.circuit === 'open' && remain > 0) return 'circuit';
      if (v.circuit === 'half-open') return 'halfopen';
      if (v.consecutive > 0 || v.consecutiveFails > 0 || v.groups > 0) return 'counting';
      if (!v.inRoutes) return 'dead';
      return 'ok';
    }
    const isBad = (v) => kindOf(v) !== 'ok' && kindOf(v) !== 'dead';
    const attention = all.filter(isBad).length;

    const fmtMs = (x) => (typeof x === 'number' && x > 0 ? `${Math.round(x)}ms` : '—');
    const remainSpan = (ms, kind) =>
      `<span data-remain="${Math.max(0, Math.round(ms))}" data-kind="${kind}">${durText(ms)}</span>`;

    /** 状态徽章：只留结论 + 倒计时；计数值只在「计数中」出现一次（原来要横跨三列才拼得出来） */
    function badgeOf(v) {
      const k = kindOf(v);
      if (k === 'blocked') return `<span class="pill err">手动停用 · 剩 ${remainSpan(v.blockedRemainMs, 'manual')}</span>`;
      if (k === 'cooling') return `<span class="pill err">冷却 · 剩 ${remainSpan(v.cooldownRemainMs, 'cooldown')}</span>`;
      if (k === 'limited') return `<span class="pill err">限流冷却 · 剩 ${remainSpan(v.circuitRemainMs, 'circuit')}</span>`;
      if (k === 'circuit') return `<span class="pill warn">熔断 · 剩 ${remainSpan(v.circuitRemainMs, 'circuit')}</span>`;
      if (k === 'halfopen') return '<span class="pill warn">半开探测</span>';
      if (k === 'counting') {
        const n = Math.max(v.consecutive, v.consecutiveFails);
        return `<span class="pill warn">异常 ${n}/${cfg.groupSize}${v.groups > 0 ? ` · 已 ${v.groups} 组` : ''}</span>`;
      }
      if (k === 'dead') return '<span class="pill">路由已删</span>';
      return '<span class="pill ok">正常</span>';
    }

    /**
     * 成功率：百分数 + 原始成败。
     *
     * 分子分母必须与百分数同口径（都用 health 的 ok/fail）。曾经用 seq 的
     * okCount/failCount 配 health 的 successRate，出现「83% 88/110」这种
     * 自己除一下就对不上的显示（88/110 = 80%）。
     */
    function rateCell(v) {
      if (typeof v.successRate !== 'number') return '<span class="dim">无数据</span>';
      const pct = Math.round(v.successRate * 100);
      const tone = pct >= 95 ? 'ok' : pct >= 80 ? '' : 'err';
      const total = (v.healthOk || 0) + (v.healthFail || 0);
      const detail = total > 0 ? ` <span class="dim">${v.healthOk || 0}/${total}</span>` : '';
      return `<span class="seq-rate ${tone}">${pct}%</span>${detail}`;
    }

    const tipsOf = (v) => [
      `连续异常 ${v.consecutive}/${cfg.groupSize}`,
      `异常组 ${v.groups}/${cfg.groupThreshold}`,
      `熔断计数 ${v.consecutiveFails}`,
      `累计停用 ${v.enterCount || 0} 次`,
      `p95 ${fmtMs(v.p95)}`,
      `在途 ${v.inflight || 0}`,
      v.lastOkAt ? `最近成功 ${fmtTime(v.lastOkAt)}` : '',
      v.lastError ? `原始错误：${v.lastError}` : '',
    ].filter(Boolean).join(' · ');

    /** chips：点一下就筛，取代原来只有一个「显示全部」开关 */
    const FILTERS = [
      { id: 'all', label: '全部', test: () => true },
      { id: 'bad', label: '需关注', test: isBad },
      { id: 'cooling', label: '冷却/停用', test: (v) => ['blocked', 'cooling', 'limited'].includes(kindOf(v)) },
      { id: 'circuit', label: '熔断', test: (v) => ['circuit', 'halfopen'].includes(kindOf(v)) },
      { id: 'ok', label: '正常', test: (v) => kindOf(v) === 'ok' },
    ];

    function paintChips() {
      const box = $('#seqChips');
      if (!box) return;
      box.innerHTML = FILTERS.map((f) => {
        const n = all.filter(f.test).length;
        return `<button class="seq-chip ${seqFilter === f.id ? 'is-active' : ''} ${f.id === 'bad' && n ? 'has-bad' : ''}" data-filter="${f.id}">${f.label} <b>${n}</b></button>`;
      }).join('');
    }

    /**
     * 按**源名**分组。
     *
     * 不要用 target+源名做键：路由表里新旧两种引用方式并存——旧格式带
     * `target`（指向某个工具的源快照），新格式只带 `sourceId`（指向全局
     * 源管理，本就不属于任何 target）。混着分会把同一个源拆成两组
     * （实测 `188` 和 `188/workbuddy` 各一组），看着像两个源。
     */
    function groupBySource(rows) {
      const m = new Map();
      for (const v of rows) {
        const k = v.profile || '（未知源）';
        const g = m.get(k) ?? { profile: k, targets: new Set(), rows: [] };
        if (v.target) g.targets.add(v.target);
        g.rows.push(v);
        m.set(k, g);
      }
      return [...m.values()].map((g) => ({ ...g, targets: [...g.targets] }));
    }

    /** 分组是否展开：用户点过就按用户，没点过就「有异常才展开」 */
    const isOpen = (gid, hasBad) => (seqOpen.has(gid) ? seqOpen.get(gid) : hasBad);

    function paintSeqTable() {
      const host = $('#seqTableHost');
      if (!host) return;

      const f = FILTERS.find((x) => x.id === seqFilter) ?? FILTERS[0];
      const q = seqQuery.trim().toLowerCase();
      const rows = all.filter((v) => f.test(v)).filter((v) => {
        if (!q) return true;
        return `${v.target || ''} ${v.profile} ${v.model} ${(v.aliases || []).join(' ')}`.toLowerCase().includes(q);
      });

      if (!rows.length) {
        host.innerHTML = `<div class="seq-empty dim">${
          all.length ? '没有匹配的后端，换个筛选或清空搜索' : '还没有任何调度记录 —— 全部后端都在正常顺序调度'
        }</div>`;
        return;
      }

      const groups = groupBySource(rows);
      seqGroups = groups;
      const btnExpand = $('#seqExpandAll');
      if (btnExpand) {
        // 只要还有收起的组，按钮就是「全部展开」（点一下摊开所有源）
        const anyCollapsed = groups.some((g) => !isOpen(g.profile, g.rows.some(isBad)));
        btnExpand.textContent = anyCollapsed ? '全部展开' : '全部收起';
      }
      host.innerHTML = `<table class="seq-table">
        <thead><tr>
          <th>模型</th><th>状态</th>
          <th class="num" title="成功 / 总数（按请求去重；— = 还没有样本）">成功率</th>
          <th>最近失败</th><th>操作</th>
        </tr></thead>
        ${groups.map((g) => {
        const gid = g.profile;
        const bad = g.rows.filter(isBad);
        // 搜索时强制展开：否则命中项藏在折叠的组里，用户以为没搜到
        const collapsed = !q && !isOpen(gid, bad.length > 0);
        const summary = bad.length
          ? `<span class="pill err">${bad.length} 个异常</span>`
          : '<span class="dim">全部正常</span>';
        const body = collapsed ? '' : g.rows.map((v) => {
          const k = kindOf(v);
          const aliasText = v.aliases.length
            ? `被 ${esc(v.aliases.slice(0, 2).join('、'))}${v.aliases.length > 2 ? ` 等 ${v.aliases.length} 条路由` : ''} 使用`
            : '<span class="seq-warn">未被任何路由引用</span>';
          // 同名源同时挂在多个目标下时，行内标出属于哪个（否则看不出是两份配置）
          const crossTarget = g.targets.length > 1 && v.target
            ? `<span class="tag tag-sm">${esc(v.target)}</span> ` : '';
          const busy = ['blocked', 'cooling', 'limited', 'circuit', 'halfopen'].includes(k);
          const action = busy
            ? `<button class="btn btn-quiet btn-xs" data-act="reset" data-key="${esc(v.key)}" title="清掉这一条的异常计数、冷却与熔断">恢复</button>`
            : `<button class="btn btn-quiet btn-xs" data-act="block" data-key="${esc(v.key)}" title="手动停用 30 分钟（到期自动恢复）">停 30 分</button>`;
          return `
          <tr class="seq-row" data-key="${esc(v.key)}">
            <td class="mono seq-model">
              <div class="seq-model-name">${crossTarget}${esc(v.model)}</div>
              <div class="dim seq-model-sub">${aliasText}</div>
            </td>
            <td class="seq-state" title="${esc(tipsOf(v))}">
              <div>${badgeOf(v)}</div>
              ${v.errorText ? `<div class="seq-err" title="${esc(v.lastError)}">${esc(v.errorText)}</div>` : ''}
            </td>
            <td class="num">${rateCell(v)}</td>
            <td class="dim">${v.lastFailAt ? fmtTime(v.lastFailAt) : '—'}</td>
            <td class="seq-ops">${action}</td>
          </tr>
          <tr class="seq-detail" data-detail="${esc(v.key)}" hidden>
            <td colspan="5"><div class="seq-detail-body">${esc(tipsOf(v))}</div></td>
          </tr>`;
        }).join('');

        return `
        <tbody class="seq-group">
          <tr class="seq-group-head" data-group="${esc(gid)}">
            <td colspan="5">
              <span class="seq-caret">${collapsed ? '▸' : '▾'}</span>
              <b>${esc(g.profile)}</b>
              ${g.targets.length === 1 ? `<span class="tag tag-sm">${esc(g.targets[0])}</span>` : g.targets.length > 1 ? `<span class="tag tag-sm">${g.targets.length} 个目标</span>` : ''}
              <span class="dim">${g.rows.length} 个模型</span>
              ${summary}
            </td>
          </tr>
          ${body}
        </tbody>`;
      }).join('')}
      </table>`;
    }


    const isPri = (d.scheduling || 'priority') !== 'round-robin';
    const schedHint = isPri
      ? '按成员顺序用：前面的连不上才换下一个（默认，最省额度）'
      : '在可用后端之间轮转：适合多个源都稳定时分散压力（熔断/冷却中的仍排最后）';

    wrap.innerHTML = `
      <div class="row-card seq-card">
        <div class="rc-main">
          <div class="rc-head">
            <div class="rc-title">调度策略 <span class="pill">${d.routeCount} 条路由 · ${d.backendCount} 个后端</span></div>
            <div class="sched-switch">
              <button class="btn btn-sm ${isPri ? 'btn-primary' : 'btn-quiet'}" data-sched="priority">按序优先</button>
              <button class="btn btn-sm ${isPri ? 'btn-quiet' : 'btn-primary'}" data-sched="round-robin">轮转分摊</button>
            </div>
          </div>
          <div class="rc-sub">
            ${schedHint}。顺序就是每个成员的备用链（卡片上用「＋备用」加后端、↑ 调优先），改完点「追加到当前」写进路由表。
            失败先累计「连续异常」，满 <b>${cfg.groupSize}</b> 次记 1 组；组数到 <b>${cfg.groupThreshold}</b> 就停用该后端，冷却结束后自动归位。
            成功调用会清零连续异常，但不清已攒的组。
            遇到 <b>429</b> 限流时，后面还有成员就零延迟切换；走到最后一位才按 Retry-After 等一次再重试（欠费/配额型不重试）。
            流式请求在等首字节期间会发心跳保活，思考型模型再慢也不会被客户端误判成「已取消」。
          </div>
          <div class="seq-form">
            <div class="seq-fgroup">
              <div class="seq-fgroup-head">失败计数与冷却</div>
              <div class="seq-fgroup-body">
                <label class="seq-field">连续异常
                  <span class="seq-input"><input class="input input-sm" id="seqGroupSize" type="number" min="1" max="999" value="${cfg.groupSize}"><em>次 = 1 组</em></span>
                </label>
                <label class="seq-field">异常组阈值
                  <span class="seq-input"><input class="input input-sm" id="seqGroupThreshold" type="number" min="1" max="99" value="${cfg.groupThreshold}"><em>组后停用</em></span>
                </label>
                <label class="seq-field">停用时长
                  <span class="seq-input"><input class="input input-sm" id="seqCooldownMin" type="number" min="1" max="1440" value="${cooldownMin}"><em>分钟</em></span>
                </label>
                <label class="seq-field">冷却抖动
                  <span class="seq-input"><input class="input input-sm" id="seqJitterPct" type="number" min="0" max="50" step="1" value="${jitterPct}"><em>%</em></span>
                </label>
              </div>
            </div>
            <div class="seq-fgroup">
              <div class="seq-fgroup-head">超时</div>
              <div class="seq-fgroup-body">
                <label class="seq-field" title="发完请求后等上游吐出第一个字节的上限。思考型模型/长上下文常要 20~40s，压太短会被当成失败（界面会显示「用户已取消」）">首字节超时
                  <span class="seq-input"><input class="input input-sm" id="seqFirstByteSec" type="number" min="1" max="3600" value="${Math.round((d.timeouts?.firstByteTimeoutMs ?? 45000) / 1000)}"><em>秒</em></span>
                </label>
                <label class="seq-field" title="建连（TCP/TLS 握手）超时。连不上说明后端不可达，快速换下一个源">建连超时
                  <span class="seq-input"><input class="input input-sm" id="seqConnectSec" type="number" min="1" max="300" value="${Math.round((d.timeouts?.connectTimeoutMs ?? 10000) / 1000)}"><em>秒</em></span>
                </label>
              </div>
            </div>
            <div class="seq-fgroup">
              <div class="seq-fgroup-head">429 限流</div>
              <div class="seq-fgroup-body">
                <label class="seq-field" title="遇到 429 限流时的原地重试次数。只在「后面没有可切换成员」时才会真的等：有备胎就零延迟切换，干等只会拖慢。0 = 关闭（立刻切换）">重试次数
                  <span class="seq-input"><input class="input input-sm" id="seqRateRetry" type="number" min="0" max="5" value="${d.rate?.retries ?? 1}"><em>次</em></span>
                </label>
                <label class="seq-field" title="单次等待上限。上游 Retry-After 超过它就放弃等待，直接切换或返回错误（等 30 秒不如让客户端早知道）">等待上限
                  <span class="seq-input"><input class="input input-sm" id="seqRateMaxWaitSec" type="number" min="1" max="60" value="${Math.round((d.rate?.maxWaitMs ?? 5000) / 1000)}"><em>秒</em></span>
                </label>
              </div>
            </div>
            <div class="seq-btns">
              <button class="btn btn-primary btn-sm" id="seqSave">保存</button>
              <button class="btn btn-quiet btn-sm" id="seqDefaults">填入默认</button>
              <button class="btn btn-danger-quiet btn-sm" id="seqReset">全部恢复</button>
            </div>
          </div>
          <div class="seq-meta dim">${esc(srcText)}${d.configured ? '' : ' · 当前是默认值（还没保存过）'}</div>
        </div>
      </div>

      <div class="row-card seq-card">
        <div class="rc-main">
          <div class="rc-title">模型状态 <span class="pill ${attention ? 'warn' : ''}">${attention ? `${attention} 个需关注` : '全部正常'}</span></div>
          <div class="rc-sub">按源分组，只留结论：状态 + 失败原因。成功率是请求级的（成功/总数，— = 还没样本）；点某一行看连续异常、异常组、p95 等细节。</div>
          <div class="seq-toolbar">
            <div class="seq-chips" id="seqChips"></div>
            <input class="input input-sm seq-search" id="seqSearch" placeholder="搜索源 / 模型 / 路由" value="${esc(seqQuery)}" spellcheck="false">
            <button class="btn btn-quiet btn-xs" id="seqExpandAll" title="展开或收起全部源分组">全部展开</button>
          </div>
          <div class="seq-table-wrap" id="seqTableHost"></div>
        </div>
      </div>`;

    const readNum = (sel, dflt, min, max) => {
      const n = Math.round(Number($(sel)?.value));
      if (!Number.isFinite(n)) return dflt;
      return Math.min(max, Math.max(min, n));
    };

    $('#seqSave').onclick = () =>
      void guarded(async () => {
        const patch = {
          groupSize: readNum('#seqGroupSize', cfg.groupSize, 1, 999),
          groupThreshold: readNum('#seqGroupThreshold', cfg.groupThreshold, 1, 99),
          cooldownMs: readNum('#seqCooldownMin', cooldownMin, 1, 1440) * 60_000,
          cooldownJitter: readNum('#seqJitterPct', jitterPct, 0, 50) / 100,
          // 传输层时间预算（写 routes.json 顶层，网关下一个请求即生效）
          firstByteTimeoutMs:
            readNum('#seqFirstByteSec', Math.round((d.timeouts?.firstByteTimeoutMs ?? 45000) / 1000), 1, 3600) * 1000,
          connectTimeoutMs:
            readNum('#seqConnectSec', Math.round((d.timeouts?.connectTimeoutMs ?? 10000) / 1000), 1, 300) * 1000,
          // 429 限流重试（顶层字段，同样是下一个请求即生效）
          rateRetry: readNum('#seqRateRetry', d.rate?.retries ?? 1, 0, 5),
          rateRetryMaxWaitMs:
            readNum('#seqRateMaxWaitSec', Math.round((d.rate?.maxWaitMs ?? 5000) / 1000), 1, 60) * 1000,
        };
        const r = await call(api.seqSave(patch));
        toast(
          'ok',
          '调度策略已保存',
          r.changed.length ? `改动 ${r.changed.length} 项 · 下一个请求即生效，不用重启网关` : '参数没有变化',
        );
        await loadSeqPanel();
      });

    $('#seqDefaults').onclick = () => {
      const dflt = d.defaults;
      $('#seqGroupSize').value = dflt.groupSize;
      $('#seqGroupThreshold').value = dflt.groupThreshold;
      $('#seqCooldownMin').value = Math.round(dflt.cooldownMs / 60_000);
      $('#seqJitterPct').value = Math.round(dflt.cooldownJitter * 100);
      const t = d.timeoutDefaults || {};
      if ($('#seqFirstByteSec')) $('#seqFirstByteSec').value = Math.round((t.firstByteTimeoutMs ?? 45000) / 1000);
      if ($('#seqConnectSec')) $('#seqConnectSec').value = Math.round((t.connectTimeoutMs ?? 10000) / 1000);
      const rd = d.rateDefaults || {};
      if ($('#seqRateRetry')) $('#seqRateRetry').value = rd.retries ?? 1;
      if ($('#seqRateMaxWaitSec')) $('#seqRateMaxWaitSec').value = Math.round((rd.maxWaitMs ?? 5000) / 1000);
      toast('ok', '已填入默认值', '点「保存」才会写进路由表');
    };

    $('#seqReset').onclick = () =>
      void guarded(async () => {
        if (
          !window.confirm(
            '把全部模型的异常计数、冷却与熔断状态清零？\n冷却/熔断中的模型会立刻回到调度顺序（上游若仍限流，会重新累计）。',
          )
        )
          return;
        const r = await call(api.seqReset());
        toast('ok', '已全部恢复', r.message);
        await loadSeqPanel();
      });

    // 首屏绘制：chips 与表格分开画，后面筛选取只重绘表格区
    paintChips();
    paintSeqTable();

    $('#seqChips').onclick = (e) => {
      const b = e.target.closest('[data-filter]');
      if (!b || b.dataset.filter === seqFilter) return;
      seqFilter = b.dataset.filter;
      paintChips();
      paintSeqTable();
    };

    // 搜索只重绘表格区：整块重建会把输入框一起换掉，每敲一个字就丢焦点
    $('#seqSearch').oninput = (e) => {
      seqQuery = e.target.value;
      paintSeqTable();
    };

    // 一次点击同时覆盖「折叠分组」「展开行细节」「行内恢复/停用」三种意图
    $('#seqTableHost').onclick = (e) => {
      const head = e.target.closest('.seq-group-head');
      if (head) {
        const gid = head.dataset.group;
        const g = seqGroups.find((x) => x.profile === gid);
        if (!g) return;
        seqOpen.set(gid, !isOpen(gid, g.rows.some(isBad)));
        paintSeqTable();
        return;
      }
      const btn = e.target.closest('[data-act]');
      if (btn) {
        void guarded(async () => {
          const key = btn.dataset.key;
          if (btn.dataset.act === 'reset') {
            const r = await call(api.seqReset(key));
            toast('ok', '已恢复', r.message);
          } else {
            const r = await call(api.seqBlock(key, 30));
            toast(r.ok ? 'ok' : 'err', r.ok ? '已停用' : '停用失败', r.message);
          }
          await loadSeqPanel();
        });
        return;
      }
      const row = e.target.closest('.seq-row');
      if (row) {
        const detail = row.nextElementSibling;
        if (detail?.classList.contains('seq-detail')) detail.hidden = !detail.hidden;
      }
    };

    $('#seqExpandAll').onclick = () => {
      const anyCollapsed = seqGroups.some((g) => !isOpen(g.profile, g.rows.some(isBad)));
      for (const g of seqGroups) seqOpen.set(g.profile, anyCollapsed);
      paintSeqTable();
    };

    // 调度模式：即点即生效（写 routes.json 顶层，网关下一个请求就按新策略）
    wrap.querySelectorAll('[data-sched]').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const mode = btn.dataset.sched;
          if (mode === (d.scheduling || 'priority')) return;
          await call(api.schedulingSet(mode));
          toast('ok', `已切换为${mode === 'priority' ? '按序优先' : '轮转分摊'}`, '下一个请求即生效，不用重启网关');
          await loadSeqPanel();
        });
    });

    startSeqTicker();
  }

  /**
   * 冷却倒计时：纯前端每秒递减，不请求网关。
   * 以前要手动刷新才看得到剩余时间变化，而 2.5 小时的冷却几乎没人会去刷新。
   */
  let seqTicker = null;
  function startSeqTicker() {
    if (seqTicker) return;
    seqTicker = setInterval(() => {
      if (document.hidden) return;
      let expired = false;
      document.querySelectorAll('[data-remain]').forEach((el) => {
        const old = Number(el.dataset.remain);
        if (!Number.isFinite(old)) return;
        const left = old - 1000;
        el.dataset.remain = String(Math.max(0, left));
        if (left <= 0) {
          if (old > 0) expired = true;
          el.textContent = '即将恢复';
        } else {
          el.textContent = durText(left);
        }
      });
      // 有倒计时走完：重新拉一次状态，让该后端回到正常/重新计时
      if (expired) void loadSeqPanel();
    }, 1000);
  }

  async function loadCombos() {
    try {
      comboCache = await call(api.comboList());
    } catch (err) {
      reportError(err);
    }
    // 先拿调度状态：组合卡片的成员链要按状态点标出「谁在冷却」
    await loadSeqPanel();
    renderCombos();
  }

  /** 试跑：经网关发一次最小请求，结果内联在卡片里（不需要先追加进 models.json） */
  async function doTestCombo(card, name) {
    const box = card.querySelector('.combo-test-result');
    if (!box) return;
    box.hidden = false;
    box.className = 'combo-test-result is-pending';
    box.textContent = '试跑中…（经网关发一次最小请求）';
    try {
      const r = await call(api.comboTest(name));
      box.className = `combo-test-result ${r.ok ? 'is-ok' : 'is-err'}`;
      const lines = [`${r.ok ? '✓' : '✗'} ${r.message}`];
      for (const a of r.attempts || []) lines.push(`· ${a}`);
      // 协议不匹配时把「谁只支持什么」摊开，而不是只说一句失败
      for (const b of r.blocks || []) {
        lines.push(`· ${b.profile}/${b.model} 只支持 ${(b.protocols || []).join('/') || '未知'}`);
      }
      if (r.blocks && r.blocks.length) {
        lines.push('→ 到「源 → 模型协议」把上面的模型标成它实际支持的协议，或给组合换一个成员');
      }
      if (r.needsGateway) lines.push('→ 先启动网关再试（图片页有「启动网关」，或命令行 wb-switch gateway start）');
      box.innerHTML = lines.map((l) => esc(l)).join('<br>');
    } catch (err) {
      box.className = 'combo-test-result is-err';
      box.textContent = `✗ 试跑失败：${err?.message || String(err)}`;
    }
  }

  /** 组合成员在调度状态表里的对应行（没有记录返回 null） */
  function findSeqState(profile, model) {
    const list = seqCache?.backends;
    if (!list) return null;
    return list.find((v) => v.profile === profile && v.model === model) || null;
  }

  function renderCombos() {
    const wrap = $('#comboList');
    if (!comboCache.length) {
      wrap.innerHTML =
        '<div class="row-card"><div class="rc-main"><div class="rc-title">还没有组合</div>' +
        '<div class="rc-sub">组合把多个源的模型聚合成一个名字；点右上角「新建组合」开始</div></div></div>';
      return;
    }
    wrap.innerHTML = comboCache
      .map((c) => {
        const problems = (c.lint || []).filter((x) => x.problems && x.problems.length);
        const lintHtml = problems.length
          ? `<span class="pill warn" title="${esc(problems.map((p) => `${p.alias}: ${p.problems.join('; ')}`).join('\n'))}">${problems.length} 个问题</span>`
          : '';
        const members = (c.members || [])
          .map((m, i) => {
            // 别名以「组合名-」开头时拆开展示：前缀弱化、模型名部分正常
            const prefix = `${c.name}-`;
            const isPrefixed = m.alias.startsWith(prefix);
            const aliasHtml = isPrefixed
              ? `<span class="mono combo-alias"><span class="combo-alias-prefix">${esc(prefix)}</span>${esc(m.alias.slice(prefix.length))}</span>`
              : `<span class="mono">${esc(m.alias)}</span>`;
            const srcs = m.sources || [];
            // 后端链按顺序展示：第 1 个是主用，后面的逐个兜底（就是顺序调度的顺序）
            const hops = srcs
              .map((s, si) => {
                const multi = srcs.length > 1;
                const tools = multi
                  ? `<button class="chain-btn chain-up" data-idx="${si}" title="上移（更优先）"${si === 0 ? ' disabled' : ''}>↑</button>` +
                    `<button class="chain-btn chain-rm" data-idx="${si}" title="移除该后端">✕</button>`
                  : '';
                const protoTag = s.protocols?.length
                  ? `<span class="chain-proto" title="该后端钉死了协议：${esc(s.protocols.join(' / '))}（不跟随源设置）">${esc(s.protocols.join('/'))}</span>`
                  : '';
                // 当下状态点：看组合时要能判断「这条链现在第几个还能用」
                const st = findSeqState(s.profile, s.model);
                const dot =
                  st && (st.blocked || st.skipped)
                    ? `<span class="chain-dot is-err" title="${st.blocked ? '手动停用中' : '异常冷却中'}，调度会跳过它"></span>`
                    : st && (st.circuit === 'open' || st.circuit === 'cooldown')
                      ? `<span class="chain-dot is-warn" title="单后端熔断/限流冷却中"></span>`
                      : '';
                return `<span class="chain-hop${si === 0 ? ' is-primary' : ''}">${si > 0 ? '<span class="chain-arrow">→</span>' : ''}<span class="chain-name" title="${esc(s.profile)}/${esc(s.model)}">${esc(s.profile)}/${esc(s.model)}</span>${dot}${protoTag}${tools}</span>`;
              })
              .join('');
            return `
        <div class="combo-member" data-alias="${esc(m.alias)}">
          <span class="combo-idx">${i + 1}</span>
          ${aliasHtml}
          <span class="combo-chain">${hops}</span>
          <button class="btn btn-quiet btn-xs combo-add-backend" title="给这个模型加一个备用源（排在链尾，前面的都失败才用它）">＋备用</button>
          <button class="icon-btn combo-del-member" title="移除成员">✕</button>
        </div>`;
          })
          .join('');
        const appended = c.inSync || (state.overview?.state?.appended || []).includes(c.name);
        // 策略摘要：一眼能看出「这个组合现在按什么规则选模型」
        const st = c.strategy || null;
        const isSmart = st?.mode === 'smart';
        const ruleCount = st?.smart?.rules?.length || 0;
        const clf = st?.smart?.classifier || '';
        const strategyText = isSmart
          ? [
              ruleCount ? `${ruleCount} 条规则` : '无规则',
              clf ? `分类 ${clf}` : '不调分类模型',
              `默认 → ${st.smart?.defaultTarget || '未设置'}`,
            ].join(' · ')
          : '成员顺序即优先级，失败按备用链往后切';
        return `
      <div class="row-card combo-card" data-name="${esc(c.name)}">
        <div class="rc-main">
          <div class="rc-title">${esc(c.name)} ${lintHtml}${appended ? '<span class="pill">已追加</span>' : ''}</div>
          <div class="rc-sub">${esc(c.description || '')} · ${c.members.length} 个成员 · 在 WorkBuddy 里是 1 个模型「${esc(c.name)}」</div>
          <div class="combo-members">${members}</div>
          <div class="combo-strategy-line">
            <span class="pill ${isSmart ? 'ok' : ''}">${isSmart ? '智能分流' : '按成员顺序'}</span>
            <span class="dim combo-strategy-sub" title="${esc(strategyText)}">${esc(strategyText)}</span>
            ${isSmart ? '' : '<button class="btn btn-quiet btn-xs combo-suggest" title="按成员名推荐一套分流规则（图片 / 长文 / 代码），之后还能改">一键分流</button>'}
            <button class="btn btn-quiet btn-xs combo-strategy-btn" title="设置这个组合的模式、分类模型与路由规则">配置策略</button>
          </div>
          <div class="combo-test-result" hidden></div>
        </div>
        <div class="combo-actions">
          <button class="btn btn-primary btn-sm combo-apply">追加到当前</button>
          <button class="btn btn-quiet btn-sm combo-test" title="经网关发一次最小请求，验证这条链路现在通不通（不需要先追加）">试跑</button>
          ${appended ? '<button class="btn btn-quiet btn-sm combo-undo">撤回追加</button>' : ''}
          <button class="btn btn-quiet btn-sm combo-edit">修改</button>
          <button class="btn btn-quiet btn-sm combo-add">添加成员</button>
          <button class="btn btn-danger-quiet btn-sm combo-del">删除</button>
        </div>
      </div>`;
      })
      .join('');

    wrap.querySelectorAll('.combo-card').forEach((card) => {
      const name = card.dataset.name;
      card.querySelector('.combo-apply').onclick = () =>
        void guarded(async () => {
          const r = await call(api.comboApply(name));
          toast('ok', `已追加组合模型「${r.name}」`, `WorkBuddy 新增 1 个模型 · 当前共 ${r.total} 个条目`);
          await reload();
          await loadCombos();
        });
      card.querySelector('.combo-add').onclick = () => openComboAddMemberModal(name);
      card.querySelector('.combo-test').onclick = () => void doTestCombo(card, name);
      card.querySelector('.combo-strategy-btn').onclick = () => openComboStrategyModal(name);
      const suggestBtn = card.querySelector('.combo-suggest');
      if (suggestBtn)
        suggestBtn.onclick = () =>
          void guarded(async () => {
            const r = await call(api.comboStrategySuggest(name));
            if (!r?.strategy) {
              toast('warn', '建议先保持顺序', (r?.summary || []).join('；'));
              return;
            }
            if (!window.confirm(`按成员推断出这套分流：\n\n${(r.summary || []).join('\n')}\n\n直接应用？之后可以点「配置策略」再改。`))
              return;
            await call(api.comboStrategySet(name, r.strategy));
            toast('ok', `「${name}」已切成智能分流`, (r.summary || [])[0] || '');
            await loadCombos();
          });
      const undoBtn = card.querySelector('.combo-undo');
      if (undoBtn)
        undoBtn.onclick = () =>
          void guarded(async () => {
            if (
              !window.confirm(
                `撤回「${name}」的追加？\n将从 models.json 移除它写入的模型条目、清理对应网关路由，当前源不受影响。`,
              )
            )
              return;
            const r = await call(api.comboUndo(name));
            toast(
              'ok',
              `已撤回「${r.name}」`,
              r.removed.length ? `移除 ${r.removed.length} 个条目 · 剩余 ${r.total}` : '没有要移除的条目',
            );
            await reload();
            await loadCombos();
          });
      const editBtn = card.querySelector('.combo-edit');
      if (editBtn) editBtn.onclick = () => openComboEditModal(name);
      card.querySelector('.combo-del').onclick = () =>
        void guarded(async () => {
          if (!window.confirm(`删除组合「${name}」？（已追加进 models.json 的模型不受影响）`)) return;
          await call(api.comboDelete(name));
          toast('ok', '组合已删除');
          await loadCombos();
          api.refreshTray();
        });
    });
    wrap.querySelectorAll('.combo-del-member').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const card = btn.closest('.combo-card');
          const alias = btn.closest('.combo-member').dataset.alias;
          if (!window.confirm(`从「${card.dataset.name}」移除成员「${alias}」？`)) return;
          await call(api.comboRemoveMember(card.dataset.name, alias));
          toast('ok', '成员已移除');
          await loadCombos();
        });
    });

    // 备用链操作：＋备用 / ↑ 上移 / ✕ 移除后端
    wrap.querySelectorAll('.combo-add-backend').forEach((btn) => {
      btn.onclick = () => {
        const member = btn.closest('.combo-member');
        openComboBackendModal(btn.closest('.combo-card').dataset.name, member.dataset.alias);
      };
    });
    wrap.querySelectorAll('.chain-up').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const member = btn.closest('.combo-member');
          const idx = Number(btn.dataset.idx);
          await call(api.comboBackendMove(member.closest('.combo-card').dataset.name, member.dataset.alias, idx, idx - 1));
          await loadCombos();
        });
    });
    wrap.querySelectorAll('.chain-rm').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const member = btn.closest('.combo-member');
          const name = member.closest('.combo-card').dataset.name;
          const idx = Number(btn.dataset.idx);
          if (!window.confirm(`从「${member.dataset.alias}」的备用链里移除这个后端？`)) return;
          await call(api.comboBackendRemove(name, member.dataset.alias, idx));
          toast('ok', '后端已移除');
          await loadCombos();
        });
    });
  }

  /**
   * 组合策略弹窗：模式 + 智能规则 + 调用参数覆盖。
   *
   * 规则表刻意做成「意图 / 关键词 / 目标 / 类型 / 优先级」五列，而不是
   * 可视化流程编排：网关的决策是**线性匹配**（priority 升序，第一个命中），
   * 画成分支图会假装支持代码里没有的能力。表格与执行模型一一对应，
   * 用户改完能准确预期行为。
   */
  function openComboStrategyModal(comboName) {
    const combo = (comboCache || []).find((c) => c.name === comboName);
    if (!combo) return;
    const memberAliases = (combo.members || []).map((m) => m.alias);
    const st = combo.strategy || null;
    const smart = st?.smart || null;
    const policy = st?.policy || {};
    let mode = st?.mode === 'smart' ? 'smart' : 'sequential';

    /**
     * 规则行：只暴露「什么条件 → 用谁」。
     *
     * 意图与优先级不再让用户填：意图由条件自动生成（分类器只把它当标签），
     * 优先级 = 行号顺序（上下移即可）。旧数据里更复杂的 when（正则、
     * imageParams…）不展开编辑，标成「高级条件（原样保留）」，保存时原样带回。
     */
    const ruleCondOf = (r) => {
      const when = r.when || null;
      if (!when) return 'classify';
      const keys = Object.keys(when);
      if (keys.length === 1 && keys[0] === 'keywords') return 'keywords';
      if (keys.length === 1 && keys[0] === 'hasImage' && when.hasImage === true) return 'image';
      if (keys.length === 1 && keys[0] === 'minChars') return 'long';
      return 'advanced';
    };

    /** 路由清单异步到达后补进下拉；成员永远排在前面 */
    let routeList = [];
    const targetOptions = (value) => {
      const seen = new Set();
      const out = [];
      for (const a of memberAliases) {
        seen.add(a.toLowerCase());
        out.push(`<option value="${esc(a)}"${value === a ? ' selected' : ''}>${esc(a)}（成员）</option>`);
      }
      for (const r of routeList) {
        if (seen.has(r.alias.toLowerCase())) continue;
        seen.add(r.alias.toLowerCase());
        out.push(
          `<option value="${esc(r.alias)}"${value === r.alias ? ' selected' : ''}>${esc(r.alias)}（${r.kind === 'image' ? '图片路由' : '外部路由'}）</option>`,
        );
      }
      if (value && !seen.has(value.toLowerCase())) {
        out.push(`<option value="${esc(value)}" selected>${esc(value)}（外部）</option>`);
      }
      return out.join('');
    };

    const ruleRow = (r) => {
      const when = r.when || null;
      const cond = ruleCondOf(r);
      const conds = [
        ['keywords', '包含关键词'],
        ['image', '带图片输入'],
        ['long', '文本长度 ≥'],
        ['classify', '仅靠分类识别'],
        ...(cond === 'advanced' ? [['advanced', '高级条件（原样保留）']] : []),
      ]
        .map(([v, label]) => `<option value="${v}"${cond === v ? ' selected' : ''}>${label}</option>`)
        .join('');
      return `
      <tr class="st-rule" data-when="${esc(when ? JSON.stringify(when) : '')}" data-intent="${esc(r.intent || '')}">
        <td class="st-when-cell">
          <div class="st-when-row">
            <select class="input input-sm st-cond">${conds}</select>
            <input class="input input-sm st-keywords" value="${esc((when?.keywords || []).join('，'))}" placeholder="画图，生成图片" spellcheck="false">
            <span class="seq-input st-long"><input class="input input-sm st-minchars" type="number" min="1" max="1000000" value="${when?.minChars ?? 1500}"><em>字</em></span>
            <span class="dim st-adv">${cond === 'advanced' ? esc(Object.keys(when || {}).join(' + ')) : ''}</span>
          </div>
        </td>
        <td><select class="input input-sm st-target">${targetOptions(r.target || memberAliases[0] || '')}</select></td>
        <td><label class="st-kind-wrap" title="勾选后这条请求按图片接口转发（/images/generations|edits）"><input type="checkbox" class="st-kind"${r.kind === 'image' ? ' checked' : ''}> 图片接口</label></td>
        <td class="st-order">
          <span class="st-order-btns">
            <button class="icon-btn st-up" title="上移（更先匹配）">↑</button>
            <button class="icon-btn st-down" title="下移">↓</button>
            <button class="icon-btn st-rm" title="删除该规则">✕</button>
          </span>
        </td>
      </tr>`;
    };

    const body = `
      <div class="form-col strategy-modal">
        <div class="seg" id="stModeRow">
          <button class="${mode === 'sequential' ? 'on' : ''}" data-mode="sequential">按成员顺序</button>
          <button class="${mode === 'smart' ? 'on' : ''}" data-mode="smart">智能分流</button>
        </div>
        <div class="rc-sub">
          按成员顺序：成员 1 → 2 → 3，失败按备用链往后切（最省额度）。<br>
          智能分流：先说好「什么请求用哪个成员」，判断不了的走默认成员。可以一键生成再改。
        </div>

        <div id="stSmartBox" ${mode === 'smart' ? '' : 'hidden'}>
          <div class="st-suggest">
            <div class="st-suggest-main">
              <b>一键推荐</b>
              <span class="dim">按成员名称和模型自动判断：谁能画图、谁适合长文/代码、其余走谁</span>
            </div>
            <button class="btn btn-primary btn-sm" id="stSuggest">生成配置</button>
            <div class="dim st-suggest-why" id="stSuggestWhy" hidden></div>
          </div>

          <label class="seq-field st-default-field" title="所有规则都没命中时走哪个成员">默认走
            <input class="input input-sm" id="stDefault" list="stTargets" value="${esc(smart?.defaultTarget || memberAliases[0] || '')}" placeholder="成员名" spellcheck="false">
          </label>
          <datalist id="stRouteAliases"></datalist>
          <datalist id="stTargets"></datalist>

          <div class="st-rules-head">
            <b>什么时候用哪个成员</b>
            <span class="dim">从上往下匹配，命中一条就停；没命中就走上面的「默认走」</span>
            <button class="btn btn-quiet btn-xs" id="stAddRule">＋ 加一条</button>
          </div>
          <table class="st-table">
            <thead><tr>
              <th>当…</th><th>用这个成员</th><th>类型</th><th></th>
            </tr></thead>
            <tbody id="stRuleBody">${(smart?.rules || []).map(ruleRow).join('')}</tbody>
          </table>
          <div class="rc-sub" id="stRuleEmpty" ${(smart?.rules || []).length ? 'hidden' : ''}>
            还没有规则：所有请求都会走默认成员。想要图片 / 长文自动分流，点上面的「生成配置」。
          </div>

          <details class="st-advanced">
            <summary>高级：分类模型与兜底（可选）</summary>
            <div class="st-grid">
              <label class="seq-field" title="必须是已有路由的模型名（通常是便宜快的小模型）。留空 = 只按规则直判，不额外调用模型">分类模型
                <input class="input input-sm" id="stClassifier" list="stRouteAliases" value="${esc(smart?.classifier || '')}" placeholder="留空则不调用" spellcheck="false">
              </label>
              <label class="seq-field" title="分类请求超过这个时间就按「失败兜底」处理，不拖住主请求">分类超时
                <span class="seq-input"><input class="input input-sm" id="stTimeout" type="number" min="200" max="30000" value="${smart?.timeoutMs ?? 2000}"><em>ms</em></span>
              </label>
              <label class="seq-field" title="分类失败、超时、输出无法解析时怎么办">失败兜底
                <select class="input input-sm" id="stOnError">
                  <option value="default"${(smart?.onError ?? 'default') === 'default' ? ' selected' : ''}>用默认成员</option>
                  <option value="first"${smart?.onError === 'first' ? ' selected' : ''}>用第一个成员</option>
                  <option value="fail"${smart?.onError === 'fail' ? ' selected' : ''}>直接报错</option>
                </select>
              </label>
            </div>
            <div class="rc-sub">填了分类模型：规则都没命中时会先让它判断一次（灰区语义，如「这段算闲聊还是推理」）。留空则不花这次调用。</div>
          </details>
        </div>

        <details class="st-policy">
          <summary>调用参数覆盖（可选，留空即继承全局）</summary>
          <div class="st-grid">
            <label class="seq-field">调度
              <select class="input input-sm" id="stScheduling">
                <option value="">继承全局</option>
                <option value="priority"${policy.scheduling === 'priority' ? ' selected' : ''}>按序优先</option>
                <option value="round-robin"${policy.scheduling === 'round-robin' ? ' selected' : ''}>轮转分摊</option>
              </select>
            </label>
            <label class="seq-field" title="单后端瞬时类失败的重试次数">重试次数
              <input class="input input-sm" id="stRetry" type="number" min="0" max="100" value="${policy.retry ?? ''}" placeholder="继承">
            </label>
            <label class="seq-field" title="429 限流的原地重试次数">429 重试
              <input class="input input-sm" id="stRateRetry" type="number" min="0" max="5" value="${policy.rateRetry ?? ''}" placeholder="继承">
            </label>
            <label class="seq-field" title="整条链的时间预算">时间预算
              <span class="seq-input"><input class="input input-sm" id="stBudget" type="number" min="1" max="1800" value="${policy.budgetMs ? Math.round(policy.budgetMs / 1000) : ''}" placeholder="继承"><em>秒</em></span>
            </label>
          </div>
        </details>
      </div>`;

    openModal({
      title: `策略 · ${comboName}`,
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '保存策略',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const box = $('#modalBody');
              const readNum = (sel) => {
                const v = box.querySelector(sel).value.trim();
                return v === '' ? undefined : Number(v);
              };

              const nextPolicy = {};
              const scheduling = box.querySelector('#stScheduling').value;
              if (scheduling) nextPolicy.scheduling = scheduling;
              const retry = readNum('#stRetry');
              if (retry !== undefined && Number.isFinite(retry)) nextPolicy.retry = retry;
              const rateRetry = readNum('#stRateRetry');
              if (rateRetry !== undefined && Number.isFinite(rateRetry)) nextPolicy.rateRetry = rateRetry;
              const budgetSec = readNum('#stBudget');
              if (budgetSec !== undefined && Number.isFinite(budgetSec) && budgetSec > 0) {
                nextPolicy.budgetMs = Math.round(budgetSec * 1000);
              }

              let payload = null;
              if (mode === 'smart') {
                const rows = [...box.querySelectorAll('.st-rule')];
                const rules = [];
                const usedIntents = new Set();
                for (let i = 0; i < rows.length; i++) {
                  const tr = rows[i];
                  const cond = tr.querySelector('.st-cond').value;
                  const target = tr.querySelector('.st-target').value.trim();
                  if (!target) {
                    toast('err', '规则还差一项', `第 ${i + 1} 条规则没有选成员。`);
                    return;
                  }
                  let when;
                  if (cond === 'keywords') {
                    const keywords = tr
                      .querySelector('.st-keywords')
                      .value.split(/[，,]/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    if (!keywords.length) {
                      toast('err', '规则还差一项', `第 ${i + 1} 条规则选了「包含关键词」，但没填关键词。`);
                      return;
                    }
                    when = { keywords };
                  } else if (cond === 'image') {
                    when = { hasImage: true };
                  } else if (cond === 'long') {
                    const n = Number(tr.querySelector('.st-minchars').value);
                    when = { minChars: Number.isFinite(n) && n > 0 ? Math.floor(n) : 1500 };
                  } else if (cond === 'advanced') {
                    try {
                      when = JSON.parse(tr.dataset.when || 'null') || undefined;
                    } catch {
                      when = undefined;
                    }
                  }
                  // 意图由条件生成：分类模型只需要一个稳定标签，用户不用理解它
                  const originalIntent = (tr.dataset.intent || '').trim();
                  let intent =
                    originalIntent ||
                    (cond === 'image'
                      ? 'image'
                      : cond === 'long'
                        ? 'long_text'
                        : cond === 'keywords'
                          ? `kw_${when.keywords[0]}`
                          : `intent_${i + 1}`);
                  while (usedIntents.has(intent)) intent = `${intent}_2`;
                  usedIntents.add(intent);
                  rules.push({
                    intent,
                    target,
                    priority: (i + 1) * 10,
                    ...(tr.querySelector('.st-kind').checked ? { kind: 'image' } : {}),
                    ...(when ? { when } : {}),
                  });
                }
                const classifier = box.querySelector('#stClassifier').value.trim();
                const defaultTarget = box.querySelector('#stDefault').value.trim();
                if (!defaultTarget) {
                  toast('err', '还要选默认成员', '规则没命中时得有地方可走。');
                  return;
                }
                if (!classifier && !rules.length) {
                  toast('err', '还没有分流规则', '至少加一条规则，或在下面的高级里选一个分类模型。');
                  return;
                }
                payload = {
                  mode: 'smart',
                  smart: {
                    classifier,
                    timeoutMs: Number(box.querySelector('#stTimeout').value) || 2000,
                    onError: box.querySelector('#stOnError').value,
                    defaultTarget,
                    ...(smart?.prompt ? { prompt: smart.prompt } : {}),
                    rules,
                  },
                  ...(Object.keys(nextPolicy).length ? { policy: nextPolicy } : {}),
                };
              } else if (Object.keys(nextPolicy).length) {
                payload = { mode: 'sequential', policy: nextPolicy, ...(smart ? { smart } : {}) };
              } else if (smart) {
                // 切回顺序但保留已配规则：下次切回智能可恢复，不静默清空
                payload = { mode: 'sequential', smart };
              }

              const r = await call(api.comboStrategySet(comboName, payload));
              const problems = (r.lint || []).filter((x) => x.problems && x.problems.length);
              if (problems.length) {
                toast('warn', '策略已保存，但有配置问题', problems.map((p) => `${p.alias}: ${p.problems[0]}`).join('；'));
              } else {
                toast('ok', '策略已保存', payload?.mode === 'smart' ? '下一个请求起按智能规则分流' : '按成员顺序调度');
              }
              closeModal();
              await loadCombos();
            }),
        },
      ],
    });

    // ── 交互：模式切换 / 加删规则 / 候选清单 ──
    const box = $('#modalBody');
    const syncMode = () => {
      box.querySelectorAll('#stModeRow button').forEach((b) => {
        b.classList.toggle('on', b.dataset.mode === mode);
      });
      box.querySelector('#stSmartBox').hidden = mode !== 'smart';
    };
    box.querySelectorAll('#stModeRow button').forEach((b) => {
      b.onclick = () => {
        mode = b.dataset.mode === 'smart' ? 'smart' : 'sequential';
        syncMode();
      };
    });

    const ruleBody = box.querySelector('#stRuleBody');
    const refreshEmpty = () => {
      box.querySelector('#stRuleEmpty').hidden = ruleBody.querySelectorAll('.st-rule').length > 0;
    };
    /** 条件类型切换时只显示对应的输入框，避免一屏四五个空控件 */
    const syncRuleRow = (tr) => {
      const cond = tr.querySelector('.st-cond').value;
      tr.querySelector('.st-keywords').hidden = cond !== 'keywords';
      tr.querySelector('.st-long').hidden = cond !== 'long';
      tr.querySelector('.st-adv').hidden = cond !== 'advanced';
    };
    ruleBody.querySelectorAll('.st-rule').forEach(syncRuleRow);
    ruleBody.addEventListener('change', (e) => {
      const sel = e.target.closest('.st-cond');
      if (sel) syncRuleRow(sel.closest('.st-rule'));
    });
    box.querySelector('#stAddRule').onclick = () => {
      ruleBody.insertAdjacentHTML(
        'beforeend',
        ruleRow({ intent: '', target: memberAliases[0] || '', priority: 100, when: { keywords: [] } }),
      );
      syncRuleRow(ruleBody.lastElementChild);
      refreshEmpty();
    };
    // 事件委托：规则行是动态加的，逐行绑定会漏
    ruleBody.addEventListener('click', (e) => {
      const tr = e.target.closest('.st-rule');
      if (!tr) return;
      if (e.target.closest('.st-rm')) {
        tr.remove();
        refreshEmpty();
        return;
      }
      if (e.target.closest('.st-up')) {
        const prev = tr.previousElementSibling;
        if (prev) tr.parentNode.insertBefore(tr, prev);
        return;
      }
      if (e.target.closest('.st-down')) {
        const next = tr.nextElementSibling;
        if (next) tr.parentNode.insertBefore(next, tr);
      }
    });

    /** 把推荐结果填进表单：只填不保存，用户看得到「打算怎么分」再决定 */
    const applyStrategyToForm = (strategy) => {
      const s = strategy.smart || {};
      mode = 'smart';
      syncMode();
      box.querySelector('#stDefault').value = s.defaultTarget || memberAliases[0] || '';
      box.querySelector('#stClassifier').value = s.classifier || '';
      box.querySelector('#stTimeout').value = s.timeoutMs ?? 2000;
      box.querySelector('#stOnError').value = s.onError || 'default';
      ruleBody.innerHTML = (s.rules || []).map(ruleRow).join('');
      ruleBody.querySelectorAll('.st-rule').forEach(syncRuleRow);
      refreshEmpty();
    };

    const suggestBtn = box.querySelector('#stSuggest');
    const suggestWhy = box.querySelector('#stSuggestWhy');
    suggestBtn.onclick = () =>
      void guarded(async () => {
        suggestBtn.disabled = true;
        suggestBtn.textContent = '分析中…';
        try {
          const r = await call(api.comboStrategySuggest(comboName));
          if (!r?.strategy) {
            toast('warn', '建议先保持顺序', (r?.summary || []).join('；'));
            return;
          }
          applyStrategyToForm(r.strategy);
          suggestWhy.hidden = false;
          suggestWhy.innerHTML = (r.summary || []).map((x) => `· ${esc(x)}`).join('<br>');
          suggestBtn.textContent = '重新生成';
        } finally {
          suggestBtn.disabled = false;
          if (suggestBtn.textContent === '分析中…') suggestBtn.textContent = '生成配置';
        }
      });

    void (async () => {
      try {
        const routes = await call(api.routeAliases());
        routeList = Array.isArray(routes) ? routes : [];
        // 规则行先用成员填了下拉；路由清单到了再补外部路由（保持当前选中）
        box.querySelectorAll('.st-target').forEach((sel) => {
          const v = sel.value;
          sel.innerHTML = targetOptions(v);
        });
        const routeDl = box.querySelector('#stRouteAliases');
        if (routeDl) {
          routeDl.innerHTML = routeList
            .map((r) => `<option value="${esc(r.alias)}">${r.kind === 'image' ? '图片路由' : '对话路由'}</option>`)
            .join('');
        }
        const targetDl = box.querySelector('#stTargets');
        if (targetDl) {
          const seen = new Set();
          const opts = [];
          for (const a of memberAliases) {
            if (seen.has(a.toLowerCase())) continue;
            seen.add(a.toLowerCase());
            opts.push(`<option value="${esc(a)}">组合成员</option>`);
          }
          for (const r of routeList) {
            if (seen.has(r.alias.toLowerCase())) continue;
            seen.add(r.alias.toLowerCase());
            opts.push(`<option value="${esc(r.alias)}">${r.kind === 'image' ? '图片路由' : '外部路由'}</option>`);
          }
          targetDl.innerHTML = opts.join('');
        }
      } catch {
        /* 候选清单拿不到不影响手填 */
      }
    })();
  }

  /** 给某个成员追加备用后端（弹窗选源 + 选模型） */
  function openComboBackendModal(comboName, alias) {
    const combo = (comboCache || []).find((c) => c.name === comboName);
    const member = (combo?.members || []).find((m) => m.alias === alias);
    const used = (member?.sources || []).map((s) => `${s.profile}/${s.model}`);
    const profileNames = (state.overview?.profiles || []).map((p) => p.name).filter((n) => n !== comboName);
    if (!profileNames.length) {
      toast('err', '没有可用的源', '先建一个普通源，再给它配备用模型');
      return;
    }
    const body = `
      <div class="form-col">
        <div class="rc-sub">给「<span class="mono">${esc(alias)}</span>」加一个备用后端。<b>顺序即调度顺序</b>：先试主用，失败按链上顺序往后切；新加的排在链尾。
        ${used.length ? `<br>现有链：<span class="mono">${esc(used.join(' → '))}</span>` : ''}</div>
        ${memberRowHtml(profileNames, 0)}
      </div>`;
    openModal({
      title: '追加备用后端',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '追加',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const rows = collectMemberRows($('#modalBody'));
              if (!rows.length) {
                toast('err', '源和模型都要选');
                return;
              }
              const r = rows[0];
              await call(
                api.comboBackendAdd(comboName, alias, {
                  profile: r.profile,
                  model: r.model,
                  ...(r.sources?.[0]?.protocols?.length ? { protocols: r.sources[0].protocols } : {}),
                }),
              );
              toast('ok', '备用后端已追加', `${r.profile}/${r.model} · 现有 ${used.length + 1} 个后端`);
              closeModal();
              await loadCombos();
            }),
        },
      ],
    });
    const row = $('#modalBody').querySelector('.member-row');
    // 追加备用后端不需要填别名：锁定成当前成员名并隐藏输入框（collectMemberRows 仍能读回）
    row.classList.add('no-alias');
    const aliasEl = row.querySelector('.mr-alias');
    aliasEl.value = alias;
    aliasEl.dataset.touched = '1';
    aliasEl.style.display = 'none';
    wireMemberRow(row, null, comboName);
  }

  /** 成员行：别名 + 源下拉 + 模型下拉（模型随源联动） + 协议（可选强覆盖） */
  function memberRowHtml(profileNames, idx) {
    const dl = `mr-models-${++modelListSeq}`;    return `
    <div class="member-row" data-idx="${idx}">
      <input class="input input-sm mr-alias" placeholder="别名（WorkBuddy 模型名）" spellcheck="false">
      <select class="input input-sm mr-profile">
        ${profileNames.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}
      </select>
      <input class="input input-sm mr-model" list="${dl}" placeholder="模型 id（可输入过滤）" spellcheck="false" autocomplete="off">
      <datalist id="${dl}"></datalist>
      ${protoControlHtml([])}
      <button class="icon-btn mr-del" title="移除该行">✕</button>
    </div>`;
  }

  /** 成员行可覆盖的协议（与源页模型协议同一套枚举） */
  const MEMBER_PROTOCOLS = ['chat', 'responses', 'anthropic', 'gemini'];

  function protoText(list) {
    return list && list.length ? list.join(' / ') : '自动';
  }

  /**
   * 成员行里的「协议」控件：一个按钮 + 展开的多选 chip 面板。
   *
   * 为什么不给四个协议各占一列：成员行已经很挤（别名/源/模型/删除），
   * 再摊 4 个控件会把模型输入框压到十几像素宽。收起态只显示结论
   * （「自动」或「chat / responses」），点开才展开多选。
   *
   * 语义：留空 = 逐层回落（源 modelProtocols → 模型 wireProtocol → 源级标记 → URL 证据）。
   * 只有需要「在这个组里把它钉死」时才选。
   */
  function protoControlHtml(picked) {
    const list = Array.isArray(picked) ? picked.filter((p) => MEMBER_PROTOCOLS.includes(p)) : [];
    const chips = [`<button class="proto-chip ${list.length ? '' : 'is-on'}" data-p="auto" type="button">自动</button>`]
      .concat(
        MEMBER_PROTOCOLS.map(
          (p) => {
            const label = isProtoUnsupported(p) ? `${p}（暂不支持）` : p;
            const title = isProtoUnsupported(p)
              ? '网关没有该协议的转换器：只有「客户端也发这个协议」的直连才可用，否则该后端会被判为不可用'
              : '';
            return `<button class="proto-chip ${list.includes(p) ? 'is-on' : ''}" data-p="${p}" type="button" title="${title}">${label}</button>`;
          },
        ),
      )
      .join('');
    return `<button class="input input-sm mr-proto" type="button" data-picked="${esc(list.join(','))}"
        title="这个后端实际上游支持哪些协议。留「自动」= 按源设置逐层回落；工具侧协议固定（WorkBuddy=chat、Codex=responses），不一致时网关自动转换">协议：${esc(protoText(list))}</button>
      <div class="mr-proto-panel" hidden>
        <span class="dim">该后端实际上游支持的协议（可多选，顺序即偏好）：</span>
        ${chips}
        <span class="dim">标错会让请求打到错端点</span>
      </div>`;
  }

  /** 把 data-picked 同步到按钮文案与 chip 选中态 */
  function syncProtoUi(row) {
    const btn = row.querySelector('.mr-proto');
    const panel = row.querySelector('.mr-proto-panel');
    if (!btn || !panel) return;
    const list = btn.dataset.picked ? btn.dataset.picked.split(',').filter(Boolean) : [];
    btn.textContent = `协议：${protoText(list)}`;
    btn.classList.toggle('is-auto', list.length === 0);
    panel.querySelectorAll('.proto-chip').forEach((c) => {
      const p = c.dataset.p;
      c.classList.toggle('is-on', p === 'auto' ? list.length === 0 : list.includes(p));
    });
  }

  /** 读一行的协议覆盖（空数组 = 未声明） */
  function pickedProtocolsOf(row) {
    const btn = row.querySelector('.mr-proto');
    if (!btn || !btn.dataset.picked) return [];
    return btn.dataset.picked.split(',').filter((p) => MEMBER_PROTOCOLS.includes(p));
  }

  /**
   * 同一时刻只允许一个成员行的协议面板展开。
   *
   * 不关的话，点开第二个行时第一个还开着：弹窗被撑高、滚动位置乱跳，
   * 用户看着第二行、改的却是第一行的 chip —— 这类「改错行」很难自查，
   * 而且保存后才发现协议被钉到了别的模型上。
   */
  function closeProtoPanels(except) {
    document.querySelectorAll('.mr-proto-panel').forEach((p) => {
      if (p !== except) p.hidden = true;
    });
  }

  /** 点空白处收起协议面板（只注册一次，避免每行叠一个监听） */
  let protoDismissBound = false;
  function bindProtoDismiss() {
    if (protoDismissBound) return;
    protoDismissBound = true;
    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!(t instanceof HTMLElement)) return;
      if (t.closest('.mr-proto-panel') || t.closest('.mr-proto')) return;
      closeProtoPanels();
    });
  }

  function wireProtoControl(row) {
    const btn = row.querySelector('.mr-proto');
    const panel = row.querySelector('.mr-proto-panel');
    if (!btn || !panel) return;
    syncProtoUi(row);
    bindProtoDismiss();
    btn.onclick = (e) => {
      e.preventDefault();
      const willOpen = panel.hidden;
      closeProtoPanels(panel);
      panel.hidden = !willOpen;
    };
    panel.querySelectorAll('.proto-chip').forEach((chip) => {
      chip.onclick = (e) => {
        e.preventDefault();
        const p = chip.dataset.p;
        const cur = btn.dataset.picked ? btn.dataset.picked.split(',').filter(Boolean) : [];
        let next;
        if (p === 'auto') next = [];
        else if (cur.includes(p)) next = cur.filter((x) => x !== p);
        else next = cur.concat([p]);
        btn.dataset.picked = next.join(',');
        syncProtoUi(row);
      };
    });
  }

  /**
   * 成员别名（组合名-模型名）：仅用于组合内部标识与网关状态展示，
   * 不会进入 WorkBuddy 模型列表（WorkBuddy 里组合只有一个模型，名字=组合名）。
   * 别名输入框为空且未被手改过时，选完模型自动带前缀填好；用户手改则以手改为准。
   */
  function autoAliasForModel(row, prefix, model) {
    const aliasEl = row.querySelector('.mr-alias');
    if (!aliasEl || aliasEl.dataset.touched === '1') return;
    aliasEl.value = model ? `${prefix}-${model}` : '';
  }

  /**
   * 模型输入框的候选：datalist 而不是 select。
   * 源里动辄几十个模型，下拉里翻找很痛苦；datalist 支持直接打字符过滤，
   * 同时仍能点选，且不阻止用户手填（填入不存在的模型会在保存时被后端拒绝）。
   */
  async function fillModelSelect(row) {
    const profileSel = row.querySelector('.mr-profile');
    const modelEl = row.querySelector('.mr-model');
    const list = row.querySelector('datalist');
    if (list) list.innerHTML = '';
    modelEl.placeholder = '加载模型…';
    try {
      const d = await call(api.profile(profileSel.value));
      if (list) {
        list.innerHTML = d.models.map((m) => `<option value="${esc(m.id)}"></option>`).join('');
      }
      modelEl.placeholder = d.models.length ? '模型 id（可输入过滤）' : '（该源没有模型）';
    } catch {
      modelEl.placeholder = '读取失败：可直接手填模型 id';
    }
  }

  function wireMemberRow(row, onChange, aliasPrefix, opts = {}) {
    // 换源后原来填的模型名属于旧源，清掉；否则会保存一个源里不存在的模型
    row.querySelector('.mr-profile').onchange = () => {
      row.querySelector('.mr-model').value = '';
      void fillModelSelect(row);
    };
    row.querySelector('.mr-del').onclick = () => {
      row.remove();
      if (onChange) onChange();
    };
    // 别名被手改后不再自动覆盖
    const aliasEl = row.querySelector('.mr-alias');
    if (aliasEl) {
      aliasEl.addEventListener('input', () => {
        aliasEl.dataset.touched = '1';
      });
    }
    // 选完模型自动填「前缀-模型名」别名（未手改时）
    if (aliasPrefix) {
      const modelSel = row.querySelector('.mr-model');
      modelSel.addEventListener('change', () => {
        autoAliasForModel(row, aliasPrefix, modelSel.value);
      });
    }
    if (!opts.skipLoad) void fillModelSelect(row);
    wireProtoControl(row);
  }

  function collectMemberRows(container) {
    const out = [];
    for (const row of container.querySelectorAll('.member-row')) {
      const alias = row.querySelector('.mr-alias').value.trim();
      const profile = row.querySelector('.mr-profile').value;
      const model = row.querySelector('.mr-model').value;
      if (!alias || !profile || !model) continue;
      // 行上另挂着「后续后端」：这一行只编辑主用，其余后端原样带回，避免保存时把多后端链压扁
      let rest = [];
      try {
        const parsed = JSON.parse(row.dataset.rest || '[]');
        if (Array.isArray(parsed)) rest = parsed;
      } catch {
        rest = [];
      }
      out.push({
        alias,
        profile,
        model,
        sources: [
          { profile, model, ...(pickedProtocolsOf(row).length ? { protocols: pickedProtocolsOf(row) } : {}) },
          ...rest,
        ],
      });
    }
    return out;
  }

  /**
   * 批量添加面板：选一个源 → 勾模型 → 一次生成多行成员。
   *
   * 建组最费时的就是「同一个源里挑十几个模型」，逐个走「一行一次下拉」很折磨。
   * 这里是纯前端组装：勾完直接插 member-row，没勾选就不动 DOM。
   */
  function bulkPanelHtml(profileNames) {
    return `
      <div class="bulk-panel" id="comboBulk" hidden>
        <div class="bulk-head">
          <select class="input input-sm" id="comboBulkProfile">
            ${profileNames.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}
          </select>
          <input class="input input-sm" id="comboBulkFilter" placeholder="过滤模型 id（可留空）" spellcheck="false" autocomplete="off">
        </div>
        <div class="bulk-list" id="comboBulkList"></div>
        <div class="bulk-foot">
          <button class="btn btn-primary btn-sm" id="comboBulkAdd">添加勾选的模型</button>
          <span class="dim" id="comboBulkHint"></span>
        </div>
      </div>`;
  }

  function wireBulkPanel({ profileNames, rowsEl, prefixOf }) {
    const toggle = $('#comboBulkToggle');
    const panel = $('#comboBulk');
    const sel = $('#comboBulkProfile');
    const filter = $('#comboBulkFilter');
    const list = $('#comboBulkList');
    const addBtn = $('#comboBulkAdd');
    const hint = $('#comboBulkHint');
    if (!toggle || !panel) return;
    let models = [];

    const render = () => {
      const q = filter.value.trim().toLowerCase();
      const hit = models.filter((m) => !q || m.toLowerCase().includes(q));
      list.innerHTML = hit.length
        ? hit.map((m) => `<label class="bulk-item"><input type="checkbox" value="${esc(m)}"><span class="mono">${esc(m)}</span></label>`).join('')
        : '<div class="dim">没有匹配的模型（该源可能没有模型，或换个关键词）</div>';
      hint.textContent = models.length ? `共 ${models.length} 个模型，当前显示 ${hit.length} 个` : '';
    };
    const load = async () => {
      list.innerHTML = '<div class="dim">读取模型…</div>';
      try {
        const d = await call(api.profile(sel.value));
        models = d.models.map((m) => m.id);
      } catch {
        models = [];
      }
      render();
    };

    toggle.onclick = () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) void load();
    };
    sel.onchange = () => void load();
    filter.oninput = render;
    addBtn.onclick = () => {
      const picked = [...list.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value);
      if (!picked.length) {
        toast('err', '先勾要添加的模型');
        return;
      }
      const profile = sel.value;
      const pfx = prefixOf();
      for (const model of picked) {
        rowsEl.insertAdjacentHTML('beforeend', memberRowHtml(profileNames, rowsEl.children.length));
        const row = rowsEl.lastElementChild;
        row.querySelector('.mr-profile').value = profile;
        row.querySelector('.mr-model').value = model;
        autoAliasForModel(row, pfx, model);
        wireMemberRow(row, null, pfx, { skipLoad: true });
      }
      toast('ok', `已添加 ${picked.length} 个成员`, `源：${profile}`);
      render(); // 重绘即清空勾选，方便继续加
    };
    void load();
  }

  function openComboNewModal() {
    const profileNames = (state.overview?.profiles || []).map((p) => p.name);    if (!profileNames.length) {
      toast('err', '还没有普通源', '先在「源」页创建至少一个源，再建组合');
      return;
    }
    const body = `
      <div class="form-col">
        <label class="form-label">组合名（WorkBuddy 里看到的模型名，需唯一）</label>
        <input class="input" id="comboName" placeholder="例：mymix" spellcheck="false">
        <div class="rc-sub">组合会作为<b>一个独立模型</b>（名字=组合名）追加进 WorkBuddy，请求由本地网关按成员顺序调度；成员别名仅内部使用，会自动带上「组合名-」前缀。</div>
        <label class="form-label">成员（按序 fallback：前面的失败重试后切下一个）</label>
        <div id="comboMembers">${memberRowHtml(profileNames, 0)}</div>
        <div class="bulk-row">
          <button class="btn btn-quiet btn-sm" id="comboAddRow">＋ 添加成员</button>
          <button class="btn btn-quiet btn-sm" id="comboBulkToggle">批量添加</button>
        </div>
        ${bulkPanelHtml(profileNames)}
        <label class="form-label">描述（可选）</label>
        <input class="input" id="comboDesc" placeholder="例：聚合 183 和 131 的常用模型" spellcheck="false">
      </div>`;
    openModal({
      title: '新建组合',
      body,
      wide: true,
      footer: [
        {
          label: '取消',
          className: 'btn btn-quiet',
          onClick: closeModal,
        },
        {
          label: '创建组合',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const name = $('#comboName').value.trim();
              const members = collectMemberRows($('#comboMembers'));
              if (!name) {
                toast('err', '请填写组合名');
                return;
              }
              if (!members.length) {
                toast('err', '至少一个完整成员（别名/源/模型都要填）');
                return;
              }
              const r = await call(api.comboCreate(name, members, $('#comboDesc').value.trim() || undefined));
              toast('ok', `组合「${r.name}」已创建`, `${r.memberCount} 个成员`);
              closeModal();
              await loadCombos();
              await reload();
              api.refreshTray();
            }),
        },
      ],
    });
    const rows = $('#comboMembers');
    const nameEl = $('#comboName');
    /** 组合名变化时刷新未手改行的别名前缀 */
    const refreshPrefixes = () => {
      const prefix = nameEl.value.trim().replace(/\s+/g, '-');
      for (const row of rows.querySelectorAll('.member-row')) {
        const model = row.querySelector('.mr-model')?.value || '';
        autoAliasForModel(row, prefix, model);
      }
    };
    nameEl.addEventListener('input', refreshPrefixes);
    $('#comboAddRow').onclick = () => {
      rows.insertAdjacentHTML('beforeend', memberRowHtml(profileNames, rows.children.length));
      const prefix = nameEl.value.trim().replace(/\s+/g, '-');
      wireMemberRow(rows.lastElementChild, null, prefix);
    };
    wireMemberRow(rows.firstElementChild, null, nameEl.value.trim().replace(/\s+/g, '-'));
    wireBulkPanel({
      profileNames,
      rowsEl: rows,
      prefixOf: () => nameEl.value.trim().replace(/\s+/g, '-'),
    });
  }

  /** 修改组合：预填现有成员，整体提交（replaceComboMembers） */
  function openComboEditModal(comboName) {
    const combo = (comboCache || []).find((c) => c.name === comboName);
    if (!combo) {
      toast('err', `找不到组合「${comboName}」`);
      return;
    }
    const profileNames = (state.overview?.profiles || []).map((p) => p.name);
    const rows = (combo.members || [])
      .map((m, i) => {
        const all = m.sources || [];
        const first = all[0] || {};
        const rest = all.slice(1);
        const dl = `mr-models-${++modelListSeq}`;
        return `
        <div class="member-row" data-idx="${i}" data-rest="${esc(JSON.stringify(rest))}">
          <input class="input input-sm mr-alias" value="${esc(m.alias)}" spellcheck="false">
          <select class="input input-sm mr-profile">
            ${profileNames.map((n) => `<option value="${esc(n)}"${n === first.profile ? ' selected' : ''}>${esc(n)}</option>`).join('')}
          </select>
          <input class="input input-sm mr-model" value="${esc(first.model || '')}" list="${dl}" placeholder="模型 id（可输入过滤）" spellcheck="false" autocomplete="off">
          <datalist id="${dl}"></datalist>
          ${protoControlHtml(first.protocols)}
          <button class="icon-btn mr-del" title="移除该行">✕</button>
          ${rest.length ? `<div class="mr-rest dim">后续后端保持不动：<span class="mono">${esc(rest.map((s) => `${s.profile}/${s.model}`).join(' → '))}</span>（在卡片上用 ↑ 调顺序）</div>` : ''}
        </div>`;
      })
      .join('');
    const body = `
      <div class="form-col">
        <div class="rc-sub">「${esc(comboName)}」的成员整体覆盖保存：每行可改别名/主用后端，已挂的后续后端会保留（回卡片上用「＋备用」「↑」调整整条链）</div>
        <div id="comboMembers">${rows}</div>
        <div class="bulk-row">
          <button class="btn btn-quiet btn-sm" id="comboAddRow">＋ 添加成员</button>
          <button class="btn btn-quiet btn-sm" id="comboBulkToggle">批量添加</button>
        </div>
        ${bulkPanelHtml(profileNames)}
      </div>`;
    openModal({
      title: `修改组合 · ${comboName}`,
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '保存修改',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const members = collectMemberRows($('#comboMembers'));
              if (!members.length) {
                toast('err', '至少保留一个完整成员');
                return;
              }
              await call(api.comboUpdate(comboName, members));
              toast('ok', `组合「${comboName}」已更新`, `${members.length} 个成员`);
              closeModal();
              await loadCombos();
              await reload();
            }),
        },
      ],
    });
    const container = $('#comboMembers');
    container.querySelectorAll('.member-row').forEach((row) => {
      // 模型值已在模板里填好；这里只补候选与交互
      row.querySelector('.mr-profile').onchange = () => {
        row.querySelector('.mr-model').value = '';
        void fillModelSelect(row);
      };
      row.querySelector('.mr-del').onclick = () => row.remove();
      wireProtoControl(row);
      void fillModelSelect(row);
    });
    $('#comboAddRow').onclick = () => {
      container.insertAdjacentHTML('beforeend', memberRowHtml(profileNames, container.children.length));
      wireMemberRow(container.lastElementChild, null, comboName);
    };
    wireBulkPanel({ profileNames, rowsEl: container, prefixOf: () => comboName });
  }

  function openComboAddMemberModal(comboName) {
    const profileNames = (state.overview?.profiles || []).map((p) => p.name);
    const body = `
      <div class="form-col">
        <div class="rc-sub">往「${esc(comboName)}」追加一个成员（别名须组合内唯一）。别名会自动带上「${esc(comboName)}-」前缀，可手动修改。</div>
        ${memberRowHtml(profileNames, 0)}
      </div>`;
    openModal({
      title: '添加成员',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '追加',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const members = collectMemberRows($('#modalBody'));
              if (!members.length) {
                toast('err', '别名/源/模型都要填');
                return;
              }
              await call(api.comboAddMember(comboName, members[0]));
              toast('ok', '成员已追加');
              closeModal();
              await loadCombos();
              await reload();
            }),
        },
      ],
    });
    const row = $('#modalBody').querySelector('.member-row');
    wireMemberRow(row, null, comboName);
  }

  let imageCache = null;
  let mcpCache = null;

  /** 渲染 MCP 接入状态卡片（连不上时的自检与一键修复入口） */
  function renderMcpCard() {
    const title = $('#mcpTitle');
    const sub = $('#mcpSub');
    if (!title || !sub) return;
    const s = mcpCache;
    if (!s) {
      title.textContent = '检查中…';
      sub.textContent = '正在读取 mcp.json 与启动器状态';
      return;
    }
    title.innerHTML =
      `<span class="mcp-dot ${s.ok ? 'ok' : 'bad'}"></span>` +
      (s.ok ? 'MCP 配置正常' : 'MCP 未就绪') +
      '<span class="mcp-name">wb-switch-image</span>';
    sub.textContent = `${s.hint} · 启动器：${s.launcherPath}`;
  }

  async function loadMcp() {
    try {
      mcpCache = await call(api.mcpStatus());
      renderMcpCard();
    } catch (err) {
      const sub = $('#mcpSub');
      if (sub) sub.textContent = `读取失败：${err?.message || err}`;
    }
  }

  async function loadImage() {
    try {
      imageCache = await call(api.imageOverview());
      renderImage();
    } catch (err) {
      reportError(err);
    }
    void loadMcp();
  }

  /** 渲染网关状态卡（在「自检」页顶部；网关是全局组件，不属于图片页） */
  function renderGatewayCard() {
    if (!imageCache) return;
    const gwTitle = $('#gwTitle');
    const gwSub = $('#gwSub');
    if (!gwTitle || !gwSub) return;
    const running = Boolean(imageCache.gatewayRunning);
    const port = imageCache.gatewayPort || '—';
    gwTitle.innerHTML =
      `<span class="mcp-dot ${running ? 'ok' : 'bad'}"></span>` +
      (running ? '网关运行中' : '网关未运行') +
      `<span class="mcp-name">127.0.0.1:${esc(port)}</span>`;
    gwSub.textContent = running
      ? `组合调度 / 协议转换 / 图片生成 / MCP 全部经此网关转发 · 图片路由 ${imageCache.routes.length} 条`
      : '点「启动网关」拉起；若提示端口占用，点「重启网关」清理陈旧进程';
  }

  function renderImage() {
    if (!imageCache) return;
    $('#imgRouteCount').textContent = imageCache.routes.length;
    $('#imgModelCount').textContent = imageCache.models.length;

    renderGatewayCard();

    const rl = $('#imageRouteList');
    rl.innerHTML = imageCache.routes.length
      ? imageCache.routes
          .map(
            (r) => `
      <div class="row-card image-route-card" data-alias="${esc(r.alias)}">
        <div class="rc-main">
          <div class="rc-title mono">${esc(r.alias)}</div>
          <div class="rc-sub">fallback：${esc(r.backends.map((b) => `${b.profile}/${b.model}`).join(' → '))}</div>
        </div>
        <button class="btn btn-danger-quiet btn-sm img-route-del">删除</button>
      </div>`,
          )
          .join('')
      : '<div class="row-card"><div class="rc-main"><div class="rc-title">还没有图片路由</div><div class="rc-sub">先「标记图片模型」，再点右上角「新建图片路由」</div></div></div>';
    rl.querySelectorAll('.img-route-del').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const alias = btn.closest('.image-route-card').dataset.alias;
          if (!window.confirm(`删除图片路由「${alias}」？`)) return;
          await call(api.imageRouteRemove(alias));
          toast('ok', '路由已删除');
          await loadImage();
        });
    });

    const ml = $('#imageModelList');
    ml.innerHTML = imageCache.models.length
      ? imageCache.models
          .map(
            (m) => `
      <div class="row-card image-model-card" data-profile="${esc(m.profile)}" data-model="${esc(m.model)}">
        <div class="rc-main">
          <div class="rc-title mono">${esc(m.model)}</div>
          <div class="rc-sub">源：${esc(m.profile)}${m.host ? ` · ${esc(m.host)}` : ''}</div>
        </div>
        <button class="btn btn-quiet btn-sm img-unmark">取消标记</button>
      </div>`,
          )
          .join('')
      : '<div class="row-card"><div class="rc-main"><div class="rc-title">还没有标记的图片模型</div><div class="rc-sub">点右上角「标记图片模型」，把源里的 U1.5 等标成图片模型（导入模型列表后手动标记）</div></div></div>';
    ml.querySelectorAll('.img-unmark').forEach((btn) => {
      btn.onclick = () =>
        void guarded(async () => {
          const c = btn.closest('.image-model-card');
          await call(api.imageMark(c.dataset.profile, c.dataset.model, false));
          toast('ok', '已取消标记');
          await loadImage();
        });
    });

    const sel = $('#genAlias');
    const opts = imageCache.routes.map((r) => `<option value="${esc(r.alias)}">${esc(r.alias)}</option>`).join('');
    sel.innerHTML = opts || '<option value="">（先建图片路由）</option>';
    sel.disabled = !opts.length;
    $('#btnImageGen').disabled = !opts.length;
  }

  function openImageMarkModal() {
    const profiles = imageCache?.profiles || [];
    if (!profiles.length) {
      toast('err', '还没有源', '先在「源」页导入/创建源');
      return;
    }
    const body = `
      <div class="form-col">
        <label class="form-label">源</label>
        <select class="input" id="markProfile">
          ${profiles.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('')}
        </select>
        <label class="form-label">模型（导入模型列表后，挑 U1.5 等图片模型标记）</label>
        <select class="input" id="markModel"></select>
        <div class="rc-sub" id="markPreview"></div>
      </div>`;
    openModal({
      title: '标记图片模型',
      body,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '标记为图片模型',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const p = $('#markProfile').value;
              const m = $('#markModel').value;
              if (!p || !m) {
                toast('err', '请选择源和模型');
                return;
              }
              await call(api.imageMark(p, m, true));
              toast('ok', `已标记 ${m}`, `源：${p}`);
              closeModal();
              await loadImage();
            }),
        },
      ],
    });
    const fill = async () => {
      const p = $('#markProfile').value;
      try {
        const d = await call(api.profile(p));
        $('#markModel').innerHTML = d.models.map((m) => `<option value="${esc(m.id)}">${esc(m.id)}</option>`).join('') || '<option value="">（该源没有模型）</option>';
        const hit = d.models.find((m) => /u1\.5|image|imagen|dall|diffusion|seedream|banana/i.test(m.id));
        $('#markPreview').textContent = hit ? `建议标记：${hit.id}（按名字自动识别）` : '没有按名字识别到图片模型，请手动挑选';
      } catch {
        $('#markModel').innerHTML = '<option value="">（读取失败）</option>';
      }
    };
    $('#markProfile').onchange = () => void fill();
    void fill();
  }

  function openImageRouteModal() {
    const marked = imageCache?.models || [];
    if (!marked.length) {
      toast('err', '还没有已标记的图片模型', '先「标记图片模型」');
      return;
    }
    const markedOpts = marked.map((m) => `<option value="${esc(m.profile)}|${esc(m.model)}">${esc(m.profile)} / ${esc(m.model)}</option>`).join('');
    const backendRow = (idx) => `
      <div class="member-row" data-idx="${idx}">
        <span class="combo-idx">${idx + 1}</span>
        <select class="input input-sm ir-backend">${markedOpts}</select>
        <button class="icon-btn mr-del" title="移除该行">✕</button>
      </div>`;
    const body = `
      <div class="form-col">
        <label class="form-label">路由别名（WorkBuddy 里调用时填的 model 名）</label>
        <input class="input" id="imgAlias" placeholder="例：u1.5-lite" spellcheck="false">
        <label class="form-label">后端链（按序 fallback：429/配额失败自动切下一个）</label>
        <div id="imgBackends">${backendRow(0)}</div>
        <button class="btn btn-quiet btn-sm" id="imgAddBackend">＋ 添加后端</button>
      </div>`;
    openModal({
      title: '新建图片路由',
      body,
      wide: true,
      footer: [
        { label: '取消', className: 'btn btn-quiet', onClick: closeModal },
        {
          label: '创建路由',
          className: 'btn btn-primary',
          onClick: () =>
            void guarded(async () => {
              const alias = $('#imgAlias').value.trim();
              const backends = [];
              for (const row of $('#imgBackends').querySelectorAll('.member-row')) {
                const v = row.querySelector('.ir-backend').value.split('|');
                if (v.length === 2 && v[0] && v[1]) backends.push({ alias: `${v[1]}`, profile: v[0], model: v[1] });
              }
              if (!alias) {
                toast('err', '请填写路由别名');
                return;
              }
              if (!backends.length) {
                toast('err', '至少一个后端');
                return;
              }
              // 默认不覆盖：别名已存在时先拿到后端错误，展示新旧差异并二次确认，
              // 只有用户明确同意才带 force=true 重试。旧实现固定传 true，
              // 同名路由会被静默覆盖（全局共享资源，影响其它客户端）。
              const exists = (imageCache?.routes || []).some((r) => r.alias === alias);
              if (exists) {
                const old = imageCache.routes.find((r) => r.alias === alias);
                const oldText = old.backends.map((b) => `${b.profile}/${b.model}`).join(' → ');
                const newText = backends.map((b) => `${b.profile}/${b.model}`).join(' → ');
                const go = await confirmDialog({
                  title: '覆盖已有图片路由',
                  message: `图片路由「${alias}」已存在，覆盖它将影响所有调用该别名的客户端。`,
                  hint: `现有后端：${oldText}；新后端：${newText}`,
                  confirmLabel: '覆盖',
                  danger: true,
                });
                if (!go) return; // 取消 → 不写入，弹窗内容也不会落库
                await call(api.imageRouteAdd(alias, backends, true));
                toast('ok', `图片路由「${alias}」已覆盖`, `${backends.length} 个后端 · kind=image`);
              } else {
                await call(api.imageRouteAdd(alias, backends, false));
                toast('ok', `图片路由「${alias}」已创建`, `${backends.length} 个后端 · kind=image`);
              }
              closeModal();
              await loadImage();
            }),
        },
      ],
    });
    const rows = $('#imgBackends');
    $('#imgAddBackend').onclick = () => {
      rows.insertAdjacentHTML('beforeend', backendRow(rows.children.length));
      wireImageBackendRow(rows.lastElementChild);
    };
    const wireImageBackendRow = (row) => {
      row.querySelector('.mr-del').onclick = () => row.remove();
    };
    wireImageBackendRow(rows.firstElementChild);
  }

  async function doGenerate() {
    const alias = $('#genAlias').value;
    const prompt = $('#genPrompt').value.trim();
    if (!alias) {
      toast('err', '先建一个图片路由');
      return;
    }
    if (!prompt) {
      toast('err', '请输入画面描述');
      return;
    }
    const status = $('#genStatus');
    const res = $('#genResult');
    res.hidden = false;
    res.innerHTML = '<div class="rc-sub">生成中…（SenseNova U1.5 实测约 1–2 分钟，请耐心等待）</div>';
    status.textContent = '请求中…';
    try {
      const r = await call(
        api.imageGen({
          alias,
          prompt,
          size: $('#genSize').value || undefined,
          watermark: $('#genNoWatermark').checked ? false : undefined,
          responseFormat: 'url',
        }),
      );
      status.textContent = `完成 · ${r.images.length} 张`;
      res.innerHTML = r.images
        .map((it) =>
          it.dataUrl
            ? `<img class="gen-img" src="${it.dataUrl}" alt="生成结果">`
            : `<div class="gen-item"><img class="gen-img" src="${esc(it.url)}" alt="生成结果"><div class="rc-sub mono">${esc(it.url)}</div></div>`,
        )
        .join('');
    } catch (err) {
      status.textContent = '';
      res.innerHTML = `<div class="rc-sub gen-err">${esc(err?.message || String(err))}</div>`;
    }
  }

  // ───────────────────────── 启动 ─────────────────────────

  /** 轻量检查外部变化（CLI / 托盘切换源），有变化才整页 reload，避免无谓渲染 */
  async function pollExternalChange() {
    if (state.busy || !$('#overlay').hidden || document.hidden) return;
    try {
      const ov = await call(api.overview());
      const prev = state.overview;
      if (!prev) return;
      const sig = (o) =>
        JSON.stringify([o.profiles, o.state, o.currentModels?.length, o.currentError, o.backupCount]);
      if (sig(ov) !== sig(prev)) await reload(state.detail?.name);
    } catch {
      /* IPC 抖动不打扰用户 */
    }
  }

  async function boot() {
    bind();
    updateProxyLabel();
    updateProtocolBtn({ running: false, port: 0, models: [] });
    // 恢复上次的主题
    try { setTheme(localStorage.getItem('wb-theme') || 'auto'); } catch { /* 忽略 */ }
    try {
      await reload();
      setView('sources');
      if (!state.overview.rootExists) {
        toast('err', 'WorkBuddy 配置目录不存在', state.overview.configRoot);
      }
    } catch (err) {
      reportError(err);
    }
    // 外部切换同步：定时轮询 + 窗口获得焦点时立即检查
    setInterval(() => void pollExternalChange(), 5000);
    window.addEventListener('focus', () => void pollExternalChange());
  }

  void boot();
})();
