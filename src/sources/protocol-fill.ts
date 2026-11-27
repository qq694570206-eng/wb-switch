/**
 * 协议补全：给模型补一条 `wireProtocol` 声明。
 *
 * ## 协议声明的唯一用途
 *
 * 它**不是写入前的资格校验**。声明的作用只有一个：告诉网关
 * 「把什么协议转换成什么协议」（egress 的 L1 显式配置会直接认它）。
 *
 * 不需要转换的请求本来就是直连透传，跟有没有声明无关：
 *   源协议 = 目标协议（或压根判断不出差异）→ 直接调上游
 *   源协议 ≠ 目标协议 → 才需要网关转换，此时才需要知道 from/to
 *
 * 写入层的判定顺序是「模型声明 → 源声明 → URL 端点证据 → 直连透传」，
 * 也就是说没有声明的模型**照样能写、照样能用**，只是把「该不该转换」
 * 交给 URL 证据或直接透传。
 *
 * ## 那这个工具用来干什么
 *
 * 补声明能带来两个实际收益：
 *   1. 让「需要转换」的判断有据可依（尤其是 URL 只有 base 的源，
 *      客户端到底拼哪个端点看不出来）
 *   2. 让网关不必靠 host 指纹去猜上游协议
 *
 * 本模块按证据强度分两层：
 *   · URL 带明确端点路径（`/chat/completions`、`/responses`…）→ 自动推断
 *   · URL 只有 base（Codex 的 base_url 天然如此）→ 由用户用 `--set` 显式声明
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Profile } from '../types.js';
import type { WireProtocol } from './types.js';
import { targetsDataRoot, wbSwitchHome } from '../paths.js';
import { backupFile, readJson, stringifyJson, writeFileAtomic } from '../fsutil.js';
import { TARGET_IDS } from '../targets/index.js';
import { protocolsOfModel } from '../targets/routing.js';
import { inferProtocolFromUrl } from './protocol-infer.js';
import type { ProtocolGuess } from './protocol-infer.js';

// 保持对外签名不变：调用方（CLI / GUI / 测试）一直从本模块取推断函数。
export { inferProtocolFromUrl };
export type { ProtocolGuess };

/** 一处可补的协议声明 */
export interface FillCandidate {
  /** 所在目标（workbuddy / codex / claude） */
  targetId: string;
  profileName: string;
  /** profile 文件绝对路径 */
  file: string;
  modelId: string;
  url: string;
  /** 推断出的协议 */
  protocol: WireProtocol;
  /** 推断依据（给人看，写进报告和日志） */
  basis: string;
}

/** 一处跳过（附原因，避免用户以为工具漏了） */
export interface FillSkip {
  targetId: string;
  profileName: string;
  modelId: string;
  url: string;
  reason: string;
}

export interface FillPlan {
  candidates: FillCandidate[];
  skipped: FillSkip[];
}

/** 落盘结果 */
export interface FillResult {
  /** 改写的源文件数 */
  files: number;
  /** 补全的模型数 */
  models: number;
  /** 写前备份的文件路径 */
  backups: string[];
}

/** 推断结果（定义在 protocol-infer，这里只做转出） */

/** 一个 target 的 profiles 目录 */
function profilesDirOf(targetId: string): string {
  return path.join(targetsDataRoot(), targetId, 'profiles');
}

/** 列出目录下的 .json 文件（容错，目录不存在返回空） */
function listProfileFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.json'))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** 扫描出的「一个源文件」 */
export interface ScannedProfile {
  targetId: string;
  profileName: string;
  file: string;
  profile: Profile;
}

/** 扫描所有目标的所有源文件 */
export function scanProfiles(): ScannedProfile[] {
  const out: ScannedProfile[] = [];
  for (const targetId of TARGET_IDS) {
    for (const file of listProfileFiles(profilesDirOf(targetId))) {
      let profile: Profile;
      try {
        profile = readJson<Profile>(file);
      } catch {
        continue; // 坏文件不参与，交给 doctor 报
      }
      if (!profile || !Array.isArray(profile.models)) continue;
      const profileName = typeof profile.name === 'string' && profile.name
        ? profile.name
        : path.basename(file, '.json');
      out.push({ targetId, profileName, file, profile });
    }
  }
  return out;
}

/**
 * 批量给指定源下的**所有未声明协议**的模型写同一条协议声明。
 *
 * 用于 URL 里没有端点证据的场景：Codex 的 base_url 天然只有域名
 * （`https://token.sensenova.cn`），按端点推断永远推不出来，而这类源
 * 又常常就是 OpenAI 兼容的 chat 实现。此时唯一的办法是**用户明确告诉
 * 工具**它是什么协议——本函数只执行用户的声明，不做任何推断，
 * 因此不覆盖已有声明，也不改动协议已知的模型。
 *
 * @param selectors 源名（或文件名去扩展名），大小写不敏感
 */
