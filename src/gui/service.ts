/**
 * GUI 服务层。
 *
 * 把 CLI 的核心能力包装成「纯函数 + 普通对象返回值」，供 IPC 直接调用。
 * 刻意不 import electron，这样可以在普通 Node 环境里跑自动化测试。
 *
 * 所有函数只做两件事之一：
 *  - 读：返回可 JSON 序列化的视图对象
 *  - 写：复用 switcher/profiles 中已有的原子写与备份逻辑，不重复实现
 */

import fs from 'node:fs';
import path from 'node:path';
import { describeError } from '../errors.js';
import type { ComboMember, ModelEntry, Profile, ProfileSummary, SwitchState } from '../types.js';
import type { WireProtocol } from '../sources/types.js';
import { startProxy, type ProtocolKind, type ProxyModelConfig } from './proxy.js';
import { hostOf, loadModels, validateModels } from '../config.js';
import { backupFile, exists, isDir, listFiles } from '../fsutil.js';
import { backupsDir, dataDir, modelsFile, profilesDir, resolveConfigRoot, getActiveTargetId, setActiveTarget, wbSwitchHome } from '../paths.js';
import {
  getTarget as getTargetById,
  listTargets,
  readCurrentTarget,
  writeCurrentTarget,
  TARGET_IDS,
  type TargetAdapter,
  type TargetId,
  type TargetInfo,
} from '../targets/index.js';
import {
  deleteProfile,
  listProfileNames,
  listProfiles,
  loadProfile,
  profileExists,
  renameProfile,
  resolveProfileName,
  saveProfile,
  validateProfileName,
} from '../profiles.js';
import { readSettings, writeSettings } from '../settings.js';
import { readState, setActive } from '../state.js';
import { ProfileError, ConfigError, UsageError } from '../errors.js';
import {
  migrateFromSourcesJson,
  readCcSwitchProviders,
  importFromCcSwitch,
  ccSwitchDbPath,
} from '../migrate.js';
import {
  prepareRoot,
  restoreFromBackup,
  snapshotCurrent,
  switchTo,
} from '../switcher.js';
import { chatEndpointOf, fetchModels, type FetchModelsResult } from './modelFetch.js';
import { detectAbilities } from './abilities.js';
import { VENDOR_TEMPLATES, findTemplate, type VendorTemplate, type TemplateModel } from './templates.js';
import {
  createCombo,
  listComboNames,
  loadCombo,
  addComboMember,
  removeComboMember,
  lintCombo,
  replaceComboMembers,
  buildComboModels,
  assertMembersResolvable,
  comboInSync,
  setComboStrategy,
} from '../combo.js';
import type { ComboStrategy } from '../types.js';
import { suggestComboStrategy, type ComboSuggestion } from '../combo-suggest.js';
import { useCombo, undoAppend } from '../appender.js';
import { applyProfileToTarget } from '../targets/apply.js';
import { gatewayChatUrl } from '../gateway/link.js';
import { getRoot, maskKeyGui } from './shared.js';
import { findSource } from '../sources/store.js';
import { readCurrentModelsFor, isProfileInSync, findProfileBySelectedModel } from '../targets/sync.js';
import { mergeComboIntoRoutes, removeAliasesFromRoutes, readRoutes, writeRoutes } from '../gateway/routes.js';
import { getDaemonStatus } from '../gateway/daemon.js';

// 启动即恢复上次选中的目标工具：GUI 进程没有命令行参数可带，
// 不在这里同步一次的话，持久化在 current-target.json 里的 Codex 会被
// 模块默认值（workbuddy）盖掉，界面与写入落点全部回到 WorkBuddy。
setActiveTarget(readCurrentTarget(wbSwitchHome()));

/** 供 UI 展示的模型条目（含脱敏信息与主机名） */
export interface ModelView {
  id: string;
  name: string;
  vendor: string;
  url: string;
  host: string;
  apiKey: string;
  keyMasked: string;
  supportsToolCall: boolean;
  supportsImages: boolean;
  supportsReasoning: boolean;
  useCustomProtocol: boolean;
  /** 仅推理模型（纯思考不产出可见回答） */
  onlyReasoning: boolean;
  /** 最大输入 token 数；null = 未配置 */
  maxInputTokens: number | null;
  /** 最大输出 token 数；null = 未配置 */
  maxOutputTokens: number | null;
  /** 支持的思考强度档位；null = 未配置 */
  reasoningEfforts: string[] | null;
  /** 未知字段，编辑时原样保留 */
  extra: Record<string, unknown>;
  /**
   * 绑定的上游源 id（源管理层）。
   * 有值 = 该模型的 url/key 由源统一提供，改源即改全部绑定模型。
   */
  sourceId?: string;
  /** 绑定源的展示名（源已删除时为空 but sourceId 仍在，说明是失效绑定） */
  sourceLabel?: string;
  /** 绑定的源是否已不存在（界面应提示修复） */
  sourceMissing?: boolean;
}

export interface ProfileDetail {
  name: string;
  description: string;
  origin: { type: string; path?: string; createdAt: string } | null;
  models: ModelView[];
  active: boolean;
  inSync: boolean;
  filePath: string;
}

export interface Overview {
  configRoot: string;
  modelsPath: string;
  dataPath: string;
  backupsPath: string;
  rootExists: boolean;
  hasModels: boolean;
  /** 当前磁盘上的 models.json 解析结果；解析失败为 null */
  currentModels: ModelView[] | null;
  currentError: string | null;
  profiles: ProfileSummary[];
  state: SwitchState;
  backupCount: number;
  appVersion: string;
  /** 当前目标工具（WorkBuddy / Codex …） */
  target: TargetInfo & { current: string };
}

export interface BackupView {
  file: string;
  path: string;
  size: number;
  mtime: string;
  /** 从文件名猜测用途 */
  kind: 'switch' | 'manual' | 'restore' | 'deleted' | 'other';
}

export interface DoctorCheck {
  name: string;
  level: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  configRoot: string;
  ok: boolean;
  checks: DoctorCheck[];
}

export interface SwitchReport {
  name: string;
  identical: boolean;
  backup: string | null;
  modelCount: number;
  previousModelCount: number;
  updatedAt: string | null;
  /** 目标工具给出的额外说明（如 Codex 生成了几个 profile） */
  notes?: string[];
}

/** 统一把异常转成可直接展示的字符串 */
function errText(err: unknown): string {
  return describeError(err);
}

// 实现已移到 ./shared.ts（避免子模块与本文件形成循环依赖）
export { getRoot } from './shared.js';

/** 当前目标工具的适配器（WorkBuddy / Codex …） */
export function getTarget(): TargetAdapter {
  return getTargetById(getActiveTargetId(), { workbuddyRoot: getRoot() });
}

/** 当前目标是哪个工具 */
export function getTargetInfo(): TargetInfo {
  return getTarget().describe();
}

/** 读取「当前目标工具」配置里生效的模型（按各工具的格式解析） */
function readCurrentModelsForTarget(root: string): ModelEntry[] | null {
  return readCurrentModelsFor(getTarget(), root);
}

