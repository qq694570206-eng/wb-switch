/**
 * 源（Source）存储 + 旧数据兼容推导。
 *
 * 两条并存的读路径：
 *   1. 实名源（sources.json）—— 用户显式创建/嗅探过的接入点
 *   2. 匿名源（从 models.json 的 url/apiKey 推导）—— 旧数据，不落盘、只读
 *
 * 归并策略：**按 baseUrl + apiKey 归并**。
 *   同一个上游地址 + 同一份凭据 = 同一个接入源，这是确定性规则，
 *   不做「看起来像同一个」的启发式猜测（猜错会导致 Key 串到别人的源上）。
 *   不同 Key 指向同一地址 → 两个独立源（用户可能有意用不同 Key 分流）。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { credentialsFile, sourcesFile, wbSwitchHome } from '../paths.js';
import { exists, readJson, writeFileAtomic, stringifyJson, withFileLock } from '../fsutil.js';
import { ConfigError, ProfileError } from '../errors.js';
import type { ModelEntry } from '../types.js';
import type { CredentialsFile, MarkSource, Source, SourcesFile, WireProtocol } from './types.js';
import { normalizeProtocols } from './model-protocols.js';

// ─────────────────────────── 落盘 ───────────────────────────

/** 读源清单；不存在返回空表 */
export function readSources(): SourcesFile {
  const file = sourcesFile();
  if (!exists(file)) return { version: 1, sources: [] };
  try {
    const raw = readJson<Partial<SourcesFile>>(file);
    const list = Array.isArray(raw.sources) ? raw.sources : [];
    return {
      version: 1,
      sources: list
        .filter((s): s is Source => Boolean(s) && typeof s.id === 'string' && typeof s.baseUrl === 'string')
        .map(normalizeSource),
    };
  } catch {
    // 损坏时返回空表而不是抛错：源清单坏了不该让整个工具打不开
    return { version: 1, sources: [] };
  }
}

/** 写源清单（原子写） */
export function writeSources(data: SourcesFile): void {
  fs.mkdirSync(path.dirname(sourcesFile()), { recursive: true });
  writeFileAtomic(sourcesFile(), stringifyJson(data, { indent: 2, trailingNewline: true, eol: '\n' }));
}

/** 读凭据库 */
export function readCredentials(): CredentialsFile {
  const file = credentialsFile();
  if (!exists(file)) return { keys: {} };
  try {
    const raw = readJson<Partial<CredentialsFile>>(file);
    return { keys: raw && typeof raw.keys === 'object' && raw.keys ? raw.keys : {} };
  } catch {
    return { keys: {} };
  }
}

/** 写凭据库（权限收紧到 0600，避免同机其他用户读走 Key） */
export function writeCredentials(data: CredentialsFile): void {
  const file = credentialsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, stringifyJson(data, { indent: 2, trailingNewline: true, eol: '\n' }));
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上 chmod 无意义，忽略 */
  }
}

