/**
 * 源（profile）存储管理。
 *
 * 布局（多目标工具版，每个 target 一份，互不影响）：
 *   ~/.wb-switch/targets/<targetId>/profiles/<safeName>.json  —— 该工具的源快照
 *   ~/.wb-switch/targets/<targetId>/state.json                —— 该工具的激活源指针
 *   ~/.wb-switch/targets/<targetId>/backups/                  —— 该工具的备份 & 删除的源
 *
 * 读写路径必须分开（见 profileReadPath / profileWritePath）：
 *   读允许跨 target 兜底（网关按全局源名解析），写绝不跨 target。
 *
 * 每个源文件内容：
 * { "name": "...", "description": "...", "origin": {...}, "models": [ ... ] }
 */

import fs from 'node:fs';
import path from 'node:path';
import { ProfileError } from './errors.js';
import type { Profile, ProfileSummary } from './types.js';
import {
  ensureDir,
  exists,
  listFiles,
  moveFile,
  readJson,
  stringifyJson,
  timestamp,
  writeFileAtomic,
} from './fsutil.js';
import { backupsDir, profilesDir, safeFileName, targetsDataRoot } from './paths.js';
import { normalizeStrategy } from './combo-strategy.js';
import { canonical, modelsEqual, summarize, validateModels } from './config.js';