export function toModelView(m: ModelEntry): ModelView {
  const known = new Set([
    'id',
    'name',
    'vendor',
    'url',
    'apiKey',
    'supportsToolCall',
    'supportsImages',
    'supportsReasoning',
    'useCustomProtocol',
    'onlyReasoning',
    'maxInputTokens',
    'maxOutputTokens',
    'reasoning',
  ]);
  const extra: Record<string, unknown> = {};
  for (const k of Object.keys(m)) {
    if (!known.has(k)) extra[k] = m[k];
  }
  // reasoning 对象里除 supportedEfforts 外的字段也原样保留
  if (m.reasoning && typeof m.reasoning === 'object') {
    const rest = { ...(m.reasoning as Record<string, unknown>) };
    delete rest.supportedEfforts;
    if (Object.keys(rest).length) extra.reasoningRest = rest;
  }
  const efforts = Array.isArray(m.reasoning?.supportedEfforts)
    ? m.reasoning!.supportedEfforts!.filter((x): x is string => typeof x === 'string' && !!x)
    : null;
  // 绑定源的展示信息（源已删除时为 null → 界面标「失效绑定」）
  const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
  const srcInfo = sid ? findSource(sid) : null;
  return {
    id: String(m.id ?? ''),
    name: String(m.name ?? m.id ?? ''),
    vendor: String(m.vendor ?? ''),
    url: String(m.url ?? ''),
    host: hostOf(typeof m.url === 'string' ? m.url : undefined),
    apiKey: String(m.apiKey ?? ''),
    keyMasked: maskKeyGui(String(m.apiKey ?? '')),
    supportsToolCall: m.supportsToolCall === true,
    supportsImages: m.supportsImages === true,
    supportsReasoning: m.supportsReasoning === true,
    useCustomProtocol: m.useCustomProtocol === true,
    onlyReasoning: m.onlyReasoning === true,
    maxInputTokens: typeof m.maxInputTokens === 'number' && Number.isFinite(m.maxInputTokens) ? m.maxInputTokens : null,
    maxOutputTokens: typeof m.maxOutputTokens === 'number' && Number.isFinite(m.maxOutputTokens) ? m.maxOutputTokens : null,
    reasoningEfforts: efforts && efforts.length ? efforts : null,
    extra,
    ...(typeof m.sourceId === 'string' && m.sourceId.trim()
      ? {
          sourceId: m.sourceId.trim(),
          ...(srcInfo ? { sourceLabel: srcInfo.label } : {}),
          ...(srcInfo ? {} : { sourceMissing: true }),
        }
      : {}),
  };
}

/** 与 CLI 保持一致的脱敏规则 */
export { maskKeyGui } from './shared.js';

/** 把 UI 编辑后的模型视图转回 models.json 结构 */
export function fromModelView(v: ModelView): ModelEntry {
  const { reasoningRest, ...restExtra } = v.extra ?? {};
  const out: ModelEntry = { ...restExtra, id: v.id.trim() } as ModelEntry;
  if (v.name.trim()) out.name = v.name.trim();
  if (v.vendor.trim()) out.vendor = v.vendor.trim();
  if (v.url.trim()) out.url = v.url.trim();
  if (v.apiKey.trim()) out.apiKey = v.apiKey.trim();
  out.supportsToolCall = v.supportsToolCall;
  out.supportsImages = v.supportsImages;
  out.supportsReasoning = v.supportsReasoning;
  out.useCustomProtocol = v.useCustomProtocol;
  if (v.onlyReasoning) out.onlyReasoning = true;
  if (v.maxInputTokens != null && Number.isFinite(v.maxInputTokens)) out.maxInputTokens = v.maxInputTokens;
  if (v.maxOutputTokens != null && Number.isFinite(v.maxOutputTokens)) out.maxOutputTokens = v.maxOutputTokens;
  const efforts = (v.reasoningEfforts ?? []).map((x) => x.trim()).filter(Boolean);
  if (efforts.length) {
    const r: ModelEntry['reasoning'] = {};
    if (reasoningRest && typeof reasoningRest === 'object') Object.assign(r, reasoningRest);
    r.supportedEfforts = efforts;
    out.reasoning = r;
  } else if (reasoningRest && typeof reasoningRest === 'object' && Object.keys(reasoningRest).length) {
    // 没有 efforts 但 reasoning 里还有别的配置，原样保留
    out.reasoning = reasoningRest as ModelEntry['reasoning'];
  }
  return out;
}

function backupKind(file: string): BackupView['kind'] {
  if (file.startsWith('deleted-')) return 'deleted';
  if (file.includes('before-restore')) return 'restore';
  if (file.startsWith('models-')) return 'switch';
  if (file.startsWith('manual-')) return 'manual';
  return 'other';
}

/**
 * 列出当前目标的备份归档。
 *
 * 扩展名来自 adapter 的 backupExt：备份是「目标配置文件的副本」，
 * WorkBuddy/Claude 是 .json，Codex 是 .toml。旧实现写死 '.json'，
 * 于是 Codex 的备份能创建却永远不在列表里（创建→列表→还原 断链）。
 *
 * 刻意**只**列本目标的扩展名：Codex 目录里历史遗留的 .json 是当年
 * 串台时误备份的 WorkBuddy models.json，把它列出来再还原会写坏 config.toml。
 */
export function listBackups(root = getRoot()): BackupView[] {
  const dir = backupsDir(root);
  return listFiles(dir, getTarget().backupExt)
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return {
          file: path.basename(p),
          path: p,
          size: st.size,
          mtime: st.mtime.toISOString(),
          kind: backupKind(path.basename(p)),
        };
      } catch {
        return null;
      }
    })
    .filter((x): x is BackupView => x !== null)
    .sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
}

export function getOverview(appVersion = '1.0.0'): Overview {
  const root = getRoot();
  const targetInfo = getTargetInfo();
  const targetId = getActiveTargetId();

  // 配置文件位置与存在性按目标工具决定（WorkBuddy 是 models.json，Codex 是 config.toml）
  const isWorkbuddy = targetId === 'workbuddy';
  const mFile = isWorkbuddy ? modelsFile(root) : targetInfo.configPath;
  const rootExists = isWorkbuddy ? isDir(root) : targetInfo.installed;

  let currentModels: ModelView[] | null = null;
  /** 原始 ModelEntry（未经 ModelView 往返），同步判定必须用它 */
  let rawCurrentModels: ModelEntry[] | null = null;
  let currentError: string | null = null;
  if (!rootExists) {
    currentError = `${targetInfo.name} 配置目录不存在：${targetInfo.configPath}`;
  } else if (!exists(mFile)) {
    currentError = null;
  } else {
    try {
      rawCurrentModels = readCurrentModelsForTarget(root);
      currentModels = rawCurrentModels ? rawCurrentModels.map(toModelView) : null;
    } catch (err) {
      currentError = errText(err);
    }
  }

  const state = rootExists ? readState(root) : { active: null, updatedAt: null, lastBackup: null };

  let profiles: ProfileSummary[] = [];
  if (rootExists) {
    try {
      // 同步判定统一委托适配器（isInSync）：WB=全量比对，Codex=选中模型属于该源。
      // 收口前这里是「先全量 listProfiles 再对 Codex 打补丁」，与 CLI 语义分叉。
      //
      // 必须用 rawCurrentModels：ModelView 往返（toModelView→fromModelView）会给
      // 缺失字段补默认值（如 supportsToolCall:false），全量比对因此永远不等，
      // 界面会永久显示「待确认」。这是个既有缺陷，收口时一并修掉。
      const tgt = getTarget();
      profiles = listProfiles(root, rawCurrentModels, state.active, (models) =>
        isProfileInSync(tgt, models, rawCurrentModels),
      );
    } catch {
      profiles = [];
    }
  }

  return {
    configRoot: root,
    modelsPath: mFile,
    dataPath: dataDir(root),
    backupsPath: backupsDir(root),
    rootExists,
    hasModels: exists(mFile),
    currentModels,
    currentError,
    profiles,
    state,
    backupCount: rootExists ? listBackups(root).length : 0,
    appVersion,
    target: { ...targetInfo, current: targetId },
  };
}