function normalizeSource(s: Source): Source {
  const support = Array.isArray(s.protocolSupport) ? s.protocolSupport : [];
  return {
    id: String(s.id),
    label: typeof s.label === 'string' && s.label ? s.label : String(s.id),
    baseUrl: normalizeBaseUrl(String(s.baseUrl)),
    ...(s.apiKeyRef ? { apiKeyRef: s.apiKeyRef } : {}),
    ...(s.apiKeyInline ? { apiKeyInline: s.apiKeyInline } : {}),
    protocolSupport: support.filter(
      (m) => m && VALID_PROTOCOLS.includes(m.protocol as WireProtocol),
    ),
    ...(s.sniffedAt ? { sniffedAt: s.sniffedAt } : {}),
    ...(s.preferredProtocol && VALID_PROTOCOLS.includes(s.preferredProtocol)
      ? { preferredProtocol: s.preferredProtocol }
      : {}),
    ...(s.derived ? { derived: true } : {}),
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    // 图片模型标记：源是权威副本（图片能力属于上游，与目标工具无关）。
    // 必须列进这个白名单——normalizeSource 是「只留认识的字段」的实现，
    // 漏一个字段的表现是「写盘成功、读回来却是空」，且不报任何错。
    ...(Array.isArray(s.imageModels) && s.imageModels.length
      ? {
          imageModels: [
            ...new Set(
              s.imageModels
                .filter((x): x is string => typeof x === 'string')
                .map((x) => x.trim())
                .filter(Boolean),
            ),
          ],
        }
      : {}),
    /**
     * 模型级协议声明：同样必须进白名单。
     *
     * 这里的过滤不是「顺手清洗」而是**语义必需**：`decide()` 把「非空清单」
     * 当作「已标记」，把「没有清单」当作「未知 → 直试」。若把非法的空值
     * 写成 `{ m: [] }`，该模型会被判成「什么协议都不支持」→ 全 blocked，
     * 表现为「模型突然全挂」。所以逐项归一化，空的一律不落盘。
     */
    ...(() => {
      const map = s.modelProtocols;
      if (!map || typeof map !== 'object') return {};
      const out: Record<string, WireProtocol[]> = {};
      for (const [model, list] of Object.entries(map)) {
        const key = String(model).trim();
        const norm = normalizeProtocols(list);
        if (key && norm) out[key] = norm;
      }
      return Object.keys(out).length ? { modelProtocols: out } : {};
    })(),
    /**
     * 上游模型清单快照。同样是白名单字段：漏了它就「拉取成功、刷新即空」。
     * 去掉空串与重复，保留上游给出的顺序。
     */
    ...(() => {
      if (!Array.isArray(s.models)) return {};
      const list = [...new Set(s.models.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
      if (!list.length) return {};
      return {
        models: list,
        ...(typeof s.modelsFetchedAt === 'string' && s.modelsFetchedAt ? { modelsFetchedAt: s.modelsFetchedAt } : {}),
      };
    })(),
  };
}

const VALID_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

// ─────────────────────── url 归一化与推导 ───────────────────────

/** 端点后缀 → 应被剥掉的尾巴（归一到 /v1 为止） */
const ENDPOINT_SUFFIXES = [
  '/chat/completions',
  '/completions',
  '/responses',
  '/messages',
  '/models',
  '/embeddings',
];

/**
 * 把「可能带端点的 url」归一成 baseUrl（到 /v1 为止）。
 *
 * 例：
 *   https://api.x.com/v1/chat/completions → https://api.x.com/v1
 *   https://api.x.com/v1                  → https://api.x.com/v1
 *   https://api.x.com                     → https://api.x.com
 */
export function normalizeBaseUrl(url: string): string {
  let u = String(url ?? '').trim().replace(/\/+$/, '');
  for (const suffix of ENDPOINT_SUFFIXES) {
    if (u.toLowerCase().endsWith(suffix)) {
      u = u.slice(0, -suffix.length);
      break;
    }
  }
  return u.replace(/\/+$/, '');
}

/** 由 baseUrl + apiKey 生成稳定的匿名源 id（同一组合永远得到同一 id） */
export function anonSourceId(baseUrl: string, apiKey: string): string {
  const h = crypto.createHash('sha1').update(`${normalizeBaseUrl(baseUrl)}\u0000${apiKey}`).digest('hex');
  return `anon-${h.slice(0, 10)}`;
}

/**
 * 从模型条目推导匿名源（旧数据兼容路径）。
 *
 * 返回 null 表示该条目没有可用 url——这种条目无法归入任何源。
 */
export function deriveSourceFromModel(m: ModelEntry): Source | null {
  const url = typeof m.url === 'string' ? m.url.trim() : '';
  if (!url) return null;
  const baseUrl = normalizeBaseUrl(url);
  const key = typeof m.apiKey === 'string' ? m.apiKey : '';
  const id = anonSourceId(baseUrl, key);
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* 非标准 url 直接用原串作标签 */
  }
  return {
    id,
    label: `${host}${key ? '' : '（无 Key）'}`,
    baseUrl,
    ...(key ? { apiKeyInline: key } : {}),
    // 旧数据没有任何协议信息：标记为空，交由指纹/嗅探/观测补全
    protocolSupport: [],
    derived: true,
  };
}

// ─────────────────────── 统一解析：实名源 + 匿名源 ───────────────────────

export interface ResolvedSource extends Source {
  /** 实际可用的 Key（已从凭据库解出，或内联值） */
  apiKey: string;
  /** chat 端点完整 url（转发用） */
  chatUrl: string;
  /** 是否为推导出的匿名源（未落盘） */
  anonymous: boolean;
}

/**
 * 取某个源的实际凭据与 chat 端点。
 */
export function materialize(source: Source, creds?: CredentialsFile): ResolvedSource {
  const keys = creds ?? readCredentials();
  const apiKey = source.apiKeyRef
    ? String(keys.keys[source.apiKeyRef] ?? '')
    : String(source.apiKeyInline ?? '');
  return {
    ...source,
    apiKey,
    chatUrl: `${normalizeBaseUrl(source.baseUrl)}/chat/completions`,
    anonymous: source.derived === true,
  };
}

/**
 * 本机网关自己占用的 origin 集合。
 *
 * 为什么需要：`gateway bind` 会把客户端配置全部指向网关，那些条目的 url
 * 就是 `http://127.0.0.1:<port>/v1/...`，与普通上游条目长得一模一样，
 * 于是被反推成「上游源」—— 源管理里凭空多出一个「127.0.0.1:7533」。
 * 但它不是上游：固化它、绑给模型再转发，等于拿网关打网关。
 *
 * 端口以网关实际路由表为准，读不到才用默认值（没有网关也就不会有这类条目）。
 */
function localGatewayOrigins(): Set<string> {
  const out = new Set<string>();
  let port = 7533;
  try {
    const r = readJson<{ port?: number }>(path.join(wbSwitchHome(), 'gateway', 'routes.json'));
    if (typeof r?.port === 'number' && r.port > 0 && r.port < 65536) port = r.port;
  } catch {
    /* 没有路由表 → 默认端口 */
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    out.add(`http://${host}:${port}`);
    out.add(`https://${host}:${port}`);
  }
  return out;
}

/** url 的 origin（协议 + 主机 + 端口），解析失败返回 null */
function urlOrigin(u: string): string | null {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`;
  } catch {
    return null;
  }
}

/**
 * 列出全部源：实名源在前，匿名源（未落盘的）在后。
 *
 * 匿名源只包含「实名源里不存在的 baseUrl+apiKey 组合」——
 * 已固化成实名源的那部分不再重复出现。指向本机网关的条目也不算上游源。
 */
export function listAllSources(): ResolvedSource[] {
  const file = readSources();
  const creds = readCredentials();
  const named = file.sources.map((s) => materialize(s, creds));

  // 实名源的 (baseUrl, key) 指纹集合，用于去重
  const known = new Set(named.map((s) => `${s.baseUrl}\u0000${s.apiKey}`));
  const selfOrigins = localGatewayOrigins();
  const anon: ResolvedSource[] = [];
  for (const m of collectModelsFromAllTargets()) {
    const s = deriveSourceFromModel(m);
    if (!s) continue;
    // 网关自己的地址不是上游源（否则源管理里会出现一个指向自己的「源」）
    const o = urlOrigin(s.baseUrl);
    if (o && selfOrigins.has(o)) continue;
    const fp = `${s.baseUrl}\u0000${s.apiKeyInline ?? ''}`;
    if (known.has(fp)) continue;
    known.add(fp);
    anon.push(materialize(s, creds));
  }
  // 匿名源按 id 排序，保证界面顺序稳定
  anon.sort((a, b) => a.id.localeCompare(b.id));
  return [...named, ...anon];
}

/** 按 id 找源（含匿名源） */
export function findSource(id: string): ResolvedSource | null {
  return listAllSources().find((s) => s.id === id) ?? null;
}

/**
 * 按 id 找**推导源**（只查模型配置反推出来的那部分，不含实名源）。
 *
 * 唯一的用途是区分两种「源库里找不到」的情况：
 *   · 它是推导源 —— 界面上确实列着它，只是它不是一条可增删的记录
 *   · 它真的不存在 —— 输错了 id，或源已经被删掉
 *
 * 不做这个区分的话，用户点列表里的「删除」会收到「源不存在」，
 * 而那个源明明就在眼前（见 removeSource）。
 */
export function derivedSourceById(id: string): ResolvedSource | null {
  const creds = readCredentials();
  const selfOrigins = localGatewayOrigins();
  for (const m of collectModelsFromAllTargets()) {
    const s = deriveSourceFromModel(m);
    if (!s || s.id !== id) continue;
    // 与 listAllSources 保持一致：列表里不出现的东西，也不能在这里被找到
    const o = urlOrigin(s.baseUrl);
    if (o && selfOrigins.has(o)) continue;
    return materialize(s, creds);
  }
  return null;
}

/**
 * 收集所有 target 的 profiles 里的模型条目（供匿名源推导）。
 *
 * 这里刻意读**磁盘上的 profile 文件**而不是某个 target 的当前配置：
 * 匿名源要覆盖用户所有已配置的上游，而不只是当前生效的那个。
 */
function collectModelsFromAllTargets(): ModelEntry[] {
  const out: ModelEntry[] = [];
  const root = path.join(wbSwitchHome(), 'targets');
  if (!exists(root)) return out;
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const pdir = path.join(root, d.name, 'profiles');
    let files: string[];
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const prof = readJson<{ models?: ModelEntry[] }>(path.join(pdir, f));
        if (Array.isArray(prof.models)) out.push(...prof.models);
      } catch {
        /* 跳过损坏的源文件 */
      }
    }
  }
  return out;
}

// ─────────────────────────── 增删改 ───────────────────────────

export interface UpsertSourceInput {
  /** 指定 id（新建时可省略，自动生成） */
  id?: string;
  label?: string;
  baseUrl: string;
  /** 明文 Key；给了就写入凭据库 */
  apiKey?: string;
  preferredProtocol?: WireProtocol;
}

/**
 * 新建或更新实名源。
 *
 * 用 baseUrl+key 判重：同一组合若已存在（哪怕 id 不同）直接复用，避免重复建。
 */
/**
 * 新增/更新源。
 *
 * 整体包在**跨进程锁**里：读 sources + 读 credentials + 生成 id + 两次写盘
 * 是一个不可分割的事务。不加锁时 GUI 与 CLI 同时操作会丢数据
 * （实测 5 进程并发 → 只存下 2 个，且全部退出码 0）。
 */
export function upsertSource(input: UpsertSourceInput): Source {
  return withFileLock(sourcesFile(), () => upsertSourceUnlocked(input));
}

function upsertSourceUnlocked(input: UpsertSourceInput): Source {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) throw new ProfileError('源地址不能为空。');
  const data = readSources();
  const creds = readCredentials();
  const apiKey = input.apiKey ?? '';

  // 1) 指定了 id → 按 id 更新
  if (input.id) {
    const idx = data.sources.findIndex((s) => s.id === input.id);
    if (idx < 0) throw new ProfileError(`源不存在：${input.id}`);
    const prev = data.sources[idx]!;
    const next: Source = {
      ...prev,
      baseUrl,
      label: input.label?.trim() || prev.label,
      ...(input.preferredProtocol ? { preferredProtocol: input.preferredProtocol } : {}),
    };
    if (apiKey) {
      const ref = prev.apiKeyRef ?? `src-${prev.id}`;
      creds.keys[ref] = apiKey;
      next.apiKeyRef = ref;
      delete next.apiKeyInline;
    }
    data.sources[idx] = next;
    writeCredentials(creds);
    writeSources(data);
    return next;
  }

  // 2) 未指定 id → 按 baseUrl+key 判重，命中则复用
  const dup = data.sources.find((s) => {
    const solved = materialize(s, creds);
    return solved.baseUrl === baseUrl && solved.apiKey === apiKey;
  });
  if (dup) {
    if (input.label?.trim() && input.label.trim() !== dup.label) {
      dup.label = input.label.trim();
      writeSources(data);
    }
    return dup;
  }

  // 3) 新建
  const id = makeSourceId(baseUrl, data.sources.map((s) => s.id));
  const ref = `src-${id}`;
  const next: Source = {
    id,
    label: input.label?.trim() || defaultLabel(baseUrl),
    baseUrl,
    protocolSupport: [],
    createdAt: new Date().toISOString(),
    ...(apiKey ? { apiKeyRef: ref } : {}),
    ...(input.preferredProtocol ? { preferredProtocol: input.preferredProtocol } : {}),
  };
  if (apiKey) creds.keys[ref] = apiKey;
  data.sources.push(next);
  writeCredentials(creds);
  writeSources(data);
  return next;
}

/**
 * 删除实名源。
 *
 * 若还有模型条目引用它（通过 sourceId），默认拒绝并指出引用数——
 * 直接删会让那些模型变成无源可依，比报错糟糕得多。
 *
 * `withModels: true` 时连引用它的模型条目一起删除。这是用户说「我要删掉这个上游」
 * 时真正的语义：源还在、模型也还在用它的地址，那这个上游就还在，删源只是删了个索引。
 */
export function removeSource(
  id: string,
  opts: { withModels?: boolean } = {},
): { removed: Source; unlinked: number; deletedModels: number } {
  return withFileLock(sourcesFile(), () => removeSourceUnlocked(id, opts));
}

function removeSourceUnlocked(
  id: string,
  opts: { withModels?: boolean } = {},
): { removed: Source; unlinked: number; deletedModels: number } {
  const data = readSources();
  const idx = data.sources.findIndex((s) => s.id === id);
  if (idx < 0) {
    /**
     * 推导源（anon-*）不在 sources.json 里 —— 它由模型配置现场反推，是「投影」
     * 而不是「记录」。直接报「源不存在」会让用户完全摸不着头脑：那个源就在列表里。
     *
     * 也不能顺手把它「删掉」：删的只能是模型，而模型可能挂在多个目标下，
     * 静默删除会把用户正在用的配置一起带走。
     */
    const derived = derivedSourceById(id);
    if (derived) {
      throw new ProfileError(
        `「${derived.label}」是从模型配置推导出的源，不在源库里，无法单独删除。`,
        '它只是模型的投影：即使删掉，只要还有模型用着这个地址和 Key，下次仍会出现。要让它消失请修改/删除对应模型；想独立管理它（改名、标协议、删除），点「固化」把它转为实名源。',
      );
    }
    throw new ProfileError(`源不存在：${id}`);
  }
  const target = data.sources[idx]!;

  const refs = countModelRefs(id);
  let deletedModels = 0;
  if (refs > 0) {
    if (!opts.withModels) {
      throw new ProfileError(
        `源「${target.label}」还有 ${refs} 个模型在引用，无法直接删除。`,
        `这些模型仍然指向这个地址。要删掉这个上游，请连同这 ${refs} 个模型一起删除；` +
          '只想让它们换到别的源，请先在模型页改绑。',
      );
    }
    deletedModels = deleteModelsBoundTo(id);
  }

  data.sources.splice(idx, 1);
  writeSources(data);
  // 凭据随之清理，避免残留明文
  if (target.apiKeyRef) {
    const creds = readCredentials();
    delete creds.keys[target.apiKeyRef];
    writeCredentials(creds);
  }
  return { removed: target, unlinked: 0, deletedModels };
}

/**
 * 删除所有绑定了某源的模型条目（跨全部 target 的源快照）。
 *
 * 只在「用户明确要连模型一起删」时调用：模型是用户的可用配置，
 * 静默批量删除比报错糟糕得多。
 */
function deleteModelsBoundTo(sourceId: string): number {
  const root = wbSwitchHome();
  const targetsRoot = path.join(root, 'targets');
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(targetsRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const t of dirs) {
    const pdir = path.join(targetsRoot, t, 'profiles');
    let files: string[] = [];
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(pdir, f);
      try {
        const raw = readJson<{ models?: ModelEntry[]; name?: string }>(file);
        const models = Array.isArray(raw.models) ? raw.models : [];
        const kept = models.filter((m) => String(m.sourceId ?? '').trim() !== sourceId);
        if (kept.length === models.length) continue;
        removed += models.length - kept.length;
        writeFileAtomic(
          file,
          stringifyJson({ ...raw, models: kept }, { indent: 2, trailingNewline: true, eol: '\n' }),
        );
      } catch {
        /* 坏文件跳过：删源不该被一个损坏的快照挡住 */
      }
    }
  }
  return removed;
}

/** 统计有多少模型条目通过 sourceId 引用该源 */
function countModelRefs(sourceId: string): number {
  return collectModelsFromAllTargets().filter((m) => m.sourceId === sourceId).length;
}

/**
 * 把推导源「固化」为实名源。
 *
 * 推导源是模型配置的投影，不在 sources.json 里 —— 所以它不能删、不能标协议，
 * 也无法跨工具共享一份状态（每个目标各推导一次，改一处另一处不变）。
 *
 * 固化 = 用相同的 baseUrl + Key 建一条实名记录。`listAllSources` 会按
 * (baseUrl, Key) 指纹把已固化的组合从推导列表里排除，所以固化后它不会重复出现，
 * 而是变成一条普通源：可改名、可标协议、可删除。
 *
 * `upsertSourceUnlocked` 自带判重，重复固化不会产生第二条记录。
 */
export function promoteSource(id: string): Source {
  return withFileLock(sourcesFile(), () => {
    const derived = derivedSourceById(id);
    if (!derived) throw new ProfileError(`源不存在：${id}`);
    /**
     * 推导源无 Key 时 label 会带「（无 Key）」后缀（见 deriveSourceFromModel），
     * 那是列表里的一次性提示。固化进源库后这个后缀会变成永久名字，
     * 一旦后来补了 Key 就自相矛盾 —— 源库里本来就有 hasKey 状态，不需要名字承担。
     */
    let label = derived.label.replace(/（无 Key）$/, '');
    /**
     * 同一域名下不同路径是**不同的源**（`host/v1` 与裸 `host`），但推导源的
     * label 只取 host，固化后会出现多个同名源 —— 列表里完全分不清。
     * 重名时补上路径，还重名再加序号。
     */
    const taken = new Set(readSources().sources.map((s) => s.label));
    if (taken.has(label)) {
      try {
        const u = new URL(derived.baseUrl);
        label = `${u.host}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        /* 非标准 url：保持原样，走下面的序号兜底 */
      }
      if (taken.has(label)) {
        let i = 2;
        while (taken.has(`${label} (${i})`)) i++;
        label = `${label} (${i})`;
      }
    }
    return upsertSourceUnlocked({
      baseUrl: derived.baseUrl,
      ...(derived.apiKey ? { apiKey: derived.apiKey } : {}),
      label,
    });
  });
}