/** 源名称合法性校验 */
export function validateProfileName(name: string): string {
  const n = name.trim();
  if (!n) throw new ProfileError('源名称不能为空。');
  if (n.length > 64) throw new ProfileError('源名称过长（最多 64 个字符）。');
  if (/[<>:"/\\|?*\u0000-\u001F]/.test(n)) {
    throw new ProfileError(
      `源名称包含非法字符："${n}"。`,
      '名称中不能出现 < > : " / \\ | ? * 等字符。',
    );
  }
  return n;
}

/**
 * 本 target 的源文件路径（**写入专用**）。
 *
 * 它绝不跨 target 兜底：写入、删除、重命名只允许落在当前 target 的目录里。
 * 历史 bug：写路径复用了「跨 target 读兜底」，导致 target=codex 时
 * saveProfile('foo') 把内容写进 targets/workbuddy/profiles/foo.json
 * （正方向串写），deleteProfile 更会把 WorkBuddy 的源文件搬进 codex 的 backups。
 */
export function profileWritePath(root: string, name: string): string {
  return path.join(profilesDir(root), `${safeFileName(name)}.json`);
}

/**
 * 源文件路径（**读取专用**，带跨 target 兜底）。
 *
 * 为什么读要兜底：网关路由表引用的是全局唯一的源名，而源快照按 target 分目录
 * 存放。网关等共享组件不应因「当前 target 不同」就找不到源。
 * 写入路径必须用 profileWritePath，两者不可混用。
 */
export function profileReadPath(root: string, name: string): string {
  const primary = profileWritePath(root, name);
  if (exists(primary)) return primary;
  try {
    const alt = findProfileInOtherTargets(name);
    if (alt) return alt;
  } catch {
    /* 忽略：回退到主路径，由调用方报「源不存在」 */
  }
  return primary;
}

/** 在所有 target 的 profiles 目录里找同名源 */
function findProfileInOtherTargets(name: string): string | null {
  const file = `${safeFileName(name)}.json`;
  let targetsRoot: string;
  try {
    // profilesDir 形如 <home>/targets/<targetId>/profiles → 上溯两层得到 targets/
    targetsRoot = path.dirname(path.dirname(profilesDir('')));
  } catch {
    return null;
  }
  if (!exists(targetsRoot)) return null;
  try {
    for (const entry of fs.readdirSync(targetsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(targetsRoot, entry.name, 'profiles', file);
      if (exists(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

/** findProfileInOtherTargets 的容错版（不抛错，仅用于报错文案定位） */
function safeFindInOtherTargets(name: string): string | null {
  try {
    return findProfileInOtherTargets(name);
  } catch {
    return null;
  }
}

/** 列出所有源名称（按字母序） */
export function listProfileNames(root: string): string[] {
  const dir = profilesDir(root);
  return listFiles(dir, '.json')
    .map((p) => {
      try {
        const data = readJson<Profile>(p);
        return typeof data?.name === 'string' && data.name ? data.name : path.basename(p, '.json');
      } catch {
        return path.basename(p, '.json');
      }
    })
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

/**
 * 读取指定 target 下的源（**精确解析，不跨 target 兜底**）。
 *
 * 网关路由表带上 target 后用这个：两个 target 都有同名源时，能明确取到
 * 正确的那一份，而不是靠 readdir 顺序猜。
 */
export function loadProfileInTarget(root: string, targetId: string, name: string): Profile {
  const dir = path.join(targetsDataRoot(), targetId, 'profiles');
  const file = path.join(dir, `${safeFileName(name)}.json`);
  if (!exists(file)) {
    throw new ProfileError(
      `源不存在：${name}（目标 ${targetId}）`,
      '用 wb-switch list 查看当前目标下的全部源。',
    );
  }
  return readProfileFile(file, name);
}

/** 在所有 target 里找同名源，返回全部命中（用于 lint 报「歧义」） */
export function findProfileEverywhere(name: string): { targetId: string; file: string }[] {
  const file = `${safeFileName(name)}.json`;
  const out: { targetId: string; file: string }[] = [];
  const targetsRoot = targetsDataRoot();
  if (!exists(targetsRoot)) return out;
  try {
    for (const entry of fs.readdirSync(targetsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(targetsRoot, entry.name, 'profiles', file);
      if (exists(candidate)) out.push({ targetId: entry.name, file: candidate });
    }
  } catch {
    /* 读不到目录时视为无命中 */
  }
  return out;
}

/** 从文件读并校验成 Profile（loadProfile / loadProfileInTarget 共用） */
function readProfileFile(file: string, name: string): Profile {
  const data = readJson<Partial<Profile>>(file);
  const models = validateModels(data.models, `源「${name}」`);
  const type =
    data.type === 'combo' || data.type === 'gateway' || data.type === 'normal' ? data.type : undefined;
  // 策略必须过同一套归一化：手改的 routes.json / 旧版本文件里的脏字段
  // 不能让网关拿到半截配置（写盘成功但读回为空也是这个白名单的经典坑）
  const strategy = normalizeStrategy((data as { strategy?: unknown }).strategy);
  return {
    name: typeof data.name === 'string' && data.name ? data.name : name,
    description: typeof data.description === 'string' ? data.description : undefined,
    type,
    origin: data.origin,
    models,
    ...(Array.isArray(data.combo) ? { combo: data.combo } : {}),
    ...(strategy ? { strategy } : {}),
  };
}

/** 读取单个源（跨 target 兜底：网关等共享组件按源名解析） */
export function loadProfile(root: string, name: string): Profile {
  const file = profileReadPath(root, name);
  if (!exists(file)) {
    throw new ProfileError(
      `源不存在：${name}`,
      '用 wb-switch list 查看全部源，或 wb-switch add 新建。',
    );
  }
  return readProfileFile(file, name);
}

/**
 * 写入源（新增或覆盖）。
 *
 * 只写当前 target：若这个名字的源原先只存在于别的 target（读兜底命中），
 * 本次保存会在当前 target 下生成一份独立副本，而不是改写别的 target 的文件。
 */
export function saveProfile(root: string, profile: Profile): void {
  const dir = profilesDir(root);
  ensureDir(dir);
  const file = profileWritePath(root, profile.name);
  writeFileAtomic(file, stringifyJson(profile, { indent: 2, trailingNewline: true, eol: '\n' }));
}

/**
 * 写入**指定 target** 下的源（不在当前目标上的写盘入口）。
 *
 * 与 saveProfile 的区别：那个只写当前 target（跨目标读兜底时会另存副本），
 * 适合「用户正在这个目标上操作」；批量绑定模型是跨目标的一次性写入，
 * 必须精确落到各自的 target 目录，否则会把 A 目标的模型写到 B 目标去。
 */
export function saveProfileInTarget(root: string, targetId: string, profile: Profile): void {
  const dir = path.join(targetsDataRoot(), targetId, 'profiles');
  ensureDir(dir);
  const file = path.join(dir, `${safeFileName(profile.name)}.json`);
  writeFileAtomic(file, stringifyJson(profile, { indent: 2, trailingNewline: true, eol: '\n' }));
}

/** 源是否已存在（大小写不敏感） */
export function profileExists(root: string, name: string): boolean {
  return listProfileNames(root).some((n) => n.toLowerCase() === name.trim().toLowerCase());
}

/**
 * 按名称解析源，支持：
 *  - 精确匹配（大小写不敏感）
 *  - 唯一前缀匹配（如 use ds → deepseek）
 * 返回真实名称；无法唯一确定时抛错。
 */
export function resolveProfileName(root: string, query: string): string {
  const names = listProfileNames(root);
  if (names.length === 0) {
    throw new ProfileError(
      '还没有任何源。',
      '先执行 wb-switch init 把当前 models.json 保存为第一个源。',
    );
  }
  const q = query.trim();
  const exact = names.find((n) => n.toLowerCase() === q.toLowerCase());
  if (exact) return exact;

  const prefixed = names.filter((n) => n.toLowerCase().startsWith(q.toLowerCase()));
  if (prefixed.length === 1) return prefixed[0]!;
  if (prefixed.length > 1) {
    throw new ProfileError(
      `源名称「${q}」不唯一，候选：${prefixed.join(', ')}`,
      '请给出更完整的名称。',
    );
  }

  const contains = names.filter((n) => n.toLowerCase().includes(q.toLowerCase()));
  if (contains.length === 1) return contains[0]!;

  throw new ProfileError(
    `找不到源：${q}`,
    `可用源：${names.join(', ')}`,
  );
}

/**
 * 删除源。默认保留一份副本到 backups/deleted-*，避免误删后无法恢复。
 * purge=true 时同时清理该副本。
 *
 * 只删除当前 target 的源：如果该名字的源实际存在于**另一个 target**，
 * 这里直接报错（并指出它属于谁），绝不把别的 target 的文件搬走。
 * 历史 bug：删除走读兜底路径，导致 target=codex 下删源会把
 * workbuddy/profiles/bar.json 移动到 codex/backups/deleted-bar-*.json。
 */
export function deleteProfile(root: string, name: string, purge = false): string | null {
  const file = profileWritePath(root, name);
  if (!exists(file)) {
    // 只存在于别的 target → 明确拒绝，避免跨 target 搬文件
    const elsewhere = safeFindInOtherTargets(name);
    if (elsewhere) {
      // 路径形如 …/targets/<targetId>/profiles/x.json → 取 <targetId> 作为归属提示
      const owner = path.basename(path.dirname(path.dirname(elsewhere)));
      throw new ProfileError(
        `源「${name}」不属于当前目标工具（它属于 ${owner}）。`,
        '请先切换到该目标工具再删除，避免影响其他工具的配置。',
      );
    }
    throw new ProfileError(`源不存在：${name}`);
  }
  let kept: string | null = null;
  if (!purge) {
    const bdir = backupsDir(root);
    ensureDir(bdir);
    kept = path.join(bdir, `deleted-${safeFileName(name)}-${timestamp()}.json`);
    moveFile(file, kept);
  } else {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      throw new ProfileError(`删除失败：${name}（${(err as Error).message}）`);
    }
  }
  return kept;
}

/** 重命名源（同时更新 state 指针由调用方负责）。只操作当前 target。 */
export function renameProfile(root: string, oldName: string, newName: string): void {
  const src = profileWritePath(root, oldName);
  if (!exists(src)) {
    const elsewhere = safeFindInOtherTargets(oldName);
    if (elsewhere) {
      throw new ProfileError(
        `源「${oldName}」不属于当前目标工具，无法在此重命名。`,
        '请先切换到该源所属的目标工具。',
      );
    }
    throw new ProfileError(`源不存在：${oldName}`);
  }
  if (profileExists(root, newName)) throw new ProfileError(`源已存在：${newName}`);
  const profile = loadProfile(root, oldName);
  profile.name = validateProfileName(newName);
  saveProfile(root, profile);
  try {
    fs.unlinkSync(src);
  } catch {
    /* 旧文件删除失败不致命 */
  }
}

/** 生成展示用的源列表 */
export function listProfiles(
  root: string,
  currentModels: import('./types.js').ModelEntry[] | null,
  activeName: string | null,
  /**
   * 自定义「当前配置是否与该源一致」判定。
   * 用于非 WorkBuddy 目标（如 Codex 只记录当前选中的单个模型，
   * 全量 modelsEqual 必然为假，需要按「选中模型属于该源」判定）。
   * 省略时按全量逐一比对（WorkBuddy 语义）。
   */
  inSyncOf?: (profileModels: import('./types.js').ModelEntry[]) => boolean,
): ProfileSummary[] {
  return listProfileNames(root).map((name) => {
    let profile: Profile | null = null;
    try {
      profile = loadProfile(root, name);
    } catch {
      profile = null;
    }
    const models = profile?.models ?? [];
    const { hosts, vendors } = summarize(models);
    return {
      name,
      description: profile?.description,
      modelCount: models.length,
      vendors,
      hosts,
      active: activeName !== null && activeName.toLowerCase() === name.toLowerCase(),
      createdAt: profile?.origin?.createdAt,
      inSync:
        profile !== null &&
        (inSyncOf
          ? inSyncOf(models)
          : currentModels !== null && modelsEqual(models, currentModels)),
    };
  });
}

/** 判断源内容是否与给定模型列表一致 */
export function isSameAs(profile: Profile, models: import('./types.js').ModelEntry[]): boolean {
  return canonical(profile.models) === canonical(models);
}

/** 在所有源中查找与给定模型列表内容一致的源（用于还原后回填当前源指针） */
export function findMatchingProfile(
  root: string,
  models: import('./types.js').ModelEntry[],
): string | null {
  const target = canonical(models);
  for (const name of listProfileNames(root)) {
    try {
      const p = loadProfile(root, name);
      if (canonical(p.models) === target) return name;
    } catch {
      /* 跳过损坏的源 */
    }
  }
  return null;
}