/** 列出全部目标工具（供侧栏切换器） */
export function listTargetTools(): { current: string; targets: (TargetInfo & { current: boolean })[] } {
  const current = readCurrentTarget(wbSwitchHome());
  const infos = listTargets({ workbuddyRoot: getRoot() });
  return {
    current,
    targets: infos.map((t) => ({ ...t, current: t.id === current })),
  };
}

/**
 * 切换目标工具（持久生效）。
 *
 * 切换后「当前目标」变了，源库与配置文件都跟着变，
 * 所以调用方必须重新拉一次 overview 刷新整页。
 */
export function switchTargetTool(id: string): { current: string; name: string; configPath: string } {
  if (!TARGET_IDS.includes(id as TargetId)) {
    throw new Error(`未知目标工具「${id}」。可用：${TARGET_IDS.join('、')}`);
  }
  writeCurrentTarget(wbSwitchHome(), id as TargetId);
  setActiveTarget(id);
  const t = getTarget();
  return { current: id, name: t.name, configPath: t.configPath() };
}

export function getProfile(nameOrQuery: string): ProfileDetail {
  const root = getRoot();
  const realName = resolveProfileName(root, nameOrQuery);
  const p = loadProfile(root, realName);
  const current = readCurrentModelsForTarget(root);
  const state = readState(root);
  // 同步判定统一委托适配器（与 getOverview / CLI 同一语义，不再各写一份）
  const inSync = isProfileInSync(getTarget(), p.models, current);
  return {
    name: p.name,
    description: p.description ?? '',
    origin: p.origin
      ? { type: p.origin.type, path: p.origin.path, createdAt: p.origin.createdAt }
      : null,
    models: p.models.map(toModelView),
    active: state.active?.toLowerCase() === realName.toLowerCase(),
    inSync,
    filePath: path.join(profilesDir(root), `${realName}.json`),
  };
}

export function switchProfile(nameOrQuery: string, force = false): SwitchReport {
  const root = getRoot();
  prepareRoot(root);

  // 非 WorkBuddy 目标（如 Codex）：交给适配器按它自己的格式写入
  const target = getTarget();
  if (target.id !== 'workbuddy') {
    const profile = loadProfile(root, nameOrQuery);
    if (!profile.models.length) {
      throw new Error(`源「${profile.name}」是空的，切换后目标工具将没有可用模型。`);
    }
    const prev = readCurrentModelsForTarget(root);
    // 路由补齐 + 写目标 + state 指针：唯一写入口
    const res = applyProfileToTarget({ target, root, profile, mode: 'switch' });
    return {
      name: profile.name,
      identical: false,
      backup: null,
      modelCount: res.modelCount,
      previousModelCount: prev?.length ?? 0,
      updatedAt: new Date().toISOString(),
      notes: res.notes,
    };
  }

  // 组合分流：组合的「切换」= 追加模式（不覆盖当前源）
  try {
    const profile = loadProfile(root, nameOrQuery);
    if (profile.type === 'combo') {
      const res = useCombo(profile.name, { configDir: root });
      return {
        name: res.name,
        identical: false,
        backup: null,
        modelCount: res.total,
        previousModelCount: res.total - res.added.length,
        updatedAt: new Date().toISOString(),
      };
    }
  } catch (err) {
    // 源不存在 → 沿用 switchTo 的原有报错（含候选列表）
    if (!(err instanceof ProfileError)) throw err;
  }

  const res = switchTo(nameOrQuery, { configDir: root, force });
  return {
    name: res.profile.name,
    identical: res.identical,
    backup: res.backup,
    modelCount: res.profile.models.length,
    previousModelCount: res.previousModelCount,
    updatedAt: res.platform.updatedAt,
  };
}

/** 把当前生效配置存为新源，并设为当前源（与 CLI init 行为一致） */
export function createFromCurrent(name: string, description = ''): { name: string; modelCount: number } {
  const root = getRoot();
  prepareRoot(root);
  const realName = validateProfileName(name);
  if (profileExists(root, realName)) {
    throw new Error(`源已存在：${realName}`);
  }
  const target = getTarget();
  // 目标感知：非 WorkBuddy（如 Codex）从它自己的配置还原当前模型，
  // 不再去读 WorkBuddy 的 models.json（旧实现串台 Codex 用户）。
  const profile = snapshotCurrent(
    root,
    realName,
    description || undefined,
    target.id === 'workbuddy'
      ? undefined
      : () => {
          const models = target.readModels();
          if (!models || !models.length) return null;
          return { models, file: target.configPath() };
        },
  );
  if (profile.models.length === 0) {
    throw new Error('当前配置里没有任何模型，无法保存为源。');
  }
  saveProfile(root, profile);
  setActive(root, realName, readState(root).lastBackup ?? null);
  return { name: realName, modelCount: profile.models.length };
}

export interface ManualProfileInput {
  name: string;
  description?: string;
  models: ModelView[];
}

/** 手工新建源（不切换） */
export function createManual(input: ManualProfileInput): { name: string; modelCount: number } {
  const root = getRoot();
  prepareRoot(root);
  const realName = validateProfileName(input.name);
  if (profileExists(root, realName)) {
    throw new Error(`源已存在：${realName}`);
  }
  const models = validateModels(
    input.models.map(fromModelView),
    `源「${realName}」`,
  );
  if (models.length === 0) throw new Error('至少要有一个模型条目。');
  const profile: Profile = {
    name: realName,
    description: input.description?.trim() || undefined,
    origin: { type: 'manual', createdAt: new Date().toISOString() },
    models,
  };
  saveProfile(root, profile);
  return { name: realName, modelCount: models.length };
}

// ─────────────────────── 从网关获取模型 ───────────────────────

export interface ConnectionSuggestion {
  /** 对话接口地址（用户可改） */
  url: string;
  apiKey: string;
  vendor: string;
  /** 来源说明，用于界面提示「已带入 XXX 的地址与密钥」 */
  from: string;
}

/**
 * 猜一个可用于「获取模型」的连接：优先给定源的模型里**出现次数最多**的
 * url+apiKey 组合，否则退回磁盘上 models.json 的同样规则。找不到返回 null。
 *
 * 为什么是「多数派」而不是「第一条」：
 * 同一个源里各模型各自带 url/apiKey，正常情况它们完全一致；不一致就说明
 * 这份源是拼接出来的（换过 key、从别处追加过模型、或导入时混进了另一套凭据）。
 * 此时「第一条」几乎必错 —— 追加/合并都是往列表尾部压，留在头部的那条
 * 往往是最老的。真实踩过的例子：OpenCode 源 81 个模型里 79 个是新 key、
 * 头两个还是旧 key，取第一条就把已经失效的旧 key 填进面板，接着 401
 * 「密钥无效」，而界面上显示的 key 与用户以为的完全不是同一个，极难自查。
 *
 * 取众数还有一个性质：它天然跟着「用户最近一次批量改的那套凭据」走 ——
 * 批量操作总是覆盖多数成员，落单的那几条才是需要人工确认的。
 */