/**
 * 设置/清除用户强制协议。
 *
 * 推导源同样落不了盘（它没有源记录），因此这里要和删除一样分流：
 * 报「推导源，请先固化」而不是「源不存在」—— 后者会让用户对着列表里的
 * 条目怀疑自己点错了。
 */
export function setPreferredProtocol(id: string, protocol: WireProtocol | null): Source {
  const data = readSources();
  const s = data.sources.find((x) => x.id === id);
  if (!s) {
    const derived = derivedSourceById(id);
    if (derived) {
      throw new ProfileError(
        `「${derived.label}」是从模型配置推导出的源，无法标记协议。`,
        '推导源没有落盘记录，协议标记无处保存。点「固化」把它转为实名源后即可标记。',
      );
    }
    throw new ProfileError(`源不存在：${id}`);
  }
  if (protocol) s.preferredProtocol = protocol;
  else delete s.preferredProtocol;
  writeSources(data);
  return s;
}

/**
 * 设置某个源里**某个模型**支持的协议（v2.6）。
 *
 * 为什么必须到模型粒度：同一供应商内部协议并不统一——SenseNova 的
 * SenseChat 只说 chat，推理模型只说 responses。源级清单只能表达
 * 「这个接入点会说什么」，表达不了「哪个模型说什么」，于是网关只能按
 * 客户端协议直试，猜错就是 404。
 *
 * `protocols` 传空（null / 空数组 / 全是非法值）= 删除该模型的声明，
 * 回到源级兜底。**不能存成空数组**：网关会把 [] 当作「已标记但不支持任何协议」
 * 从而整条 blocked。
 */
