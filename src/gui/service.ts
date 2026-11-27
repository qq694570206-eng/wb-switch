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
import { startProxy, type ProtocolKind, type ProxyModelConfig } from './proxy.js';
import { hostOf, loadModels, modelsEqual, validateModels } from '../config.js';
import { backupFile, exists, isDir, listFiles, readJson, removeQuietly } from '../fsutil.js';
import { backupsDir, dataDir, gatewayDataDir, modelsFile, profilesDir, resolveConfigRoot, getActiveTargetId, setActiveTarget, wbSwitchHome } from '../paths.js';
import {
  createTargets,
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
  readCurrentModels,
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
} from '../combo.js';
import { useCombo, undoAppend } from '../appender.js';
import { applyProfileToTarget } from '../targets/apply.js';
import { gatewayBase, gatewayChatUrl } from '../gateway/link.js';
import {
  listAllSources,
  findSource,
  upsertSource,
  removeSource,
  setPreferredProtocol,
  sourceSummary,
  effectiveProtocols,
  assertBaseUrlUsable,
} from '../sources/store.js';
import { sniffAndPersist, protocolStatus } from '../sources/sniff.js';
import { judgeSource, judgeAll } from '../sources/select.js';
import { bindModelToSource, findOrphanBindings } from '../sources/bind.js';
import { readRules, upsertRule, removeRule, setRuleEnabled, isConversionImplemented } from '../translate/rules.js';
import type { WireProtocol } from '../sources/types.js';
import { readCurrentModelsFor, isProfileInSync, findProfileBySelectedModel } from '../targets/sync.js';
import { mergeComboIntoRoutes, removeAliasesFromRoutes } from '../gateway/routes.js';
import { addRoute, readRoutes, removeRoute, validateAlias, writeRoutes, ensureRoutesForModels, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS, type RouteBackend } from '../gateway/routes.js';
import { DEFAULT_SEQ_CONFIG, normalizeSeqConfig, seqConfigFromRoutes, type SeqConfig } from '../gateway/sequence.js';
import { getDaemonStatus, startDaemon, stopDaemon, pingGateway } from '../gateway/daemon.js';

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