export function suggestConnection(profileName?: string): ConnectionSuggestion | null {
  const root = getRoot();

  const pick = (models: ModelEntry[], from: string): ConnectionSuggestion | null => {
    // 按 url + apiKey 组合计数，取出现最多的那组（并列时取先出现的，保持稳定）
    const tally = new Map<string, { url: string; apiKey: string; vendor: string; n: number }>();
    for (const m of models) {
      if (!m.url || !m.apiKey) continue;
      const url = String(m.url);
      const apiKey = String(m.apiKey);
      const k = `${url}\u0000${apiKey}`;
      const hit = tally.get(k);
      if (hit) hit.n += 1;
      else tally.set(k, { url, apiKey, vendor: String(m.vendor || 'Custom'), n: 1 });
    }
    if (!tally.size) return null;
    let best: { url: string; apiKey: string; vendor: string; n: number } | null = null;
    for (const v of tally.values()) {
      if (!best || v.n > best.n) best = v;
    }
    return { url: best!.url, apiKey: best!.apiKey, vendor: best!.vendor, from };
  };

  if (profileName) {
    try {
      const real = resolveProfileName(root, profileName);
      const p = loadProfile(root, real);
      const hit = pick(p.models, `源「${p.name}」`);
      if (hit) return hit;
    } catch {
      /* 源不存在或损坏，继续兜底 */
    }
  }

  try {
    const cur = readCurrentModelsForTarget(root);
    if (cur) {
      const hit = pick(cur, '当前配置');
      if (hit) return hit;
    }
  } catch {
    /* 解析失败，当作没有 */
  }
  return null;
}

/** 拉取网关的模型列表。失败抛 ModelFetchError（带 hint） */
export function fetchRemoteModels(input: {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  proxyUrl?: string;
}): Promise<FetchModelsResult> {
  return fetchModels(input);
}

export interface ComposeModelsInput {
  /** 用户填的接口地址（任意形态，内部会推导成 /chat/completions） */
  url: string;
  apiKey: string;
  vendor?: string;
  /** 勾选要写入的模型 id */
  ids: string[];
  flags?: {
    supportsToolCall?: boolean;
    supportsImages?: boolean;
    supportsReasoning?: boolean;
    useCustomProtocol?: boolean;
  };
  /** 自动识别能力（按模型名推断推理/图像/纯思考/思考档位）；默认 true */
  autoDetect?: boolean;
}

/** 把「网关 + 勾选的 id」组装成可写入 models.json 的模型列表 */
export function composeModelsFromRemote(input: ComposeModelsInput): ModelView[] {
  const chatUrl = chatEndpointOf(input.url);
  const vendor = (input.vendor || 'Custom').trim() || 'Custom';
  const apiKey = input.apiKey.trim();
  const f = input.flags ?? {};
  const auto = input.autoDetect !== false;
  return input.ids
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => {
      const a = auto ? detectAbilities(id) : null;
      return toModelView({
        id,
        name: id,
        vendor,
        url: chatUrl,
        apiKey,
        supportsToolCall: a ? a.supportsToolCall : (f.supportsToolCall ?? true),
        supportsImages: a ? a.supportsImages : (f.supportsImages ?? false),
        supportsReasoning: a ? a.supportsReasoning : (f.supportsReasoning ?? false),
        onlyReasoning: a ? a.onlyReasoning : false,
        useCustomProtocol: f.useCustomProtocol ?? false,
        reasoning: a?.reasoningEfforts?.length ? { supportedEfforts: a.reasoningEfforts } : undefined,
      });
    });
}

/** 把模板的模型列表 + Key 组装成 ModelView[]（保留每模型的默认能力） */
export function composeModelsFromTemplate(
  templateId: string,
  apiKey: string,
  selectedIds: string[],
): ModelView[] {
  const t = findTemplate(templateId);
  if (!t) throw new Error(`找不到模板：${templateId}`);
  const url = chatEndpointOf(t.baseUrl);
  const key = apiKey.trim();
  const byId = new Map(t.models.map((m: TemplateModel) => [m.id, m]));
  return selectedIds
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => {
      const tm = byId.get(id);
      return toModelView({
        id,
        name: id,
        vendor: t.vendor,
        url,
        apiKey: key,
        supportsToolCall: tm?.supportsToolCall ?? true,
        supportsImages: tm?.supportsImages ?? false,
        supportsReasoning: tm?.supportsReasoning ?? false,
        useCustomProtocol: false,
      });
    });
}

/** 获取全部模板列表（给界面展示） */
export function listTemplates(): VendorTemplate[] {
  return VENDOR_TEMPLATES;
}

/** 保存源的模型改动；若该源正是当前源，同步写入 models.json */export function saveProfileModels(
  name: string,
  models: ModelView[],
  description?: string,
): { synced: boolean; modelCount: number } {
  const root = getRoot();
  const realName = resolveProfileName(root, name);
  const prev = loadProfile(root, realName);
  const next = validateModels(models.map(fromModelView), `源「${realName}」`);
  if (next.length === 0) throw new Error('源至少要保留一个模型。');

  saveProfile(root, {
    ...prev,
    name: realName,
    description: description !== undefined ? description.trim() || undefined : prev.description,
    models: next,
  });

  const state = readState(root);
  const isActive = state.active?.toLowerCase() === realName.toLowerCase();
  if (isActive) {
    // 目标感知：非 WorkBuddy（如 Codex）用适配器写它自己的配置；
    // switchTo 只懂 models.json，会误把 JSON 写进 Codex 侧。
    const target = getTarget();
    if (target.id !== 'workbuddy') {
      // 重存 = 把编辑后的源内容同步过去（整体替换语义 + 补路由），唯一写入口
      applyProfileToTarget({
        target,
        root,
        profile: { ...prev, name: realName, models: next },
        mode: 'resave',
        updateState: false,
      });
    } else {
      // WorkBuddy：用切换逻辑写盘，自带备份与回读校验
      switchTo(realName, { configDir: root, force: true });
    }
    return { synced: true, modelCount: next.length };
  }
  return { synced: false, modelCount: next.length };
}

export function removeProfile(name: string): { name: string; keptCopy: string | null } {
  const root = getRoot();
  const realName = resolveProfileName(root, name);
  const state = readState(root);
  const kept = deleteProfile(root, realName);
  if (state.active?.toLowerCase() === realName.toLowerCase()) {
    // 源被删掉后指针失效，清空以避免 doctor 报错
    setActive(root, null, state.lastBackup ?? null);
  }
  return { name: realName, keptCopy: kept };
}

export function renameProfileTo(oldName: string, newName: string): { from: string; to: string } {
  const root = getRoot();
  const from = resolveProfileName(root, oldName);
  const to = validateProfileName(newName);
  if (from.toLowerCase() === to.toLowerCase()) return { from, to: from };
  if (profileExists(root, to)) throw new Error(`源已存在：${to}`);
  renameProfile(root, from, to);
  const state = readState(root);
  if (state.active?.toLowerCase() === from.toLowerCase()) {
    setActive(root, to, state.lastBackup ?? null);
  }
  return { from, to };
}

export function exportProfile(name: string, dest: string): { file: string; modelCount: number } {
  const root = getRoot();
  const realName = resolveProfileName(root, name);
  const profile = loadProfile(root, realName);
  fs.writeFileSync(dest, `${JSON.stringify(profile.models, null, 2)}\n`, 'utf8');
  return { file: dest, modelCount: profile.models.length };
}

/** 从外部 models.json 导入为新源 */
export function importProfile(file: string, name: string): { name: string; modelCount: number } {
  const root = getRoot();
  prepareRoot(root);
  const realName = validateProfileName(name);
  if (profileExists(root, realName)) throw new Error(`源已存在：${realName}`);
  const models = loadModels(file);
  if (models.length === 0) throw new Error('该文件里没有任何模型条目。');
  saveProfile(root, {
    name: realName,
    description: `导入自 ${path.basename(file)}`,
    origin: { type: 'file', path: file, createdAt: new Date().toISOString() },
    models,
  });
  return { name: realName, modelCount: models.length };
}