export function setModelProtocols(id: string, model: string, protocols: unknown): Source {
  const data = readSources();
  const s = data.sources.find((x) => x.id === id);
  if (!s) {
    const derived = derivedSourceById(id);
    if (derived) {
      throw new ProfileError(
        `「${derived.label}」是从模型配置推导出的源，无法保存模型协议。`,
        '推导源没有落盘记录。点「接管」把它转为实名源后即可标记。',
      );
    }
    throw new ProfileError(`源不存在：${id}`);
  }
  const mid = String(model ?? '').trim();
  if (!mid) throw new ProfileError('模型 id 不能为空。');
  const list = normalizeProtocols(protocols);
  const map = { ...(s.modelProtocols ?? {}) };
  if (list) map[mid] = list;
  else delete map[mid];
  if (Object.keys(map).length) s.modelProtocols = map;
  else delete s.modelProtocols;
  writeSources(data);
  return s;
}

/**
 *
 * 与 `setPreferredProtocol` 的区别：那个是**单一强制协议**（压过一切，
 * 只能表达「这个源只说 chat」）；这里是**能力清单**，用于表达
 * 「这个源同时支持 chat 与 anthropic」这种多协议供应商。
 *
 * 用途：接管推导源时，把从模型地址读出的确定结论写进源，
 * 否则绑定后地址被规范化成 chat 端点、协议却是空的，
 * 写入层会按「未知」透传，responses/anthropic 源就写错端点了。
 */