export function fillProfilesWithProtocol(
  selectors: string[],
  protocol: WireProtocol,
): FillResult & { matched: string[]; unmatched: string[] } {
  const want = new Set(selectors.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const matched = new Set<string>();
  const scanned = scanProfiles();

  let files = 0;
  let models = 0;
  const backups: string[] = [];

  for (const item of scanned) {
    const keys = [item.profileName.toLowerCase(), path.basename(item.file, '.json').toLowerCase()];
    const hit = keys.find((k) => want.has(k));
    if (!hit) continue;
    matched.add(hit);

    let changed = 0;
    for (const m of item.profile.models) {
      // 只补未知的：已有声明（含能从源解析出协议）一律尊重原值
      if (protocolsOfModel(m).length > 0) continue;
      m.wireProtocol = protocol;
      changed++;
    }
    if (!changed) continue;

    const backup = backupFile(
      item.file,
      path.join(wbSwitchHome(), 'backups', 'protocol-fill'),
      `${item.targetId}-${item.profileName}`,
    );
    if (backup) backups.push(backup);

    writeFileAtomic(item.file, stringifyJson(item.profile, { indent: 2, trailingNewline: true, eol: '\n' }));
    files++;
    models += changed;
  }

  const unmatched = [...want].filter((s) => !matched.has(s));
  return { files, models, backups, matched: [...matched], unmatched };
}

/**
 * 扫描所有目标的所有源，产出补全计划（**只读，不落盘**）。
 *
 * 只关注「当前协议未知」的模型：
 *   · 已有 wireProtocol、或能从 sourceId 解析到源协议 → 不动
 *   · 协议未知但 url 有明确端点证据 → 候选
 *   · 协议未知且 url 无证据 → 跳过并说明原因
 */
export function planProtocolFill(): FillPlan {
  const candidates: FillCandidate[] = [];
  const skipped: FillSkip[] = [];

  for (const item of scanProfiles()) {
    const { targetId, profileName, file, profile } = item;

    for (const m of profile.models) {
      const modelId = typeof m?.id === 'string' ? m.id.trim() : '';
      if (!modelId) continue;

      // 已经能确定协议 → 不需要补
      if (protocolsOfModel(m).length > 0) continue;

      const url = typeof m.url === 'string' ? m.url : '';
      const guess = inferProtocolFromUrl(url);
      if (!guess) {
        skipped.push({
          targetId,
          profileName,
          modelId,
          url,
          reason: url
            ? 'URL 里没有端点路径（Codex 的 base_url 本来就是这种形态），推断不出协议；' +
              '确认它支持什么协议后可用 --set 显式声明'
            : '模型没有 url，需要先补全地址',
        });
        continue;
      }

      candidates.push({
        targetId,
        profileName,
        file,
        modelId,
        url,
        protocol: guess.protocol,
        basis: guess.basis,
      });
    }
  }

  return { candidates, skipped };
}

/**
 * 把补全计划写回 profile 文件。
 *
 * 按文件分组一次性重写（同一个 profile 里多个模型只写一次盘），
 * 保留原文件的其它字段与缩进风格。
 *
 * **写前备份**：这是改用户既有数据，而推断依据只是 URL 字面量。
 * 万一某个源其实不是 OpenAI 兼容实现，用户需要能回退——备份落在
 * `~/.wb-switch/backups/protocol-fill/`（独立目录，不会被「备份列表」
 * 当成可还原目标配置误列出来）。
 */
export function applyProtocolFill(plan: FillPlan): FillResult {
  const byFile = new Map<string, FillCandidate[]>();
  for (const c of plan.candidates) {
    const list = byFile.get(c.file);
    if (list) list.push(c);
    else byFile.set(c.file, [c]);
  }

  let files = 0;
  let models = 0;
  const backups: string[] = [];
  for (const [file, list] of byFile) {
    let profile: Profile;
    try {
      profile = readJson<Profile>(file);
    } catch {
      continue;
    }
    if (!profile || !Array.isArray(profile.models)) continue;

    // 以 modelId + url 双条件定位：同一个源里可能有同名模型，
    // 但「名字一样、地址也一样」才是同一条记录。
    const wanted = new Map(list.map((c) => [`${c.modelId}\u0000${c.url}`, c.protocol]));
    let changed = 0;
    for (const m of profile.models) {
      const id = typeof m?.id === 'string' ? m.id.trim() : '';
      const url = typeof m?.url === 'string' ? m.url : '';
      const protocol = wanted.get(`${id}\u0000${url}`);
      if (!protocol) continue;
      // 落盘前再确认一次仍然未知，避免并发修改后被覆盖成旧结论
      if (protocolsOfModel(m).length > 0) continue;
      m.wireProtocol = protocol;
      changed++;
    }
    if (!changed) continue;

    // 备份名带上 target 与源名，出问题能一眼知道 Backup 的是哪一份
    const first = list[0]!;
    const backup = backupFile(file, path.join(wbSwitchHome(), 'backups', 'protocol-fill'), `${first.targetId}-${first.profileName}`);
    if (backup) backups.push(backup);

    writeFileAtomic(file, stringifyJson(profile, { indent: 2, trailingNewline: true, eol: '\n' }));
    files++;
    models += changed;
  }

  return { files, models, backups };
}