/** 手动备份当前生效配置（WorkBuddy=models.json，Codex=config.toml） */
export function backupNow(): { file: string; size: number } {
  const root = getRoot();
  const target = getTarget();
  // 目标感知：备份当前目标工具的真实配置文件；旧实现写死 models.json，
  // Codex 页签下点「立即备份」实际备份的是 WorkBuddy 的文件（串台）。
  const src = target.id === 'workbuddy' ? modelsFile(root) : target.configPath();
  if (!exists(src)) throw new Error(`当前没有可备份的配置文件：${src}`);
  const targetDir = backupsDir(root);
  const saved = backupFile(src, targetDir, 'manual');
  if (!saved) throw new Error('备份失败：源文件不存在');
  const st = fs.statSync(saved);
  return { file: path.basename(saved), size: st.size };
}

/** 读取设置 */
export function getSettings(): { autoBackup: boolean } {
  return readSettings(getRoot());
}

/** 修改设置 */
export function saveSettings(patch: { autoBackup?: boolean }): { autoBackup: boolean } {
  const next = writeSettings(getRoot(), patch);
  return { autoBackup: next.autoBackup };
}

export function restoreBackup(fileName: string): { active: string | null; safety: string | null } {
  const root = getRoot();
  prepareRoot(root);
  const target = path.join(backupsDir(root), path.basename(fileName));
  if (!exists(target)) throw new Error(`备份文件不存在：${fileName}`);
  const tgt = getTarget();
  const isWb = tgt.id === 'workbuddy';
  // 目标感知：安全快照与还原都作用于当前目标自己的配置文件。
  // 旧实现写死 models.json：Codex 页签下还原会覆盖 WorkBuddy 的 models.json（串台）。
  const srcFile = isWb ? modelsFile(root) : tgt.configPath();
  const safety = exists(srcFile) ? backupFile(srcFile, backupsDir(root), 'models-before-restore') : null;
  if (!isWb) {
    // 非 WorkBuddy：备份就是该目标配置文件的归档副本，直接原样恢复，
    // 并按内容回填当前源指针（Codex 的 readModels 只回选中模型）。
    fs.copyFileSync(target, srcFile);
    let active: string | null = null;
    try {
      const models = tgt.readModels();
      active = findProfileBySelectedModel(root, models?.[0]?.id ?? '');
    } catch {
      /* 解析失败时指针置空，界面提示用户重新选择 */
    }
    setActive(root, active, readState(root).lastBackup ?? null);
    return { active, safety };
  }
  const res = restoreFromBackup(root, target);
  return { active: res.active, safety };
}

/** 删除一个备份文件（只删 backups/ 里的归档，不动 models.json） */
export function deleteBackup(fileName: string): { file: string } {
  const root = getRoot();
  const target = path.join(backupsDir(root), path.basename(fileName));
  if (!exists(target)) throw new Error(`备份文件不存在：${fileName}`);
  fs.rmSync(target);
  return { file: path.basename(fileName) };
}

export function runDoctor(): DoctorReport {
  const root = getRoot();
  const checks: DoctorCheck[] = [];
  const push = (name: string, level: DoctorCheck['level'], detail: string) =>
    checks.push({ name, level, detail });

  if (!isDir(root)) {
    push('配置目录', 'fail', `不存在：${root}`);
    return { configRoot: root, ok: false, checks };
  }
  push('配置目录', 'ok', root);

  try {
    prepareRoot(root);
    push('写入权限', 'ok', dataDir(root));
  } catch (err) {
    push('写入权限', 'fail', errText(err));
  }

  // 目标感知：按当前目标工具读它自己的生效配置（Codex 是 config.toml），
  // 诊断的应该是用户正在用的那份配置，而不是永远诊断 WorkBuddy 的 models.json。
  const target = getTarget();
  const isWb = target.id === 'workbuddy';
  const mFile = isWb ? modelsFile(root) : target.configPath();
  const fileLabel = isWb ? 'models.json' : target.configPath().split('/').pop() ?? '配置文件';
  let diskModels: ModelEntry[] | null = null;
  if (!exists(mFile)) {
    push(fileLabel, 'warn', `不存在（${target.name} 会使用内置/登录态模型）`);
  } else {
    try {
      diskModels = readCurrentModelsForTarget(root);
      const noKey = (diskModels ?? []).filter((m) => !m.apiKey).length;
      push(
        fileLabel,
        noKey > 0 ? 'warn' : 'ok',
        `${diskModels?.length ?? 0} 个模型${noKey ? `，${noKey} 个未设置 apiKey` : ''}`,
      );
    } catch (err) {
      push(fileLabel, 'fail', errText(err));
    }
  }

  const names = listProfileNames(root);
  if (names.length === 0) {
    push('源', 'warn', '还没有源，用「保存当前配置」创建第一个');
  } else {
    const broken: string[] = [];
    for (const n of names) {
      try {
        loadProfile(root, n);
      } catch (err) {
        broken.push(`${n}（${errText(err)}）`);
      }
    }
    push('源', broken.length ? 'fail' : 'ok', broken.length ? broken.join('; ') : `${names.length} 个，全部可读`);
  }

  const state = readState(root);
  if (!state.active) {
    push('当前源', 'warn', '未设置');
  } else {
    const hit = names.find((n) => n.toLowerCase() === state.active!.toLowerCase());
    if (!hit) {
      push('当前源', 'fail', `指向不存在的源「${state.active}」`);
    } else if (diskModels === null) {
      push('当前源', 'warn', `「${hit}」，但配置文件不存在`);
    } else {
      const p = loadProfile(root, hit);
      // 同步判定统一委托适配器（WB=全量比对，Codex=选中模型属于该源）
      const same = isProfileInSync(getTarget(), p.models, diskModels);
      push(
        '当前源',
        same ? 'ok' : 'warn',
        same
          ? `「${hit}」与磁盘一致（${isWb ? `${p.models.length} 个模型` : `当前选中 ${diskModels![0]!.id}`}）`
          : `「${hit}」与磁盘内容不一致（可能在界面里改过）`,
      );
    }
  }

  const bks = listBackups(root);
  push('备份', bks.length ? 'ok' : 'warn', bks.length ? `${bks.length} 个` : '暂无备份');

  // 密钥安全检查：源文件含明文 apiKey，提醒用户注意文件权限
  const hasKeys = (diskModels ?? []).some((m) => m.apiKey);
  const profileFiles = names.length;
  if (hasKeys || profileFiles > 0) {
    push(
      '密钥安全',
      'warn',
      `API Key 以明文存储在 models.json 和源文件中，注意不要将这些文件提交到公开仓库或分享给他人`,
    );
  }

  return {
    configRoot: root,
    ok: checks.every((c) => c.level !== 'fail'),
    checks,
  };
}

// ─────────────────────────── 协议转换代理 ───────────────────────────

let proxyState: { port: number; stop: () => void; models: Map<string, ProxyModelConfig> } | null = null;

/**
 * 检测模型需要的协议类型。
 * 根据 url 域名推断：
 *   api.anthropic.com → anthropic
 *   generativelanguage.googleapis.com → gemini
 *   其它 → openai（直通）
 */
export function detectProtocol(url: string): ProtocolKind {
  const u = url.toLowerCase();
  if (u.includes('anthropic.com')) return 'anthropic';
  if (u.includes('generativelanguage.googleapis.com')) return 'gemini';
  return 'openai';
}