export function addProtocolMarks(
  id: string,
  protocols: WireProtocol[],
  mark: MarkSource = 'declared',
): Source {
  const data = readSources();
  const s = data.sources.find((x) => x.id === id);
  if (!s) throw new ProfileError(`源不存在：${id}`);
  if (!protocols.length) return s;

  const cur = Array.isArray(s.protocolSupport) ? s.protocolSupport : [];
  const at = new Date().toISOString();
  const next = [...cur];
  for (const p of protocols) {
    if (next.some((m) => m.protocol === p)) continue;
    next.push({ protocol: p, source: mark, at });
  }
  s.protocolSupport = next;
  writeSources(data);
  return s;
}

/**
 * 标记 / 取消标记某源里的图片模型。
 *
 * 权威副本在 `Source.imageModels`，不再写 Profile 快照——
 * 图片能力属于上游本身，与当前目标工具无关。
 *
 * 幂等：重复标记同一模型不会产生重复项；取消不存在的模型不报错。
 */
export function setImageModel(id: string, modelId: string, on: boolean): Source {
  const data = readSources();
  const s = data.sources.find((x) => x.id === id);
  if (!s) throw new ProfileError(`源不存在：${id}`);
  const cur = s.imageModels ?? [];
  const next = on
    ? cur.includes(modelId)
      ? cur
      : [...cur, modelId]
    : cur.filter((m) => m !== modelId);
  if (next.length) s.imageModels = next;
  else delete s.imageModels; // 空数组不落盘，保持文件干净
  writeSources(data);
  return s;
}