export function getRoot(): string {
  return resolveConfigRoot();
}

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
export function maskKeyGui(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return `${key.slice(0, 2)}${'*'.repeat(Math.max(key.length - 2, 1))}`;
  if (key.length < 12) return `${key.slice(0, 3)}${'*'.repeat(key.length - 5)}${key.slice(-2)}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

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

export function listBackups(root = getRoot()): BackupView[] {
  return listFiles(backupsDir(root), '.json')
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
 * 猜一个可用于「获取模型」的连接：优先给定源的第一个带 url+apiKey 的模型，
 * 否则退回磁盘上 models.json 的第一个。找不到返回 null。
 */
export function suggestConnection(profileName?: string): ConnectionSuggestion | null {
  const root = getRoot();

  const pick = (models: ModelEntry[], from: string): ConnectionSuggestion | null => {
    const hit = models.find((m) => m.url && m.apiKey);
    if (!hit) return null;
    return {
      url: String(hit.url),
      apiKey: String(hit.apiKey),
      vendor: String(hit.vendor || 'Custom'),
      from,
    };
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
  return inputs.map((m) => ({
    alias: m.alias,
    sources:
      Array.isArray(m.sources) && m.sources.length
        ? m.sources.map((s) => ({ profile: s.profile, model: s.model }))
        : [{ profile: m.profile, model: m.model }],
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
      });
    } catch {
      /* 跳过损坏的组合 */
    }
  }
  return out;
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
    return [...list, { profile: source.profile, model: source.model }];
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

// ─────────────────────────── 图片模型 ───────────────────────────

export interface ImageModelView {
  profile: string;
  model: string;
  host: string;
}

export interface ImageRouteView {
  alias: string;
  backends: { profile: string; model: string }[];
}

export interface ImageOverview {
  /** 各源里标记为 api=images 的模型 */
  models: ImageModelView[];
  /** 图片路由（kind=image） */
  routes: ImageRouteView[];
  /** 全部源名（供标记表单下拉） */
  profiles: { name: string; models: string[] }[];
  gatewayPort: number | null;
  gatewayRunning: boolean;
}

/** 单个后端的调度状态（页面「模型组 → 调度策略」表格一行） */
export interface SequenceBackendView {
  /** profile/model */
  key: string;
  profile: string;
  model: string;
  /** 引用该后端的路由别名（同一后端可能被多条路由共用） */
  aliases: string[];
  /** 是否仍被路由引用（false = 路由已删，只剩历史状态） */
  inRoutes: boolean;
  /** 连续异常次数（成功即清零） */
  consecutive: number;
  /** 已累计的异常组数 */
  groups: number;
  cooling: boolean;
  cooldownRemainMs: number;
  /** 当前是否被调度跳过 */
  skipped: boolean;
  /** 累计进入冷却次数 */
  enterCount: number;
  lastFailAt: string;
  lastCooldownAt: string;
  /** 累计失败次数（观测，与 okCount 同口径→可算成功率） */
  failCount: number;
  /** 累计成功次数（观测，与失败统计口径对称） */
  okCount: number;
  /** 最近一次成功时间（空串 = 从未） */
  lastOkAt: string;
}

export interface SequencePanelView {
  /** 当前生效调度参数（网关在跑时取网关内存里的活值） */
  config: SeqConfig;
  defaults: SeqConfig;
  /** routes.json 里是否显式写过 scheduler 段 */
  configured: boolean;
  gatewayRunning: boolean;
  port: number | null;
  routeCount: number;
  backendCount: number;
  backends: SequenceBackendView[];
  /** 状态来源：gateway = 实时内存；file = 网关没跑，读上次落盘；none = 无状态 */
  source: 'gateway' | 'file' | 'none';
  stateSavedAt: string;
  /** 传输层时间预算（routes.json 顶层，与调度参数分开存） */
  timeouts: GatewayTimeouts;
  timeoutDefaults: GatewayTimeouts;
}

/** 传输层时间预算（ms） */
export interface GatewayTimeouts {
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
}

function seqStateFile(): string {
  return path.join(gatewayDataDir(), 'seq-state.json');
}

interface RawSeqStats {
  config?: Partial<SeqConfig>;
  backends?: {
    key: string;
    consecutive?: number;
    groups?: number;
    cooling?: boolean;
    cooldownRemainMs?: number;
    skipped?: boolean;
    enterCount?: number;
    lastFailAt?: string;
    lastCooldownAt?: string;
    failCount?: number;
    okCount?: number;
    lastOkAt?: string;
  }[];
}

/** 拉网关 /wb-gateway/stats 的 sequence 段；网关没跑/超时返回 null */
async function fetchSeqStats(port: number): Promise<RawSeqStats | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch(`${gatewayBase(port)}/wb-gateway/stats`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = (await res.json()) as { sequence?: RawSeqStats };
    return body.sequence ?? null;
  } catch {
    return null;
  }
}

/** 模型组页的调度面板：参数 + 各后端异常/冷却实况 */
export async function getSequencePanel(): Promise<SequencePanelView> {
  const root = getRoot();
  const file = readRoutes(root);

  // 路由里出现过的后端（去重），保留别名引用，便于界面显示「这个后端被谁在用」
  const aliasMap = new Map<string, string[]>();
  for (const r of file.routes) {
    for (const b of r.backends) {
      if (!b?.profile || !b?.model) continue;
      const key = `${b.profile}/${b.model}`;
      const arr = aliasMap.get(key) ?? [];
      if (!arr.includes(r.alias)) arr.push(r.alias);
      aliasMap.set(key, arr);
    }
  }

  const base = (key: string): SequenceBackendView => {
    const i = key.indexOf('/');
    return {
      key,
      profile: i < 0 ? key : key.slice(0, i),
      model: i < 0 ? '' : key.slice(i + 1),
      aliases: aliasMap.get(key) ?? [],
      inRoutes: aliasMap.has(key),
      consecutive: 0,
      groups: 0,
      cooling: false,
      cooldownRemainMs: 0,
      skipped: false,
      enterCount: 0,
      lastFailAt: '',
      lastCooldownAt: '',
      failCount: 0,
      okCount: 0,
      lastOkAt: '',
    };
  };

  const status = getDaemonStatus(root);
  const port = status.port ?? file.port ?? null;
  const live = port ? await fetchSeqStats(port) : null;

  const byKey = new Map<string, SequenceBackendView>();
  for (const key of aliasMap.keys()) byKey.set(key, base(key));

  let source: SequencePanelView['source'] = 'none';
  let stateSavedAt = '';

  if (live?.backends?.length) {
    source = 'gateway';
    for (const s of live.backends) {
      if (!s?.key) continue;
      const v = byKey.get(s.key) ?? base(s.key);
      v.consecutive = Number(s.consecutive) || 0;
      v.groups = Number(s.groups) || 0;
      v.cooling = s.cooling === true;
      v.cooldownRemainMs = Number(s.cooldownRemainMs) || 0;
      v.skipped = s.skipped === true;
      v.enterCount = Number(s.enterCount) || 0;
      v.lastFailAt = s.lastFailAt || '';
      v.lastCooldownAt = s.lastCooldownAt || '';
      v.failCount = Number(s.failCount) || 0;
      v.okCount = Number(s.okCount) || 0;
      v.lastOkAt = s.lastOkAt || '';
      byKey.set(s.key, v);
    }
  } else if (exists(seqStateFile())) {
    // 网关没跑（或刚崩）：读上次落盘状态，冷却剩余按当时的时间戳现算
    try {
      const raw = readJson<{
        savedAt?: string;
        states?: Record<string, { consecutive?: number; groups?: number; cooldownUntil?: number; enterCount?: number; lastFailAt?: number; lastCooldownAt?: number; failCount?: number; okCount?: number; lastOkAt?: number }>;
      }>(seqStateFile());
      source = 'file';
      stateSavedAt = typeof raw.savedAt === 'string' ? raw.savedAt : '';
      for (const [key, s] of Object.entries(raw.states ?? {})) {
        const v = byKey.get(key) ?? base(key);
        const until = Number(s?.cooldownUntil) || 0;
        const remain = until > 0 ? Math.max(0, until - Date.now()) : 0;
        v.consecutive = Number(s?.consecutive) || 0;
        v.groups = Number(s?.groups) || 0;
        v.cooling = remain > 0;
        v.cooldownRemainMs = remain;
        v.skipped = remain > 0;
        v.enterCount = Number(s?.enterCount) || 0;
        v.lastFailAt = s?.lastFailAt ? new Date(Number(s.lastFailAt)).toISOString() : '';
        v.lastCooldownAt = s?.lastCooldownAt ? new Date(Number(s.lastCooldownAt)).toISOString() : '';
        v.failCount = Number(s?.failCount) || 0;
        v.okCount = Number(s?.okCount) || 0;
        v.lastOkAt = s?.lastOkAt ? new Date(Number(s.lastOkAt)).toISOString() : '';
        byKey.set(key, v);
      }
    } catch {
      /* 损坏的状态文件当空处理 */
    }
  }

  const config = seqConfigFromRoutes(file, DEFAULT_SEQ_CONFIG);
  const effective = live?.config ? normalizeSeqConfig({ ...config, ...live.config }) : config;

  // 有问题的排前面：更符合「一打开就想看谁被停用了」
  const backends = [...byKey.values()].sort((a, b) => {
    const rank = (v: SequenceBackendView) => (v.skipped ? 0 : v.consecutive > 0 || v.groups > 0 ? 1 : 2);
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.key.localeCompare(b.key);
  });

  return {
    config: effective,
    defaults: DEFAULT_SEQ_CONFIG,
    configured: !!file.scheduler,
    gatewayRunning: !!live,
    port,
    routeCount: file.routes.length,
    backendCount: aliasMap.size,
    backends,
    source,
    stateSavedAt,
    timeouts: readTimeouts(file),
    timeoutDefaults: {
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      firstByteTimeoutMs: DEFAULT_FIRST_BYTE_TIMEOUT_MS,
    },
  };
}

/** 读 routes.json 里的传输层时间预算（缺省回落默认值） */
function readTimeouts(file: ReturnType<typeof readRoutes>): GatewayTimeouts {
  return {
    connectTimeoutMs: file.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    firstByteTimeoutMs: file.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  };
}

/**
 * 保存调度参数到 routes.json（网关每个请求都会重读，保存即生效，无需重启）。
 * 传输层时间预算一并写顶层字段：它不属于 scheduler 段（调度是“怎么选”，传输是“等多久”）。
 */
export function saveSequenceConfig(
  patch: Partial<SeqConfig> & Partial<GatewayTimeouts>,
): { config: SeqConfig; changed: string[]; timeouts: GatewayTimeouts } {
  const root = getRoot();
  const file = readRoutes(root);
  const cur = seqConfigFromRoutes(file, DEFAULT_SEQ_CONFIG);
  const next = normalizeSeqConfig({ ...cur, ...patch });
  const changed: string[] = (Object.keys(next) as (keyof SeqConfig)[]).filter((k) => next[k] !== cur[k]);
  file.scheduler = next;

  // 时间预算：只接受合理范围，非法值忽略（不让手抖把网关弄成 1ms 全超时）
  const curT = readTimeouts(file);
  const pick = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
  const nextT: GatewayTimeouts = {
    connectTimeoutMs: pick(patch.connectTimeoutMs, 1000, 300_000, curT.connectTimeoutMs),
    firstByteTimeoutMs: pick(patch.firstByteTimeoutMs, 1000, 3_600_000, curT.firstByteTimeoutMs),
  };
  file.connectTimeoutMs = nextT.connectTimeoutMs;
  file.firstByteTimeoutMs = nextT.firstByteTimeoutMs;
  if (nextT.connectTimeoutMs !== curT.connectTimeoutMs) changed.push('connectTimeoutMs');
  if (nextT.firstByteTimeoutMs !== curT.firstByteTimeoutMs) changed.push('firstByteTimeoutMs');

  writeRoutes(root, file);
  return { config: next, changed, timeouts: nextT };
}

/** 手动解除停用：清空所有后端的异常计数与冷却 */
export async function resetSequenceState(): Promise<{ via: 'gateway' | 'file' | 'none'; cleared: number; message: string }> {
  const root = getRoot();
  const file = readRoutes(root);
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port;
  if (port) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch(`${gatewayBase(port)}/wb-gateway/sequence/reset`, {
        method: 'POST',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const body = (await res.json()) as { cleared?: number };
        const cleared = Number(body.cleared) || 0;
        return { via: 'gateway', cleared, message: cleared ? `已清空 ${cleared} 条调度状态` : '当前没有异常/冷却记录' };
      }
    } catch {
      /* 落到下面删文件 */
    }
  }
  // 网关没跑：直接删落盘状态（下次启动即空表）
  const had = exists(seqStateFile());
  removeQuietly(seqStateFile());
  return {
    via: had ? 'file' : 'none',
    cleared: 0,
    message: had ? '网关未运行，已清除落盘状态（重启后从零开始）' : '网关未运行，也没有落盘状态',
  };
}

function ensureGatewayRunning(root: string): Promise<number | null> {
  return (async () => {
    const status = getDaemonStatus(root);
    if (status.running && status.port && (await pingGateway(status.port))) return status.port;
    const { port } = startDaemon(root);
    for (let i = 0; i < 40; i++) {
      if (await pingGateway(port)) return port;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  })();
}

/** 图片页：网关手动启动 / 重启（用户可见的兜底操作） */
export function startGateway(): { ok: boolean; port: number | null; message: string } {
  const root = getRoot();
  try {
    // 重启语义：先尝试启动；报「已在运行」就 stop 再启动
    const { port } = startDaemon(root);
    return { ok: true, port, message: `网关已启动（端口 ${port}）` };
  } catch (err) {
    const msg = String((err as Error).message);
    if (/已在运行/.test(msg)) {
      return { ok: true, port: getDaemonStatus(root).port, message: `网关已在运行（${msg.match(/pid \d+/)?.[0] ?? ''}）` };
    }
    return { ok: false, port: null, message: msg };
  }
}

export async function restartGateway(): Promise<{ ok: boolean; port: number | null; message: string }> {
  const root = getRoot();
  try {
    const status = getDaemonStatus(root);
    if (status.running) await stopDaemon(root);
  } catch {
    /* 停不了就硬启 */
  }
  try {
    const { port } = startDaemon(root);
    for (let i = 0; i < 40; i++) {
      if (await pingGateway(port)) return { ok: true, port, message: `网关已重启（端口 ${port}）` };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, port: null, message: '网关启动超时（6 秒内未探活成功）' };
  } catch (err) {
    return { ok: false, port: null, message: String((err as Error).message) };
  }
}

/** 图片页签总览：已标记模型 + 图片路由 + 可标记的源/模型清单 */
export async function getImageOverview(): Promise<ImageOverview> {
  const root = getRoot();
  const models: ImageModelView[] = [];
  const profiles: { name: string; models: string[] }[] = [];
  for (const n of listProfileNames(root)) {
    try {
      const p = loadProfile(root, n);
      profiles.push({ name: p.name, models: p.models.map((m) => m.id) });
      for (const m of p.models) {
        if ((m as Record<string, unknown>).api === 'images') {
          models.push({ profile: p.name, model: m.id, host: hostOf(m.url) });
        }
      }
    } catch {
      /* skip */
    }
  }
  const file = readRoutes(root);
  const routes: ImageRouteView[] = file.routes
    .filter((r) => r.kind === 'image')
    .map((r) => ({ alias: r.alias, backends: r.backends.map((b) => ({ profile: b.profile, model: b.model })) }));
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port ?? null;
  // 不只看 pid：pid 活着也可能是陈旧进程，真实探活才算「在跑」
  let alive = false;
  if (port) {
    try {
      alive = await pingGateway(port);
    } catch {
      alive = false;
    }
  }
  return { models, routes, profiles, gatewayPort: port, gatewayRunning: alive };
}

/** 标记 / 取消标记源模型为图片模型 */
export function markImageModel(profileName: string, modelId: string, on: boolean): { profile: string; model: string } {
  const root = getRoot();
  const real = resolveProfileName(root, profileName);
  const p = loadProfile(root, real);
  const hit = p.models.find((m) => m.id === modelId);
  if (!hit) throw new Error(`源「${p.name}」里没有模型 ${modelId}`);
  if (on) (hit as Record<string, unknown>).api = 'images';
  else delete (hit as Record<string, unknown>).api;
  saveProfile(root, p);
  return { profile: p.name, model: hit.id };
}

/** 新建图片路由（kind=image，成员按序 fallback） */
export function addImageRoute(
  alias: string,
  backends: ComboMemberInput[],
  options: { force?: boolean } = {},
): { alias: string; backendCount: number } {
  const root = getRoot();
  validateAlias(alias);
  const parsed: RouteBackend[] = backends.map((b) => ({ profile: b.profile, model: b.model }));
  if (parsed.length === 0) throw new Error('图片路由至少要有一个后端。');
  addRoute(root, alias, parsed, { force: options.force === true, kind: 'image' });
  return { alias, backendCount: parsed.length };
}

/** 删除图片路由 */
export function removeImageRoute(alias: string): { alias: string; removed: boolean } {
  const root = getRoot();
  return { alias, removed: removeRoute(root, alias) !== null };
}

export interface ImageGenInput {
  alias: string;
  prompt: string;
  size?: string;
  format?: string;
  responseFormat?: 'url' | 'b64_json';
  watermark?: boolean;
  promptExtend?: boolean;
}

export interface ImageGenResult {
  images: { url?: string; dataUrl?: string }[];
  raw?: unknown;
}

/** 生图（走网关 /v1/images/generations，自动拉起网关） */
export async function generateImage(input: ImageGenInput): Promise<ImageGenResult> {
  const root = getRoot();
  const port = await ensureGatewayRunning(root);
  if (!port) throw new Error('网关无法启动（wb-switch gateway status 排查）');
  const payload: Record<string, unknown> = { model: input.alias, prompt: input.prompt };
  if (input.size) payload.size = input.size;
  if (input.format) payload.output_format = input.format;
  payload.response_format = input.responseFormat ?? 'url';
  if (input.watermark === false) payload.watermark = false;
  if (input.promptExtend === false) payload.prompt_extend = false;
  return callImageEndpoint(port, '/v1/images/generations', payload);
}

export interface ImageEditInput extends ImageGenInput {
  /** 本地文件路径 / https URL / data URL */
  images: string[];
}

/** 图片编辑（走网关 /v1/images/edits，本地文件自动转 data URL） */
export async function editImage(input: ImageEditInput): Promise<ImageGenResult> {
  const root = getRoot();
  const port = await ensureGatewayRunning(root);
  if (!port) throw new Error('网关无法启动（wb-switch gateway status 排查）');
  if (!input.images?.length) throw new Error('图片编辑至少需要一张输入图片。');
  const dataUrls = input.images.slice(0, 5).map(resolveImageInputPath);
  const payload: Record<string, unknown> = {
    model: input.alias,
    prompt: input.prompt,
    images: dataUrls.map((u) => ({ image_url: u })),
  };
  if (input.size) payload.size = input.size;
  if (input.format) payload.output_format = input.format;
  payload.response_format = input.responseFormat ?? 'url';
  if (input.watermark === false) payload.watermark = false;
  return callImageEndpoint(port, '/v1/images/edits', payload);
}

function resolveImageInputPath(input: string): string {
  if (/^https?:\/\//i.test(input) || input.startsWith('data:')) return input;
  const file = path.resolve(input);
  if (!fs.existsSync(file)) throw new Error(`图片不存在：${input}`);
  const ext = path.extname(file).toLowerCase().replace('.', '') || 'png';
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  return `data:image/${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

async function callImageEndpoint(port: number, endpoint: string, payload: Record<string, unknown>): Promise<ImageGenResult> {
  const res = await fetch(`${gatewayBase(port)}${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}：${String(json?.error?.message ?? text).slice(0, 300)}`);
  }
  const data: any[] = Array.isArray(json?.data) ? json.data : [];
  const images: { url?: string; dataUrl?: string }[] = [];
  for (const it of data) {
    if (it?.url) images.push({ url: String(it.url) });
    else if (it?.b64_json) images.push({ dataUrl: `data:image/png;base64,${String(it.b64_json)}` });
  }
  return { images };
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

// ─────────────────────────── 源管理 / 转换规则（GUI 接口） ───────────────────────────

/** 界面用的源视图（Key 已脱敏） */
export interface SourceView {
  id: string;
  label: string;
  baseUrl: string;
  protocols: WireProtocol[];
  /** 各协议判定：原生 / 可转换（含目标）/ 不可用 */
  modes: Record<WireProtocol, string>;
  maskedKey: string;
  hasKey: boolean;
  /** 由旧数据推导（未落盘），需「固化」才能独立管理 */
  anonymous: boolean;
  /** 最近嗅探时间；stale = 超过 7 天或从未嗅探 */
  sniffedAt?: string;
  stale: boolean;
  preferredProtocol?: WireProtocol;
}

export interface SourcesOverview {
  sources: SourceView[];
  summary: {
    total: number;
    named: number;
    anonymous: number;
    byProtocol: Record<WireProtocol, number>;
  };
  /** 转换规则摘要（界面提示用） */
  rules: { id: string; from: WireProtocol; to: WireProtocol; enabled: boolean; implemented: boolean; scopeText: string; note?: string }[];
}

const ALL_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/** 源列表 + 协议判定 + 规则摘要，一次拿全（界面首屏只需一次 IPC） */
export function getSourcesOverview(): SourcesOverview {
  const all = listAllSources();
  const rules = readRules();

  const sources: SourceView[] = all.map((s) => {
    const protocols = effectiveProtocols(s);
    const modes = {} as Record<WireProtocol, string>;
    for (const need of ALL_PROTOCOLS) {
      const v = judgeSource(s, need);
      modes[need] =
        v.mode === 'native'
          ? protocols.length
            ? '原生'
            : '未标记（直试）'
          : v.mode === 'convertible'
            ? `转换→${v.upstreamProtocol}`
            : '不可用';
    }
    const st = protocolStatus(s);
    return {
      id: s.id,
      label: s.label,
      baseUrl: s.baseUrl,
      protocols,
      modes,
      maskedKey: s.apiKey ? maskKeyGui(s.apiKey) : '',
      hasKey: Boolean(s.apiKey),
      anonymous: s.anonymous,
      ...(st.sniffedAt ? { sniffedAt: st.sniffedAt } : {}),
      stale: st.stale,
      ...(s.preferredProtocol ? { preferredProtocol: s.preferredProtocol } : {}),
    };
  });

  return {
    sources,
    summary: sourceSummary(),
    rules: rules.rules.map((r) => ({
      id: r.id,
      from: r.from,
      to: r.to,
      enabled: r.enabled,
      implemented: isConversionImplemented(r.from, r.to),
      scopeText:
        r.scope.kind === 'global'
          ? '全局'
          : r.scope.kind === 'source'
            ? `仅源 ${r.scope.sourceId}`
            : `仅客户端 ${r.scope.clientId}`,
      ...(r.note ? { note: r.note } : {}),
    })),
  };
}

export interface AddSourceInput {
  baseUrl: string;
  apiKey?: string;
  label?: string;
  /** 添加后是否立即嗅探 */
  sniff?: boolean;
  /** 只跑指纹不请求 */
  fingerprintOnly?: boolean;
}

export interface SniffSummary {
  sourceId: string;
  reachable: boolean;
  modelCount?: number;
  supported: WireProtocol[];
  probes: { protocol: WireProtocol; verdict: string; status: number; detail: string }[];
}

/** 新增源（可选立即嗅探） */
export async function addSourceGui(input: AddSourceInput): Promise<{ source: SourceView; sniff?: SniffSummary }> {
  assertBaseUrlUsable(input.baseUrl);
  const src = upsertSource({
    baseUrl: input.baseUrl,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.label ? { label: input.label } : {}),
  });
  let sniff: SniffSummary | undefined;
  if (input.sniff !== false) {
    const res = await sniffAndPersist(
      { ...src, apiKey: input.apiKey ?? findSource(src.id)?.apiKey ?? '' },
      { fingerprintOnly: input.fingerprintOnly === true },
    );
    sniff = toSniffSummary(res);
  }
  const view = getSourcesOverview().sources.find((s) => s.id === src.id);
  return { source: view!, ...(sniff ? { sniff } : {}) };
}

/** 对已有源重新嗅探 */
export async function sniffSourceGui(id: string, opts: { fingerprintOnly?: boolean } = {}): Promise<SniffSummary> {
  const s = findSource(id);
  if (!s) throw new Error(`源不存在：${id}`);
  const res = await sniffAndPersist(s, { fingerprintOnly: opts.fingerprintOnly === true });
  return toSniffSummary(res);
}

function toSniffSummary(res: {
  sourceId: string;
  reachable: boolean;
  modelCount?: number;
  supported: WireProtocol[];
  probes: { protocol: WireProtocol; verdict: string; status: number; detail: string }[];
}): SniffSummary {
  return {
    sourceId: res.sourceId,
    reachable: res.reachable,
    ...(res.modelCount !== undefined ? { modelCount: res.modelCount } : {}),
    supported: res.supported,
    probes: res.probes.map((p) => ({ protocol: p.protocol, verdict: p.verdict, status: p.status, detail: p.detail })),
  };
}

/** 删除源（被引用会抛错，界面据此提示） */
export function removeSourceGui(id: string): { label: string } {
  const r = removeSource(id);
  return { label: r.removed.label };
}

/** 手动强制/清除某源的协议 */
export function setSourceProtocolGui(id: string, protocol: WireProtocol | null): SourceView {
  setPreferredProtocol(id, protocol);
  const v = getSourcesOverview().sources.find((s) => s.id === id);
  if (!v) throw new Error(`源不存在：${id}`);
  return v;
}

/** 更新源的名称/地址/Key（Key 留空表示不改） */
export function updateSourceGui(
  id: string,
  patch: { label?: string; baseUrl?: string; apiKey?: string },
): SourceView {
  const cur = findSource(id);
  if (!cur) throw new Error(`源不存在：${id}`);
  if (cur.anonymous && !cur.id.startsWith('anon-') === false) {
    // 推导源没有落盘记录，改它等于新建一个实名源
    const created = upsertSource({
      baseUrl: patch.baseUrl ?? cur.baseUrl,
      ...(patch.apiKey ? { apiKey: patch.apiKey } : { apiKey: cur.apiKey }),
      ...(patch.label ? { label: patch.label } : { label: cur.label }),
    });
    const v = getSourcesOverview().sources.find((s) => s.id === created.id);
    if (!v) throw new Error('创建源失败');
    return v;
  }
  upsertSource({
    id,
    baseUrl: patch.baseUrl ?? cur.baseUrl,
    ...(patch.label ? { label: patch.label } : {}),
    ...(patch.apiKey ? { apiKey: patch.apiKey } : {}),
  });
  const v = getSourcesOverview().sources.find((s) => s.id === id);
  if (!v) throw new Error('更新后读取源失败');
  return v;
}

/** 新增/更新转换规则 */
export function upsertRuleGui(input: {
  from: WireProtocol;
  to: WireProtocol;
  enabled: boolean;
  sourceId?: string;
  note?: string;
}): { id: string } {
  const r = upsertRule({
    from: input.from,
    to: input.to,
    enabled: input.enabled,
    ...(input.sourceId ? { scope: { kind: 'source', sourceId: input.sourceId } } : {}),
    ...(input.note ? { note: input.note } : {}),
  });
  return { id: r.id };
}

/** 启用/禁用规则 */
export function setRuleEnabledGui(id: string, enabled: boolean): { id: string; enabled: boolean } {
  const r = setRuleEnabled(id, enabled);
  return { id: r.id, enabled: r.enabled };
}

/** 删除规则 */
export function removeRuleGui(id: string): { removed: boolean } {
  return { removed: removeRule(id) };
}

/** 某协议下每个源的可用性（排查「某客户端为什么用不了」） */
export function protocolDiagnostics(need: WireProtocol): {
  need: WireProtocol;
  rows: { label: string; id: string; mode: string; reason: string; upstream?: string }[];
} {
  const rows = judgeAll(need).map((v) => ({
    label: v.source.label,
    id: v.source.id,
    mode: v.mode,
    reason: v.reason,
    ...(v.upstreamProtocol ? { upstream: v.upstreamProtocol } : {}),
  }));
  return { need, rows };
}

/**
 * 给某个源快照里的模型绑定/解绑上游源。
 *
 * 只改源快照（不碰目标配置文件）：绑定关系属于 wb-switch 自己的数据，
 * 下次「切换」时才会物化到客户端配置。这样用户在界面上调整绑定时
 * 不会意外改动 WorkBuddy 正在用的模型。
 *
 * @param modelIds 要操作的模型 id；省略 = 全部模型
 * @param sourceId  绑定的源；null = 解绑（保留当前 url/key 作为独立配置）
 */
export function bindModelsGui(
  profileName: string,
  modelIds: string[] | null,
  sourceId: string | null,
): { name: string; bound: number; unbound: number } {
  const root = getRoot();
  const prof = loadProfile(root, profileName);
  const want = modelIds && modelIds.length ? new Set(modelIds) : null;

  let bound = 0;
  let unbound = 0;
  const models = prof.models.map((m) => {
    const id = String(m.id ?? '');
    if (want && !want.has(id)) return m;
    if (sourceId) {
      bound++;
      return bindModelToSource(m, sourceId);
    }
    if (m.sourceId) unbound++;
    return bindModelToSource(m, null);
  });

  saveProfile(root, { ...prof, models });
  return { name: profileName, bound, unbound };
}

/** 绑定总览：哪些模型绑了源、哪些绑定已失效 */
export function getBindingsGui(): {
  bindings: { target: string; profile: string; modelId: string; sourceId: string; sourceLabel: string; missing: boolean }[];
  orphanCount: number;
} {
  const snaps = collectAllSnapshots();
  const bindings: { target: string; profile: string; modelId: string; sourceId: string; sourceLabel: string; missing: boolean }[] = [];
  for (const s of snaps) {
    for (const m of s.models) {
      const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
      if (!sid) continue;
      const src = findSource(sid);
      bindings.push({
        target: s.target,
        profile: s.profile,
        modelId: String(m.id ?? ''),
        sourceId: sid,
        sourceLabel: src?.label ?? '(已删除)',
        missing: !src,
      });
    }
  }
  return { bindings, orphanCount: bindings.filter((b) => b.missing).length };
}

/** 读所有 target 的源快照（供绑定总览） */
function collectAllSnapshots(): { target: string; profile: string; models: ModelEntry[] }[] {
  const out: { target: string; profile: string; models: ModelEntry[] }[] = [];
  const root = path.join(wbSwitchHome(), 'targets');
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const t of dirs) {
    const pdir = path.join(root, t, 'profiles');
    let files: string[] = [];
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(pdir, f), 'utf8')) as { models?: ModelEntry[] };
        if (Array.isArray(raw.models)) out.push({ target: t, profile: f.replace(/\.json$/, ''), models: raw.models });
      } catch {
        /* 跳过损坏快照 */
      }
    }
  }
  return out;
}