/**
 * 启动协议转换代理。
 *
 * 扫描当前 models.json，对每个模型检测协议：
 *   - openai → 直通，不需要代理
 *   - anthropic / gemini → 需要代理翻译
 *
 * 如果有需要翻译的模型，启动本地代理，返回代理地址。
 * WorkBuddy 只需要把需要翻译的模型的 url 改为代理地址。
 *
 * @param proxyUrl 可选的出站代理地址
 * @returns 代理信息（端口、代理 url），如果不需要代理返回 null
 */
export async function startProtocolProxy(proxyUrl?: string): Promise<{
  port: number;
  proxyBaseUrl: string;
  needsProxy: string[];
} | null> {
  // 目标感知：协议转换代理只服务于 WorkBuddy 的 models.json（替换其中的 url）。
  // 非 WorkBuddy 目标（如 Codex）走网关转发，网关自带协议转换，用不到它；
  // 旧实现仍扫描 WorkBuddy 的 models.json，在 Codex 页签下点开会误改 WorkBuddy 配置。
  if (getActiveTargetId() !== 'workbuddy') return null;

  // 先停旧的
  if (proxyState) {
    proxyState.stop();
    proxyState = null;
  }

  const root = getRoot();
  const mFile = modelsFile(root);
  if (!fs.existsSync(mFile)) return null;
  const models = loadModels(mFile);

  const routeTable = new Map<string, ProxyModelConfig>();
  const needsProxy: string[] = [];

  for (const m of models) {
    if (!m.url || !m.apiKey) continue;
    const proto = detectProtocol(m.url);
    if (proto === 'openai') continue; // 直通，不需要代理
    routeTable.set(m.id, {
      modelId: m.id,
      targetUrl: m.url,
      apiKey: m.apiKey,
      protocol: proto,
    });
    needsProxy.push(m.id);
  }

  if (needsProxy.length === 0) return null;

  const envProxy = proxyUrl || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  const { port, stop } = await startProxy({
    port: 0, // 自动选端口
    models: routeTable,
    proxyUrl: envProxy,
  });

  proxyState = { port, stop, models: routeTable };

  return {
    port,
    proxyBaseUrl: gatewayChatUrl(port),
    needsProxy,
  };
}

/** 停止协议代理 */
export function stopProtocolProxy(): void {
  if (proxyState) {
    proxyState.stop();
    proxyState = null;
  }
}

/** 查询代理状态 */
export function getProxyStatus(): { running: boolean; port: number; models: string[] } {
  if (!proxyState) return { running: false, port: 0, models: [] };
  return {
    running: true,
    port: proxyState.port,
    models: [...proxyState.models.keys()],
  };
}

// ── 迁移与外部导入 ──

/** 把旧 wbs 的扁平 sources.json 迁移为 profiles/*.json */
export function migrateLegacy(overwrite = false) {
  return migrateFromSourcesJson(undefined, overwrite);
}

/** 列出 CC Switch 里的 provider（只读） */
export function listCcSwitch(appTypes?: string[]) {
  const providers = readCcSwitchProviders(appTypes);
  return { dbPath: ccSwitchDbPath(), providers };
}

/** 从 CC Switch 批量导入为 profiles */
export function importCcSwitch(appTypes?: string[], overwrite = false, onlyNames?: string[]) {
  return importFromCcSwitch(appTypes, overwrite, onlyNames);
}

/**
 * 生成「代理模式」的 models.json：
 * 对需要翻译的模型，把 url 替换为本地代理地址。
 * 不需要翻译的模型保持原样。
 */
export function getProxiedModelsJson(proxyBaseUrl: string): ModelEntry[] {
  const root = getRoot();
  const mFile = modelsFile(root);
  if (!fs.existsSync(mFile)) return [];
  const models = loadModels(mFile);
  return models.map((m) => {
    const proto = detectProtocol(m.url || '');
    if (proto === 'openai') return m; // 原样
    // 替换 url 为代理地址
    return { ...m, url: proxyBaseUrl };
  });
}

// ─────────────────────────── 组合（模型组） ───────────────────────────

/** GUI 简化入参 → ComboMember（每成员单后端；多级 fallback 由多条成员或后端表单表达） */
function toComboMembers(inputs: ComboMemberInput[]): ComboMember[] {
  /**
   * 协议声明必须原样带下去：GUI 的成员行「协议」写的是**强覆盖**，
   * 如果这里丢掉，用户选了协议却静默不生效 —— 比不提供入口更糟。
   * 空数组不落字段（网关会把 [] 当作「已标记但不支持任何协议」而全 blocked）。
   */
  const withProto = (s: ComboSourceView): ComboMember['sources'][number] => {
    const protocols = Array.isArray(s.protocols) ? s.protocols.filter(Boolean) : [];
    return { profile: s.profile, model: s.model, ...(protocols.length ? { protocols } : {}) };
  };
  return inputs.map((m) => ({
    alias: m.alias,
    sources:
      Array.isArray(m.sources) && m.sources.length
        ? m.sources.map(withProto)
        : [withProto({ profile: m.profile, model: m.model })],
  }));
}

export interface ComboView {
  name: string;
  description: string;
  /** 成员链：别名 → (源, 模型) */
  members: ComboMember[];
  /** 聚合后的模型条数（WorkBuddy 里看到的模型数） */
  modelCount: number;
  /** 与磁盘 models.json 是否一致（追加模式下 == 已追加） */
  inSync: boolean;
  lint: { alias: string; problems: string[] }[];
  /** 组合策略（缺省 = 按成员顺序，与旧版一致） */
  strategy?: ComboStrategy;
}

/** 列出全部组合（type=combo 的源） */
export function listCombos(): ComboView[] {
  const root = getRoot();
  const out: ComboView[] = [];
  const current = readCurrentModelsForTarget(root);
  for (const n of listComboNames(root)) {
    try {
      const p = loadCombo(root, n);
      out.push({
        name: p.name,
        description: p.description ?? '',
        members: p.combo,
        modelCount: p.models.length,
        inSync: current !== null && comboInSyncSafe(root, p, current),
        lint: lintCombo(root, n),
        ...(p.strategy ? { strategy: p.strategy } : {}),
      });
    } catch {
      /* 跳过损坏的组合 */
    }
  }
  return out;
}

/**
 * 保存组合策略（传 null = 清除，回到「按成员顺序」）。
 *
 * 返回最新 lint：策略里的引用错误（分类器没建路由、目标不存在）要立刻
 * 在界面上显示出来，而不是等请求失败才发现。
 */
export function setComboStrategyGui(
  name: string,
  strategy: ComboStrategy | null,
): { name: string; strategy?: ComboStrategy; lint: { alias: string; problems: string[] }[] } {
  const root = getRoot();
  const p = setComboStrategy(root, name, strategy);
  return {
    name: p.name,
    ...(p.strategy ? { strategy: p.strategy } : {}),
    lint: lintCombo(root, name),
  };
}

/**
 * 组合策略推荐：按成员命名推断图片 / 强模型 / 便宜模型，给出可直接保存的策略。
 *
 * 纯本地推断（`combo-suggest.ts`），不调用模型：配置推荐要即时、可预期、零成本。
 */
export function suggestComboStrategyGui(name: string): ComboSuggestion {
  const root = getRoot();
  const p = loadCombo(root, name);
  return suggestComboStrategy({
    name: p.name,
    members: p.combo,
    routeAliases: listRouteAliases(),
  });
}

/**
 * 可作分类器 / 外部目标的路由别名清单。
 *
 * 智能策略的下拉要能选「任一已有路由」——分类器本身通常是某个便宜的小模型，
 * 图片规则则指向图片路由。只给组合成员的别名是不够的。
 */