/** 读某源被标记的图片模型（兼容旧 Profile 标记的只读视图） */
export function imageModelsOf(s: Source): string[] {
  return s.imageModels ?? [];
}

/** 生成一个未占用的稳定 id（从 host 推导，撞名加数字后缀） */
function makeSourceId(baseUrl: string, taken: string[]): string {
  let host = '';
  try {
    host = new URL(baseUrl).host;
  } catch {
    host = 'source';
  }
  const base = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'source';
  if (!taken.includes(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`;
    if (!taken.includes(cand)) return cand;
  }
  return `${base}-${Date.now()}`;
}

function defaultLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** 概览统计（界面顶部展示用） */
export function sourceSummary(): {
  total: number;
  named: number;
  anonymous: number;
  /** 每个协议支持多少个源 */
  byProtocol: Record<WireProtocol, number>;
} {
  const all = listAllSources();
  const byProtocol: Record<WireProtocol, number> = { chat: 0, responses: 0, anthropic: 0, gemini: 0 };
  for (const s of all) {
    const protocols = effectiveProtocols(s);
    for (const p of protocols) byProtocol[p]++;
  }
  return {
    total: all.length,
    named: all.filter((s) => !s.anonymous).length,
    anonymous: all.filter((s) => s.anonymous).length,
    byProtocol,
  };
}

/**
 * 某个源「有效支持的协议」——供上层选用。
 *
 * 优先级：preferredProtocol（用户强制）> observed/declared 标记 > sniffed 标记。
 * 未标记任何协议时返回空数组（调用方据此判定「未知」，可触发嗅探或按 chat 兜底）。
 */
export function effectiveProtocols(s: Source): WireProtocol[] {
  if (s.preferredProtocol) return [s.preferredProtocol];
  const marks = Array.isArray(s.protocolSupport) ? s.protocolSupport : [];
  if (!marks.length) return [];
  // observed / declared 优先于 sniffed
  const strong = marks.filter((m) => m.source !== 'sniffed');
  const pool = strong.length ? strong : marks;
  // 按标记里出现顺序去重（协议偏好序）
  const out: WireProtocol[] = [];
  for (const m of pool) {
    if (!out.includes(m.protocol)) out.push(m.protocol);
  }
  return out;
}

/** 该源是否支持某协议（含「未知」语义：无任何标记时返回 undefined） */
export function supportsProtocol(s: Source, p: WireProtocol): boolean | undefined {
  const eff = effectiveProtocols(s);
  if (!eff.length) return undefined;
  return eff.includes(p);
}

/** 兜底导入时用：确保凭据库存在且可写（初始化检查） */
export function ensureSourcesDir(): void {
  fs.mkdirSync(path.dirname(sourcesFile()), { recursive: true });
}

/** 校验 baseUrl 是否像样（给 CLI 用） */
export function assertBaseUrlUsable(url: string): void {
  const u = normalizeBaseUrl(url);
  if (!u) throw new ConfigError('源地址不能为空。');
  if (!/^https?:\/\//i.test(u)) {
    throw new ConfigError(`源地址必须以 http:// 或 https:// 开头：${url}`);
  }
}