export function listRouteAliases(): { alias: string; kind: 'chat' | 'image' }[] {
  try {
    return readRoutes(getRoot()).routes.map(r => ({ alias: r.alias, kind: r.kind ?? 'chat' }));
  } catch {
    return [];
  }
}

function comboInSyncSafe(root: string, p: Profile, current: ModelEntry[]): boolean {
  try {
    // 组合级同步判断：models.json 里有 id=组合名 的网关条目即已追加
    return comboInSync(root, p, current);
  } catch {
    return false;
  }
}

export interface ComboMemberInput {
  alias: string;
  profile: string;
  model: string;
  /**
   * 完整备用链（可选，优先生效）：顺序 = 网关顺序调度的 fallback 顺序。
   * 界面编辑多后端时用它；只传 profile/model 时等价于单后端。
   */
  sources?: ComboSourceView[];
}

/** 创建组合（成员 = [{alias, profile, model}, ...]，按数组顺序 fallback） */
export function createComboGui(name: string, members: ComboMemberInput[], description?: string): { name: string; memberCount: number } {
  const root = getRoot();
  const norm = createCombo(
    root,
    name,
    toComboMembers(members),
    description,
  );
  return { name: norm.name, memberCount: norm.combo?.length ?? members.length };
}

/** 组合追加成员 */
export function addComboMemberGui(comboName: string, member: ComboMemberInput): { name: string; memberCount: number } {
  const root = getRoot();
  const p = addComboMember(root, comboName, toComboMembers([member])[0]!);
  return { name: p.name, memberCount: p.combo?.length ?? 0 };
}

/** 组合移除成员 */
export function removeComboMemberGui(comboName: string, alias: string): { name: string; memberCount: number } {
  const root = getRoot();
  const p = removeComboMember(root, comboName, alias);
  return { name: p.name, memberCount: p.combo?.length ?? 0 };
}

/** 删除组合（保留被删副本，与普通源删除一致）；同步清理组合级路由 */
export function deleteCombo(name: string): { name: string; keptCopy: string | null } {
  const root = getRoot();
  let aliases = [name];
  try {
    const combo = loadCombo(root, name);
    aliases = [combo.name, ...combo.combo.map(m => m.alias)];
  } catch {
    /* 已损坏的组合照删 */
  }
  removeAliasesFromRoutes(root, aliases);
  return removeProfile(name);
}

// ── 组合成员的备用链（一个模型名 → 多个源/模型，按顺序 fallback） ──

export interface ComboSourceView {
  profile: string;
  model: string;
  /**
   * 该后端实际支持的协议（强覆盖，空/缺省 = 逐层回落）。
   * 界面上的成员行「协议」就是写在这里：同一源里两个模型协议不同时，
   * 在组内钉死比改源配置更不容易出错。
   */
  protocols?: WireProtocol[];
}

/**
 * 成员备用链的统一改写入口：改完立刻校验引用、重算 models 并落盘。
 * 顺序即网关的顺序调度顺序（第 1 个是主用，后面依次是备用）。
 */
function editComboSources(
  comboName: string,
  alias: string,
  fn: (sources: ComboSourceView[]) => ComboSourceView[],
): { name: string; alias: string; sources: ComboSourceView[] } {
  const root = getRoot();
  const combo = loadCombo(root, comboName);
  const member = combo.combo.find((m) => m.alias === alias);
  if (!member) throw new ProfileError(`组合「${combo.name}」里没有成员 ${alias}。`);
  const next = fn([...member.sources]);
  if (next.length === 0) {
    throw new UsageError(`「${alias}」至少要保留一个来源；想彻底不要它请移除成员。`);
  }
  member.sources = next;
  assertMembersResolvable(root, [member]);
  combo.models = buildComboModels(root, combo.name, combo.combo);
  saveProfile(root, combo);
  mergeComboIntoRoutes(root, combo); // 组合级路由同步刷新（备用链变了就更新）
  return { name: combo.name, alias, sources: member.sources };
}

/** 给成员的备用链追加一个后端（追加在末尾 = 最后才用） */
export function addComboBackend(
  comboName: string,
  alias: string,
  source: ComboSourceView,
): { name: string; alias: string; sources: ComboSourceView[] } {
  return editComboSources(comboName, alias, (list) => {
    if (list.some((s) => s.profile === source.profile && s.model === source.model)) {
      throw new ConfigError(
        `「${alias}」已经挂了 ${source.profile}/${source.model}。`,
        '同一个源里同一个模型重复挂没有意义。',
      );
    }
    const protocols = Array.isArray(source.protocols) ? source.protocols.filter(Boolean) : [];
    return [...list, { profile: source.profile, model: source.model, ...(protocols.length ? { protocols } : {}) }];
  });
}

/** 从成员的备用链移除第 index 个后端 */
export function removeComboBackend(
  comboName: string,
  alias: string,
  index: number,
): { name: string; alias: string; sources: ComboSourceView[] } {
  return editComboSources(comboName, alias, (list) => {
    if (!Number.isInteger(index) || index < 0 || index >= list.length) {
      throw new UsageError(`后端序号越界：${index}`);
    }
    list.splice(index, 1);
    return list;
  });
}

/** 调整备用链顺序：把第 from 个移到第 to 个位置（界面上的「上移/下移」） */
export function moveComboBackend(
  comboName: string,
  alias: string,
  from: number,
  to: number,
): { name: string; alias: string; sources: ComboSourceView[] } {
  return editComboSources(comboName, alias, (list) => {
    if (!Number.isInteger(from) || from < 0 || from >= list.length) throw new UsageError(`后端序号越界：${from}`);
    const target = Math.min(list.length - 1, Math.max(0, to));
    const [moved] = list.splice(from, 1);
    list.splice(target, 0, moved!);
    return list;
  });
}

/** 把组合追加进当前 models.json（与点击侧栏组合源切换同语义） */
export function applyCombo(name: string): { name: string; added: number; skipped: number; total: number } {
  const root = getRoot();
  const res = useCombo(name, { configDir: root });
  return { name: res.name, added: res.added.length, skipped: res.skipped.length, total: res.total };
}

// ─────────────────────────── 组合：修改 / 撤回追加 ───────────────────────────

/** 整体修改组合成员（编辑模态提交） */
export function updateComboGui(name: string, members: ComboMemberInput[]): { name: string; memberCount: number } {
  const root = getRoot();
  const p = replaceComboMembers(root, name, toComboMembers(members));
  return { name: p.name, memberCount: p.combo?.length ?? members.length };
}

/** 撤回一次追加：移除该组合写入 models.json 的条目 + 清理路由 + 出 appended 记录 */
export function undoAppendGui(name: string): { name: string; removed: string[]; total: number } {
  const root = getRoot();
  return undoAppend(name, { configDir: root });
}

// ─────────────────────────── 组合：试跑 / 调度策略 ───────────────────────────

export interface ComboTestResult {
  ok: boolean;
  ms: number;
  status: number;
  /** 失败时网关回传的逐后端原因（形如 `源/模型：502 …`） */
  attempts: string[];
  message: string;
  /** 网关没在跑：链路无从验证，需要先启动 */
  needsGateway?: boolean;
  /** 实际用哪些客户端协议试过（按顺序） */
  tried?: string[];
  /**
   * 网关判「协议不匹配」时，每个后端各自支持什么。
   *
   * 这是唯一能直接告诉用户「该把谁的协议改成什么」的信息，
   * 只塞在一行 message 里太浪费 —— 界面要按行渲染并给操作入口。
   */
  blocks?: { profile: string; model: string; protocols: string[]; reason: string }[];
}

/** 单次试跑的中间结果（多一个「是不是协议问题」的判定，不对外暴露） */
interface ComboProbeOutcome extends ComboTestResult {
  protocolMismatch: boolean;
}

/** 按指定客户端协议打一次最小请求 */
async function probeComboOnce(base: string, name: string, protocol: 'chat' | 'responses'): Promise<ComboProbeOutcome> {
  const t0 = Date.now();
  const path = protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses';
  const body =
    protocol === 'chat'
      ? { model: name, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }
      : { model: name, input: 'ping', max_output_tokens: 16, stream: false };

  const fetched = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(70_000),
  }).then(
    (r) => ({ ok: true as const, r }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  if (!fetched.ok) {
    return {
      ok: false,
      ms: Date.now() - t0,
      status: 0,
      attempts: [],
      message: `连不上网关：${describeError(fetched.err)}`,
      protocolMismatch: false,
    };
  }

  const res = fetched.r;
  const ms = Date.now() - t0;
  const text = await res.text().catch(() => '');
  if (res.ok) {
    return { ok: true, ms, status: res.status, attempts: [], message: `通了（${protocol} · ${ms}ms）`, protocolMismatch: false };
  }

  let attempts: string[] = [];
  let message = text.slice(0, 400) || `HTTP ${res.status}`;
  let protocolMismatch = false;
  let blocks: ComboTestResult['blocks'];
  try {
    const j = JSON.parse(text) as {
      error?: {
        type?: string;
        message?: string;
        attempts?: unknown;
        details?: { backends?: { profile?: string; model?: string; protocols?: unknown; reason?: string }[] };
      };
    };
    if (Array.isArray(j.error?.attempts)) attempts = j.error!.attempts!.map((a) => String(a));
    if (typeof j.error?.message === 'string') message = j.error.message;
    protocolMismatch = j.error?.type === 'protocol_mismatch';
    const list = j.error?.details?.backends;
    if (Array.isArray(list) && list.length) {
      blocks = list.map((b) => ({
        profile: String(b.profile ?? ''),
        model: String(b.model ?? ''),
        protocols: Array.isArray(b.protocols) ? b.protocols.map(String) : [],
        reason: String(b.reason ?? ''),
      }));
    }
  } catch {
    /* 非 JSON 响应：保留原文，够定位了 */
  }
  return { ok: false, ms, status: res.status, attempts, message, protocolMismatch, ...(blocks ? { blocks } : {}) };
}

/**
 * 试跑一个组合：经本地网关发一次最小请求。
 *
 * 为什么走网关而不是逐个后端直连：组合的语义是「网关按成员顺序调度」。
 * 直连成员只能证明那个源活着，证明不了组合会选中它（还有冷却、协议协商、
 * 协议转换在中间）。这里要回答的正是「我现在切过去发消息，会不会立刻挂」。
 *
 * 先 mergeComboIntoRoutes：试跑必须针对**当前**成员，而不是上次追加时
 * 留下的旧路由（改了成员但没重新追加，也应该能试）。
 *
 * 协议矩阵：先 chat、遇 protocol_mismatch 再试 responses。
 * 早前写死 chat，于是「只服务 Codex」的组合（成员全是 responses-only）
 * 试跑必然报错，而 Codex 切过去其实是通的 —— 用错工具得出的错误结论。
 * 只有明确是协议问题时才换协议重试；网络/鉴权/限流重试没有意义。
 */
export async function testCombo(name: string): Promise<ComboTestResult> {
  const root = getRoot();
  const combo = loadCombo(root, name);
  mergeComboIntoRoutes(root, combo);

  const st = getDaemonStatus(root);
  if (!st.running) {
    return {
      ok: false,
      ms: 0,
      status: 0,
      attempts: [],
      needsGateway: true,
      message: '网关没在运行：试跑要经过网关的调度与协议协商，先启动网关',
    };
  }
  const base = `http://127.0.0.1:${st.port ?? readRoutes(root).port}`;

  const tried: ('chat' | 'responses')[] = [];
  for (const proto of ['chat', 'responses'] as const) {
    tried.push(proto);
    const r = await probeComboOnce(base, name, proto);
    if (r.ok) {
      return {
        ok: true,
        ms: r.ms,
        status: r.status,
        attempts: r.attempts,
        tried,
        ...(tried.length > 1 ? { message: `${r.message}：chat 不通，换 responses 才通` } : { message: r.message }),
      };
    }
    if (!r.protocolMismatch) {
      // 不是协议问题（网络/鉴权/限流）：换协议重试没有意义
      return { ok: false, ms: r.ms, status: r.status, attempts: r.attempts, message: r.message, tried, ...(r.blocks ? { blocks: r.blocks } : {}) };
    }
    if (proto === 'responses') {
      return {
        ok: false,
        ms: r.ms,
        status: r.status,
        attempts: r.attempts,
        tried,
        message: `${r.message}（chat 与 responses 都不通，是协议问题）`,
        ...(r.blocks ? { blocks: r.blocks } : {}),
      };
    }
  }
  /* 循环必然在上面 return，这里只为类型收敛 */
  return { ok: false, ms: 0, status: 0, attempts: [], message: '未知结果', tried };
}

/** 当前调度策略（模型组页顶部开关的读取端） */
export function getSchedulingGui(): { scheduling: 'priority' | 'round-robin'; port: number } {
  const f = readRoutes(getRoot());
  return { scheduling: f.scheduling === 'round-robin' ? 'round-robin' : 'priority', port: f.port };
}

/**
 * 改调度策略：写 routes.json 即可，网关热加载后立即生效（不用重启）。
 * priority = 按成员顺序，跳过不健康后端；round-robin = 在可用后之间轮转分摊。
 */
export function setSchedulingGui(mode: 'priority' | 'round-robin'): { scheduling: string } {
  if (mode !== 'priority' && mode !== 'round-robin') {
    throw new UsageError(`调度策略只能是 priority（按序优先）或 round-robin（轮转分摊），收到：${String(mode)}`);
  }
  const root = getRoot();
  const f = readRoutes(root);
  f.scheduling = mode;
  writeRoutes(root, f);
  return { scheduling: mode };
}

// ─────────────── 源管理 / 图片 / 网关面板 ───────────────
// 实现已移到 ./sources-gui.ts 与 ./image-gui.ts（service.ts 拆分，阶段⑧）。
// 这里 re-export 保持对外契约不变：main.ts / preload.ts 无需改动。
export {
  getSourcesOverview,
  addSourceGui,
  sniffSourceGui,
  removeSourceGui,
  promoteSourceGui,
  adoptAllSourcesGui,
  updateSourceGui,
  setSourceProtocolGui,
  sourceModelsGui,
  fetchSourceModelsGui,
  setModelProtocolsGui,
  setModelProtocolsBatchGui,
  probeSourceProtocolsGui,
  fillProtocolsGui,
  protocolDiagnostics,
  bindModelsGui,
  getBindingsGui,
  derivedSourceUsageGui,
} from './sources-gui.js';
export type { SourceView, SourcesOverview, SourceModelView, AddSourceInput, SniffSummary } from './sources-gui.js';

export {
  getSequencePanel,
  saveSequenceConfig,
  resetSequenceState,
  blockSequenceBackend,
  startGateway,
  restartGateway,
  getImageOverview,
  markImageModel,
  addImageRoute,
  removeImageRoute,
  generateImage,
  editImage,
} from './image-gui.js';
export type {
  ImageModelView,
  ImageRouteView,
  ImageOverview,
  SequenceBackendView,
  SequencePanelView,
  GatewayTimeouts,
  ImageGenInput,
  ImageGenResult,
  ImageEditInput,
} from './image-gui.js';
