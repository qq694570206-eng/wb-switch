#!/usr/bin/env node
/**
 * wb-switch —— 通用模型源切换工具（WorkBuddy / Codex，Windows / macOS / Linux）
 *
 * 用法速览：
 *   wb-switch                      交互式选择并切换
 *   wb-switch list                 列出所有源
 *   wb-switch use <名称>           切换到指定源
 *   wb-switch current              显示当前源
 *   wb-switch add <名称>           新增源
 *   wb-switch remove <名称>        删除源
 *   wb-switch show <名称>          查看源内容
 *   wb-switch diff <名称>          与当前配置对比
 *   wb-switch init                 把当前配置存为第一个源
 *   wb-switch backup / restore     备份与还原
 *   wb-switch doctor               环境自检
 */

import path from 'node:path';
import fs from 'node:fs';
import { ConfigError, ExitCode, ProfileError, UsageError, WbError, describeError } from './errors.js';
import type { ModelEntry, Profile } from './types.js';
import { backupsDir, dataDir, modelsFile, profilesDir, resolveConfigRoot, setActiveTarget, getActiveTargetId, wbSwitchHome } from './paths.js';
import { ensureMigration } from './migration.js';
import {
  createTargets,
  getTarget,
  listTargets,
  readCurrentTarget,
  writeCurrentTarget,
  TARGET_IDS,
  type TargetAdapter,
  type TargetId,
} from './targets/index.js';
import {
  deleteProfile,
  listProfileNames,
  listProfiles,
  profileExists,
  renameProfile,
  resolveProfileName,
  saveProfile,
  validateProfileName,
} from './profiles.js';
import { readState, setActive } from './state.js';
import {
  migrateFromSourcesJson,
  importFromCcSwitch,
  readCcSwitchProviders,
  type CcSwitchProvider,
} from './migrate.js';
import {
  prepareRoot,
  readCurrentModels,
  switchTo,
  snapshotCurrent,
  restoreFromBackup,
} from './switcher.js';
import {
  hostOf,
  loadModels,
  maskKey,
  modelsEqual,
  summarize,
  validateModels,
} from './config.js';
import {
  assertWritable,
  backupFile,
  exists,
  isDir,
  listFiles,
  readJson,
  stringifyJson,
  writeFileAtomic,
} from './fsutil.js';
import { readSettings, writeSettings } from './settings.js';
import { cmdGateway } from './gateway/cli.js';
import { cmdCombo, cmdAppend } from './combo-cli.js';
import { cmdImage } from './image-cli.js';
import { runMcpServer } from './mcp.js';
import { loadProfile } from './profiles.js';
import { useCombo, type ConflictPolicy } from './appender.js';
import { probeProvider, probeModel, updateHealth, readHealth, type ProbeResult } from './gateway/probe.js';
import { mergeComboIntoRoutes, ensureRoutesForModels } from './gateway/routes.js';
import {
  c,
  confirm,
  fail,
  heading,
  info,
  isInteractive,
  ok,
  pick,
  promptText,
  displayWidth,
  renderTable,
  sym,
  waitAnyKey,
  warn,
} from './ui.js';

import { VERSION } from './version.js';

/** 超过这个模型数，切换时给出醒目提醒（不硬拦，只提醒） */
const MODEL_COUNT_WARN = 50;

// ─────────────────────────── 参数解析 ───────────────────────────

interface Args {
  positional: string[];
  flags: Map<string, string | boolean>;
  configDir?: string;
}
const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'yes',
  'dry-run',
  'force',
  'json',
  'verbose',
  'quiet',
  'backup',
  'no-backup',
  'from-current',
  'switch',
  'reveal',
  'purge',
  'list',
  'purge',
  'no-color',
  'ascii',
  'pause',
  'no-pause',
  'about',
]);

const STRING_FLAGS = new Set([
  'config-dir',
  'target',
  'description',
  'desc',
  'from',
  'url',
  'key',
  'model',
  'id',
  'vendor',
  'output',
  'name',
  'out',
  'port',
  'lines',
  'profile',
  'model2',
  'profile2',
  'model3',
  'profile3',
  'model4',
  'profile4',
  'model5',
  'profile5',
  'alias',
  'after',
  'on-conflict',
  'conflict',
]);

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).toLowerCase();
      if (eq >= 0) {
        flags.set(key, token.slice(eq + 1));
        continue;
      }
      if (STRING_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new UsageError(`参数 --${key} 需要一个值。`);
        }
        flags.set(key, next);
        i++;
        continue;
      }
      flags.set(key, true);
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      // 短参数可组合：-yf
      const chars = token.slice(1);
      for (const ch of chars) {
        switch (ch) {
          case 'h':
            flags.set('help', true);
            break;
          case 'V':
            flags.set('version', true);
            break;
          case 'y':
            flags.set('yes', true);
            break;
          case 'n':
            flags.set('dry-run', true);
            break;
          case 'f':
            flags.set('force', true);
            break;
          case 'v':
            flags.set('verbose', true);
            break;
          case 'q':
            flags.set('quiet', true);
            break;
          case 'd':
          case 'o':
          case 't': {
            const val = argv[i + 1];
            if (!val) throw new UsageError(`参数 -${ch} 需要一个值。`);
            const map: Record<string, string> = { d: 'config-dir', o: 'output', t: 'target' };
            flags.set(map[ch]!, val);
            i++;
            break;
          }
          default:
            throw new UsageError(`未知参数：-${ch}`, '运行 wb-switch help 查看全部用法。');
        }
      }
      continue;
    }
    positional.push(token);
  }

  const cfg = flags.get('config-dir');
  return { positional, flags, configDir: typeof cfg === 'string' ? cfg : undefined };
}

const has = (a: Args, k: string) => a.flags.has(k) && a.flags.get(k) !== false;
const str = (a: Args, k: string): string | undefined => {
  const v = a.flags.get(k);
  return typeof v === 'string' ? v : undefined;
};

// ─────────────────────────── 帮助 ───────────────────────────

function printHelp(): void {
  const b = (s: string) => c.bold(s);
  const g = (s: string) => c.gray(s);
  process.stdout.write(`
${b('wb-switch')} ${g(`v${VERSION}`)} — 模型源切换（WorkBuddy / Codex）

${b('用法')}
  wb-switch                        ${g('交互式选择源并立即切换')}
  wb-switch <名称>                 ${g('直接切换到指定源（简写）')}
  wb-switch use <名称>             ${g('切换到指定源')}
  wb-switch list                   ${g('列出全部源，标记当前源')}
  wb-switch current                ${g('显示当前生效的源')}
  wb-switch show <名称>            ${g('查看某个源的模型明细')}
  wb-switch diff <名称>            ${g('对比源与当前 models.json 的差异')}

${b('目标工具（WorkBuddy / Codex）')}
  wb-switch targets                ${g('列出全部目标工具，标记当前项')}
  wb-switch targets use <id>       ${g('切换目标工具（workbuddy | codex）')}
  wb-switch --target <id> <命令>   ${g('临时指定目标工具，不改全局设置')}

${b('源管理')}
  wb-switch init [名称]            ${g('把当前 models.json 保存为第一个源（默认名 default）')}
  wb-switch add <名称>             ${g('新增源（交互式，或配合 --url/--key 非交互）')}
  wb-switch rename <旧> <新>       ${g('重命名源')}
  wb-switch remove <名称>          ${g('删除源（默认移入 backups 以便恢复）')}
  wb-switch export [名称]          ${g('导出源为 JSON（默认输出到 stdout）')}
  wb-switch import <文件> [名称]   ${g('从 JSON 文件导入源')}

${b('迁移与导入')}
  wb-switch migrate                 ${g('把旧 sources.json 批量迁移为 profiles')}
  wb-switch import-ccswitch         ${g('从 CC Switch 导入 provider 为源')}
  wb-switch ccs                     ${g('只读列出 CC Switch 里的 provider')}
  wb-switch ccswitch --app claude   ${g('筛选 app_type 导入（可逗号分隔多个）')}

${b('网关（同名模型路由）')}
  wb-switch gateway                 ${g('查看网关状态')}
  wb-switch gateway start           ${g('后台启动网关（默认端口 7533）')}
  wb-switch gateway stop            ${g('停止网关')}
  wb-switch gateway routes          ${g('查看路由表')}
  wb-switch gateway route add <别名> --profile <源> --model <模型ID> [--profile2 <源> --model2 <模型ID>]
                                    ${g('添加路由：同名模型多后端，按序失败转移')}
  wb-switch gateway route remove <别名>  ${g('删除路由')}
  wb-switch gateway lint            ${g('校验路由表引用')}
  wb-switch gateway bind [源名]     ${g('生成指向网关的 models.json 源并切换')}
  wb-switch gateway logs            ${g('查看请求日志（alias → 后端 · 状态 · 耗时）')}
  wb-switch gateway install         ${g('安装 launchd 开机自启（macOS）')}

${b('备份与自检')}
  wb-switch backup                 ${g('立即备份当前 models.json（切换时默认不自动备份）')}
  wb-switch backups                ${g('查看历史备份')}
  wb-switch restore [备份文件]     ${g('还原 models.json（缺省选最新备份）')}
  wb-switch config                 ${g('查看设置（autoBackup 等）')}
  wb-switch config autoBackup=on   ${g('开启「切换前自动备份」')}
  wb-switch doctor                 ${g('检查配置目录、文件与环境是否正常')}

${b('常用选项')}
  -d, --config-dir <目录>          ${g('指定 WorkBuddy 配置目录（默认 %USERPROFILE%\\.workbuddy）')}
  -t, --target <id>               ${g('指定目标工具：workbuddy | codex（默认取既有设置）')}
  -y, --yes                        ${g('跳过确认')}
  -n, --dry-run                    ${g('只演算不写入')}
  -f, --force                      ${g('内容一致时也强制重写')}
  -v, --verbose                    ${g('输出更多细节')}
      --json                       ${g('以 JSON 输出（便于脚本调用）')}
      --backup                     ${g('本次切换前归档备份一份')}
      --no-backup                  ${g('本次切换不归档备份（默认即如此）')}
      --no-color / --ascii         ${g('禁用颜色 / 使用纯 ASCII 符号')}
  -h, --help                       ${g('显示帮助')}
  -V, --version                    ${g('显示版本')}

${b('新增源的参数形式')}
  wb-switch add <名称> --from-current           ${g('以当前配置为模板新建源')}
  wb-switch add <名称> --from <文件.json>       ${g('从文件导入模型列表')}
  wb-switch add <名称> --url <地址> --key <密钥> [--model <模型ID>] [--vendor <厂商>] [--switch]

${b('示例')}
  ${g('# 首次使用：把当前配置存成源')}
  wb-switch init work

  ${g('# 再存一份备用网关')}
  wb-switch add backup --url https://api.example.com/v1/chat/completions --key sk-xxx --model gpt-4o --switch

  ${g('# 日常切换（不带参数即出现选择器）')}
  wb-switch
`);
}

function printVersion(): void {
  process.stdout.write(`wb-switch ${VERSION}\n`);
}

// ─────────────────────────── 公共辅助 ───────────────────────────

function root(a: Args): string {
  return a.configDir ? path.resolve(a.configDir) : resolveConfigRoot();
}

function requireRoot(a: Args): string {
  const r = root(a);
  prepareRoot(r);
  return r;
}

function jsonOut(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

// ─────────────────────── 目标工具（target）───────────────────────

/**
 * 解析并应用当前 target，随后做一次旧数据迁移检查。
 *
 * 优先级：--target 参数 > current-target.json > workbuddy（默认）
 * 迁移只在首次（新目录还没有数据）执行，幂等。
 */
function initTarget(a: Args): string {
  const explicit = str(a, 'target');
  let id: string;
  if (explicit) {
    if (!TARGET_IDS.includes(explicit as TargetId)) {
      fail(`未知目标工具「${explicit}」。可用：${TARGET_IDS.join('、')}`);
    }
    id = explicit;
    // --target 是「临时指定」，不写全局设置（否则一次临时命令会改掉默认目标，
    // 让后续命令莫名其妙落在别的工具上）。要持久切换用 `targets use`。
  } else {
    id = readCurrentTarget(wbSwitchHome());
  }
  setActiveTarget(id);
  // 迁移旧数据（只对 workbuddy 有意义；其它 target 无旧数据）
  if (id === 'workbuddy') {
    try {
      const rep = ensureMigration(a.configDir ? path.resolve(a.configDir) : resolveConfigRoot());
      if (rep.migrated && !has(a, 'json')) {
        process.stderr.write(
          `  ${c.gray('已迁移旧数据到')} ${rep.to}${c.gray('：')}${rep.items.join('、')}\n`,
        );
      }
    } catch {
      /* 迁移失败不阻塞主流程 */
    }
  }
  return id;
}

/** 取当前目标的适配器（initTarget 之后才有效） */
function getActiveTargetAdapter(_root: string): TargetAdapter {
  return getTarget(getActiveTargetId(), {
    workbuddyRoot: _root,
  });
}

/**
 * 当前目标工具的生效配置文件。
 * WorkBuddy = models.json；其它目标（Codex）= 各自 configPath()（config.toml）。
 */
function activeConfigPath(root: string): string {
  const t = getActiveTargetAdapter(root);
  return t.id === 'workbuddy' ? modelsFile(root) : t.configPath();
}

/** 当前目标下是否为 WorkBuddy（决定走全量 models.json 语义还是「单模型选中」语义） */
function isWorkbuddyTarget(root: string): boolean {
  return getActiveTargetAdapter(root).id === 'workbuddy';
}

/**
 * 读取当前目标工具生效配置里的模型。
 * WorkBuddy 走 models.json；其它目标走适配器（Codex 只回当前选中的那一个）。
 * 文件不存在或解析失败返回 null（不抛）。
 */
function readTargetCurrentModels(root: string): ModelEntry[] | null {
  const t = getActiveTargetAdapter(root);
  if (t.id === 'workbuddy') {
    try {
      return readCurrentModels(root);
    } catch {
      return null;
    }
  }
  try {
    return t.readModels();
  } catch {
    return null;
  }
}

/**
 * 「当前配置是否与源一致」的目标感知判定。
 * WorkBuddy：全量模型逐个比对；其它目标：只看当前选中的模型是否属于该源。
 */
function targetInSync(profileModels: ModelEntry[], currentModels: ModelEntry[] | null, root: string): boolean {
  if (!currentModels || currentModels.length === 0) return false;
  if (isWorkbuddyTarget(root)) return modelsEqual(profileModels, currentModels);
  const selected = currentModels[0]!.id;
  return profileModels.some((m) => m.id === selected);
}

/** wb-switch targets [list] | targets use <id> */
function cmdTargets(_a: Args, rest: string[]): number {
  const sub = rest[0];
  const home = wbSwitchHome();
  const opts = { workbuddyRoot: _a.configDir ? path.resolve(_a.configDir) : undefined };
  const infos = listTargets(opts);
  const current = readCurrentTarget(home);

  if (sub === 'use' || sub === 'set') {
    const id = rest[1];
    if (!id) {
      fail(`用法：wb-switch targets use <${TARGET_IDS.join('|')}>`);
      return ExitCode.USAGE;
    }
    if (!TARGET_IDS.includes(id as TargetId)) {
      fail(`未知目标工具「${id}」。可用：${TARGET_IDS.join('、')}`);
      return ExitCode.USAGE;
    }
    writeCurrentTarget(home, id as TargetId);
    const t = infos.find((x) => x.id === id)!;
    ok(`已切换到目标工具 ${c.bold(c.cyan(t.name))}`);
    process.stdout.write(`  ${c.gray('配置文件')} ${t.configPath}\n`);
    process.stdout.write(`  ${c.gray('数据目录')} ${path.join(home, 'targets', id)}\n`);
    if (!t.installed) {
      process.stdout.write(`  ${c.yellow('注意')} 该工具尚未安装，配置会在首次使用时创建\n`);
    }
    return ExitCode.OK;
  }

  if (has(_a, 'json')) {
    jsonOut({ current, targets: infos });
    return ExitCode.OK;
  }

  process.stdout.write(`\n${c.bold('目标工具')}  ${c.gray(`数据目录 ${home}`)}\n`);
  for (const t of infos) {
    const mark = t.id === current ? c.green('●') : c.gray('○');
    const inst = t.installed ? c.gray('已安装') : c.yellow('未安装');
    process.stdout.write(`  ${mark} ${c.bold(t.name.padEnd(12))} ${c.gray(t.id.padEnd(10))} ${inst}\n`);
    process.stdout.write(`      ${c.gray('配置')} ${t.configPath}\n`);
    if (t.hint) process.stdout.write(`      ${c.gray(t.hint)}\n`);
  }
  process.stdout.write(`\n${c.gray('切换：')}wb-switch targets use <id>\n`);
  process.stdout.write(`${c.gray('临时指定：')}wb-switch --target <id> <命令>\n\n`);
  return ExitCode.OK;
}

/** 相对时间描述 */
function ago(iso?: string | null): string {
  if (!iso) return '-';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '-';
  const diff = Date.now() - t;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(t).toLocaleDateString('zh-CN');
}

// ─────────────────────────── 命令：list ───────────────────────────

function cmdList(a: Args): number {
  const r = requireRoot(a);
  const state = readState(r);
  // 目标感知：Codex 下「当前配置」是 config.toml 里选中的那个模型
  const current = readTargetCurrentModels(r);

  const names = listProfileNames(r);
  if (names.length === 0) {
    if (has(a, 'json')) {
      jsonOut([]);
      return ExitCode.OK;
    }
    info('还没有任何源。');
    process.stdout.write(
      `  ${c.gray('执行')} wb-switch init ${c.gray(`把当前 ${isWorkbuddyTarget(r) ? 'models.json' : getActiveTargetAdapter(r).name + ' 配置'} 保存为第一个源，或`)} wb-switch add <名称>\n`,
    );
    return ExitCode.OK;
  }

  // Codex 等目标只记录当前选中的单个模型 → 一致性按「选中模型属于该源」判定
  const profiles = listProfiles(r, current, state.active, (models) => targetInSync(models, current, r));

  if (has(a, 'json')) {
    jsonOut(
      profiles.map((p) => ({
        name: p.name,
        description: p.description,
        models: p.modelCount,
        vendors: p.vendors,
        hosts: p.hosts,
        active: p.active,
        inSync: p.inSync,
        createdAt: p.createdAt,
      })),
    );
    return ExitCode.OK;
  }

  const verbose = has(a, 'verbose');
  const columns = [
    {
      header: '',
      cell: (p: (typeof profiles)[number]) =>
        p.active ? c.green(sym.active) : c.gray(sym.inactive),
      maxWidth: 2,
    },
    {
      header: '名称',
      cell: (p: (typeof profiles)[number]) => (p.active ? c.bold(c.cyan(p.name)) : p.name),
      maxWidth: 28,
    },
    { header: '模型', align: 'right' as const, cell: (p: (typeof profiles)[number]) => String(p.modelCount), maxWidth: 4 },
    { header: '厂商', cell: (p: (typeof profiles)[number]) => p.vendors.join(',') || '-', maxWidth: 18 },
    { header: '主机', cell: (p: (typeof profiles)[number]) => p.hosts.join(', ') || '-', maxWidth: 42 },
    {
      header: '状态',
      cell: (p: (typeof profiles)[number]) =>
        p.active ? c.green('当前') : p.inSync ? c.yellow('与当前一致') : c.gray('—'),
      maxWidth: 12,
    },
  ];

  if (verbose) {
    columns.splice(3, 0, {
      header: '描述',
      cell: (p: (typeof profiles)[number]) => p.description || '-',
      maxWidth: 24,
    });
  }

  heading(`共 ${profiles.length} 个源${state.active ? c.gray(` · 当前：${state.active}`) : ''}`);
  process.stdout.write(renderTable(profiles, columns) + '\n');

  if (!state.active) {
    process.stdout.write(
      `\n${c.gray('提示：尚未通过 wb-switch 切换过；直接运行')} wb-switch ${c.gray('可交互选择。')}\n`,
    );
  } else {
    const activeExists = names.some((n) => n.toLowerCase() === state.active!.toLowerCase());
    if (!activeExists) {
      warn(`记录的当前源「${state.active}」已不存在，可能是被手动删除了。`);
    } else if (current === null) {
      warn('models.json 不存在，当前配置可能已被清空。');
    }
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：current ───────────────────────────

function cmdCurrent(a: Args): number {
  const r = requireRoot(a);
  const state = readState(r);
  // 目标感知：Codex 目标下诊断/展示的是 config.toml，不是 WorkBuddy 的 models.json
  const adapter = getActiveTargetAdapter(r);
  const isWb = adapter.id === 'workbuddy';
  const file = isWb ? modelsFile(r) : adapter.configPath();
  const fileLabel = isWb ? 'models.json' : path.basename(file);
  const hasModels = exists(file);

  let models: ModelEntry[] | null = null;
  let parseError: string | null = null;
  if (hasModels) {
    try {
      models = isWb ? loadModels(file) : adapter.readModels();
    } catch (err) {
      parseError = describeError(err);
    }
  }

  // 校验 state 指向的源是否真的与磁盘一致
  // WorkBuddy 比全量；其它目标只看「当前选中的模型是否属于该源」
  let drift = false;
  if (state.active && models && models.length) {
    try {
      const p = loadProfile(r, state.active);
      drift = !targetInSync(p.models, models, r);
    } catch {
      drift = true;
    }
  }

  if (has(a, 'json')) {
    jsonOut({
      target: adapter.id,
      active: state.active,
      updatedAt: state.updatedAt,
      configFile: file,
      // 兼容旧字段名（历史脚本可能读取 modelsFile）
      modelsFile: file,
      modelCount: models?.length ?? 0,
      models: (models ?? []).map((m) => ({
        id: m.id,
        vendor: m.vendor,
        host: hostOf(m.url),
        apiKey: maskKey(m.apiKey),
      })),
      drift,
      parseError,
    });
    return parseError ? ExitCode.CONFIG : ExitCode.OK;
  }

  if (!hasModels) {
    warn(`当前没有 ${fileLabel}：${file}`);
    process.stdout.write(
      `  ${c.gray(`${adapter.name} 会使用内置/登录态模型。执行`)} wb-switch ${c.gray('可恢复某个源。')}\n`,
    );
    return ExitCode.OK;
  }
  if (parseError) {
    fail(`${fileLabel} 解析失败：${parseError}`);
    return ExitCode.CONFIG;
  }

  heading(`当前配置${isWb ? '' : c.gray(`（${adapter.name}）`)}`);
  process.stdout.write(`  源      ${state.active ? c.bold(c.cyan(state.active)) : c.gray('(未通过 wb-switch 切换)')}\n`);
  process.stdout.write(`  文件    ${file}\n`);
  process.stdout.write(`  模型数  ${models?.length ?? 0}${isWb ? '' : c.gray('（当前选中 1 个）')}\n`);
  if (state.updatedAt) process.stdout.write(`  切换于  ${ago(state.updatedAt)} ${c.gray(`(${state.updatedAt})`)}\n`);

  if (models && models.length) {
    process.stdout.write(
      '\n' +
        renderTable(models, [
          { header: 'ID', cell: (m: ModelEntry) => m.id, maxWidth: 24 },
          { header: '名称', cell: (m: ModelEntry) => String(m.name ?? '-'), maxWidth: 24 },
          { header: '厂商', cell: (m: ModelEntry) => String(m.vendor ?? '-'), maxWidth: 14 },
          { header: '主机', cell: (m: ModelEntry) => hostOf(m.url), maxWidth: 40 },
          { header: '密钥', cell: (m: ModelEntry) => c.gray(maskKey(m.apiKey)), maxWidth: 20 },
        ]) +
        '\n',
    );
  }

  if (drift) {
    warn(
      isWb
        ? '当前 models.json 与记录的源内容不一致（可能被 WorkBuddy 界面修改过）。'
        : `当前 ${fileLabel} 选中的模型不属于源「${state.active}」（可能被 ${adapter.name} 或其它工具改过）。`,
    );
    process.stdout.write(
      `  ${c.gray('用')} wb-switch diff ${state.active} ${c.gray('查看差异，或')} wb-switch add <新名> --from-current ${c.gray('另存为新源。')}\n`,
    );
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：show ───────────────────────────

function cmdShow(a: Args): number {
  const r = requireRoot(a);
  const name = a.positional[1];
  if (!name) throw new UsageError('用法：wb-switch show <名称>');
  const realName = resolveProfileName(r, name);
  const p = loadProfile(r, realName);
  const reveal = has(a, 'reveal');

  if (has(a, 'json')) {
    jsonOut({
      ...p,
      models: p.models.map((m) => ({ ...m, apiKey: reveal ? m.apiKey : maskKey(m.apiKey) })),
    });
    return ExitCode.OK;
  }

  heading(`源：${realName}`);
  if (p.description) process.stdout.write(`  描述    ${p.description}\n`);
  if (p.origin) {
    process.stdout.write(
      `  来源    ${p.origin.type === 'current' ? '当前配置快照' : p.origin.type === 'file' ? `导入 ${p.origin.path ?? ''}` : '手工创建'}\n`,
    );
    process.stdout.write(`  创建    ${ago(p.origin.createdAt)}\n`);
  }
  const { hosts, vendors } = summarize(p.models);
  process.stdout.write(`  模型数  ${p.models.length}\n`);
  process.stdout.write(`  厂商    ${vendors.join(', ') || '-'}\n`);
  process.stdout.write(`  主机    ${hosts.join(', ') || '-'}\n`);

  if (p.models.length) {
    process.stdout.write('\n');
    process.stdout.write(
      renderTable(p.models, [
        { header: 'ID', cell: (m: ModelEntry) => m.id, maxWidth: 24 },
        { header: '名称', cell: (m: ModelEntry) => String(m.name ?? '-'), maxWidth: 22 },
        { header: '厂商', cell: (m: ModelEntry) => String(m.vendor ?? '-'), maxWidth: 12 },
        { header: '地址', cell: (m: ModelEntry) => String(m.url ?? '-'), maxWidth: 44 },
        {
          header: '密钥',
          cell: (m: ModelEntry) => (reveal ? String(m.apiKey ?? '-') : c.gray(maskKey(m.apiKey))),
          maxWidth: 24,
        },
      ]) + '\n',
    );
    const flagsCol = p.models.map((m) => {
      const on: string[] = [];
      if (m.supportsToolCall) on.push('工具调用');
      if (m.supportsImages) on.push('图像');
      if (m.supportsReasoning) on.push('推理');
      return `${m.id}: ${on.join('/') || '—'}`;
    });
    if (has(a, 'verbose')) {
      process.stdout.write('\n' + flagsCol.map((s) => `  ${c.gray(s)}`).join('\n') + '\n');
    }
  } else {
    warn('该源没有任何模型条目。');
  }
  if (!reveal) {
    process.stdout.write(`\n${c.gray('密钥已脱敏；加 --reveal 可显示完整密钥。')}\n`);
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：use ───────────────────────────

function cmdUse(a: Args, nameArg?: string): number {
  const r = requireRoot(a);
  const name = nameArg ?? a.positional[1];
  if (!name) throw new UsageError('用法：wb-switch use <名称>');
  const dryRun = has(a, 'dry-run');

  // ── 非 WorkBuddy 目标（如 Codex）：交给适配器按它自己的格式写入 ──
  // switchTo 只懂 models.json；Codex 等目标必须走 TargetAdapter.writeModels，
  // 否则会把 JSON 写进 TOML 工具的目录（models.json 凭空多出来且不生效）。
  const target = getActiveTargetAdapter(r);
  if (target.id !== 'workbuddy') {
    const profile = loadProfile(r, name);
    if (!profile.models.length) {
      throw new ProfileError(`源「${profile.name}」是空的，切换后目标工具将没有可用模型。`);
    }
    if (dryRun) {
      heading('演练结果（未写入）');
      process.stdout.write(`  将切换至  ${c.bold(c.cyan(profile.name))}\n`);
      process.stdout.write(`  写入文件  ${target.configPath()}\n`);
      process.stdout.write(`  模型数    ${profile.models.length}\n`);
      return ExitCode.OK;
    }
    // 组合：切换时同步把组合级路由合入共享路由表（alias=组合名），
    // 否则目标工具指向组合，网关却不认识 → 404
    if (profile.type === 'combo' && Array.isArray(profile.combo)) {
      mergeComboIntoRoutes(r, profile);
    } else {
      // 普通源：为「路由表里还没有」的模型补自路由（backend=该模型所在源）。
      // 非 WorkBuddy 目标的模型全指向网关，没有路由网关就 404「未知模型」。
      const map = new Map<string, { profile: string; model: string }[]>();
      for (const m of profile.models) {
        if (!map.has(m.id)) map.set(m.id, [{ profile: profile.name, model: m.id }]);
      }
      ensureRoutesForModels(r, map);
    }
    const res = target.writeModels(profile.models);
    setActive(r, profile.name, readState(r).lastBackup ?? null);
    const vendor = profile.models[0]?.vendor || 'Custom';
    process.stdout.write(`✓ 已切换到「${profile.name}」(${res.modelCount} 个模型 · ${vendor})\n`);
    process.stdout.write(`  写入 ${target.configPath()}\n`);
    for (const note of res.notes) process.stdout.write(`  ${c.gray(note)}\n`);
    const activeIds = profile.models.map((m) => m.id).slice(0, 4).join(', ');
    process.stdout.write(`  模型   ${activeIds}${profile.models.length > 4 ? ' …' : ''}\n`);
    if (has(a, 'json')) {
      jsonOut({ active: profile.name, profile: profile.name, target: target.configPath(), models: res.modelCount });
    }
    return ExitCode.OK;
  }

  // 组合分流：组合的「选中」是追加模式——不覆盖当前已选源，
  // 组合作为一个独立模型（id=组合名，指向网关）追加到 models.json 尾部
  // （普通源逻辑保持整体替换不变）
  try {
    const profile = loadProfile(r, name);
    if (profile.type === 'combo') {
      return cmdUseCombo(a, profile.name, r);
    }
  } catch (err) {
    // 源不存在时沿用原有报错路径（resolveProfileName 会给出候选列表）
    if (!(err instanceof ProfileError)) throw err;
    throw new ProfileError(
      `找不到源：${name}`,
      `可用源：${listProfileNames(r).join(', ')}`,
    );
  }

  // --backup 单次归档，--no-backup 单次不归档，都不传就按 settings.autoBackup
  const backupOpt = has(a, 'backup') ? true : has(a, 'no-backup') ? false : undefined;

  const result = switchTo(name, {
    configDir: r,
    dryRun,
    backup: backupOpt,
    force: has(a, 'force'),
  });

  if (has(a, 'json')) {
    jsonOut({
      active: result.platform.active,
      profile: result.profile.name,
      target: result.target,
      backup: result.backup,
      identical: result.identical,
      models: result.profile.models.length,
      dryRun,
    });
    return ExitCode.OK;
  }

  const { hosts, vendors } = summarize(result.profile.models);

  if (dryRun) {
    heading('演练结果（未写入）');
    process.stdout.write(`  将切换至  ${c.bold(c.cyan(result.profile.name))}\n`);
    process.stdout.write(`  写入文件  ${result.target}\n`);
    process.stdout.write(`  模型数    ${result.profile.models.length} ${c.gray(`(${vendors.join(', ') || '-'})`)}\n`);
    process.stdout.write(`  主机      ${hosts.join(', ') || '-'}\n`);
    if (result.profile.models.length > MODEL_COUNT_WARN) {
      process.stdout.write(
        `  ${c.yellow(`注意：模型数超过 ${MODEL_COUNT_WARN}，实际切换会把 WorkBuddy 的模型列表整体替换成这 ${result.profile.models.length} 个。`)}\n`,
      );
    }
    if (result.identical) process.stdout.write(`  ${c.yellow('注意：与当前配置内容一致，实际切换将只更新记录。')}\n`);
    return ExitCode.OK;
  }

  if (result.profile.models.length > MODEL_COUNT_WARN) {
    warn(
      `这个源有 ${result.profile.models.length} 个模型，models.json 的模型列表会被整体替换。` +
        `只想留少数几个的话，建议先用 ${c.bold('export')} 导出、精简后再 ${c.bold('import')} 成一个新源。`,
    );
  }

  if (result.identical) {
    ok(`当前已是「${c.bold(c.cyan(result.profile.name))}」，配置内容一致（${result.profile.models.length} 个模型）。`);
  } else {
    ok(`已切换到「${c.bold(c.cyan(result.profile.name))}」 ${c.gray(`(${result.profile.models.length} 个模型 · ${vendors.join(', ') || '-'})`)}`);
    process.stdout.write(`  ${c.gray('写入')} ${result.target}\n`);
    if (result.backup) {
      process.stdout.write(`  ${c.gray('备份')} ${result.backup}\n`);
    } else {
      process.stdout.write(`  ${c.gray('备份')} ${c.gray('未备份（需要留档用 wb-switch backup）')}\n`);
    }
    process.stdout.write(`  ${c.gray('主机')} ${hosts.join(', ') || '-'}\n`);
  }

  process.stdout.write(
    `\n${c.yellow('提示')} WorkBuddy 会缓存当前模型配置，切换后请在应用内重新打开对话，或重启 WorkBuddy 使其生效。\n`,
  );
  return ExitCode.OK;
}

/** use <组合名>：追加模式（不覆盖当前源，组合=一个独立模型追加到尾部） */
function cmdUseCombo(a: Args, name: string, root: string): number {
  const policyRaw = (() => {
    const v = a.flags.get('on-conflict') ?? a.flags.get('conflict');
    return typeof v === 'string' ? v : undefined;
  })();
  if (policyRaw && !['error', 'skip', 'suffix'].includes(policyRaw)) {
    fail(`--on-conflict 取值应为 error|skip|suffix，收到：${policyRaw}`);
    return ExitCode.USAGE;
  }
  const policy: ConflictPolicy = policyRaw === 'skip' || policyRaw === 'suffix' ? policyRaw : 'error';

  const result = useCombo(name, { configDir: root, onConflict: policy });

  if (has(a, 'json')) {
    jsonOut({
      appended: result.name,
      added: result.added.map(m => m.id),
      skipped: result.skipped.map(m => m.id),
      renamed: result.renamed,
      total: result.total,
      order: result.appended,
    });
    return ExitCode.OK;
  }

  const bits = [`${result.added.length} 个组合模型已追加`];
  if (result.skipped.length) bits.push(`${result.skipped.length} 个跳过`);
  if (result.renamed.length) bits.push(`${result.renamed.length} 个改名`);
  ok(`组合「${c.bold(c.cyan(result.name))}」已按追加模式选中（${bits.join(' · ')}）。`);
  process.stdout.write(`  ${c.gray('models.json 共')} ${result.total} ${c.gray('条（原有条目未动）')}\n`);
  if (result.renamed.length) {
    for (const rn of result.renamed) process.stdout.write(`    ${c.gray(rn.from + ' → ' + rn.to)}\n`);
  }
  process.stdout.write(`  ${c.gray('追加顺序')} ${result.appended.join(c.gray(' → '))}\n`);
  process.stdout.write(
    `\n${c.yellow('提示')} 组合模型经本地网关按成员顺序调度（失败自动切下一个后端）；确保网关在运行：wb-switch gateway start\n`,
  );
  return ExitCode.OK;
}

// ─────────────────────────── 命令：交互式切换 ───────────────────────────

async function cmdInteractive(a: Args): Promise<number> {
  const r = requireRoot(a);
  const names = listProfileNames(r);

  if (names.length === 0) {
    info('还没有任何源。先创建第一个：');
    const defaultName = 'default';
    const name = await promptText('源名称', { default: defaultName, required: true });
    return cmdInit(a, name);
  }

  const state = readState(r);
  // 目标感知：Codex 下读 config.toml 里选中的模型
  const current = readTargetCurrentModels(r);
  const profiles = listProfiles(r, current, state.active, (models) => targetInSync(models, current, r));
  const initialIndex = Math.max(
    profiles.findIndex((p) => p.active),
    0,
  );

  const idx = await pick(
    profiles.map((p) => ({
      label: p.name,
      detail: [
        `${p.modelCount} 个模型`,
        p.vendors.join(',') || '',
        p.hosts[0] ?? '',
        p.active ? c.green('← 当前') : p.inSync ? c.yellow('内容一致') : '',
      ]
        .filter(Boolean)
        .join(' · '),
      marked: p.active,
    })),
    {
      title: `选择要启用的源${state.active ? c.gray(`  当前：${state.active}`) : ''}`,
      initialIndex,
    },
  );

  if (idx === null) {
    info('已取消。');
    return ExitCode.OK;
  }
  const chosen = profiles[idx]!;
  if (chosen.active) {
    info(`「${chosen.name}」已是当前源，无需切换。`);
    return ExitCode.OK;
  }
  return cmdUse({ ...a, positional: ['use', chosen.name] }, chosen.name);
}

// ─────────────────────────── 命令：init ───────────────────────────

function cmdInit(a: Args, nameArg?: string): number {
  const r = requireRoot(a);
  const name = nameArg ?? a.positional[1] ?? 'default';
  const realName = validateProfileName(name);

  if (profileExists(r, realName) && !has(a, 'force')) {
    throw new ProfileError(`源已存在：${realName}`, '换个名称，或加 --force 覆盖。');
  }

  // 目标感知：Codex 目标下从 config.toml 还原当前生效模型，
  // 不再去读 WorkBuddy 的 models.json（旧实现会串台）
  const adapter = getActiveTargetAdapter(r);
  const profile =
    adapter.id === 'workbuddy'
      ? snapshotCurrent(r, realName, str(a, 'description') ?? str(a, 'desc'))
      : snapshotCurrent(r, realName, str(a, 'description') ?? str(a, 'desc'), () => {
          const models = adapter.readModels();
          if (!models || models.length === 0) return null;
          return { models, file: adapter.configPath() };
        });
  saveProfile(r, profile);
  setActive(r, realName, readState(r).lastBackup ?? null);

  if (has(a, 'json')) {
    jsonOut({ created: realName, models: profile.models.length });
    return ExitCode.OK;
  }
  ok(`已把当前配置保存为源「${c.bold(c.cyan(realName))}」 ${c.gray(`(${profile.models.length} 个模型)`)}`);
  process.stdout.write(`  ${c.gray('位置')} ${path.join(profilesDir(r), realName + '.json')}\n`);
  process.stdout.write(`\n${c.gray('下一步：')}wb-switch list ${c.gray('查看全部源')}\n`);
  return ExitCode.OK;
}

// ─────────────────────────── 命令：add ───────────────────────────

async function cmdAdd(a: Args): Promise<number> {
  const r = requireRoot(a);
  let name = a.positional[1];
  const fromCurrent = has(a, 'from-current');
  const fromFile = str(a, 'from');
  const url = str(a, 'url');
  const key = str(a, 'key');
  const modelId = str(a, 'model') ?? str(a, 'id');
  const vendor = str(a, 'vendor');
  const description = str(a, 'description') ?? str(a, 'desc');

  if (!name) {
    if (!isInteractive()) {
      throw new UsageError('缺少源名称。用法：wb-switch add <名称> [--from-current | --from <文件> | --url <地址> --key <密钥>]');
    }
    name = await promptText('源名称', { required: true });
  }
  const realName = validateProfileName(name);
  if (profileExists(r, realName) && !has(a, 'force')) {
    throw new ProfileError(`源已存在：${realName}`, '换个名称，或加 --force 覆盖。');
  }

  // 1) 指定了外部文件
  if (fromFile) {
    const file = path.resolve(fromFile);
    if (!exists(file)) throw new ConfigError(`文件不存在：${file}`);
    const data = readJson<unknown>(file);
    const models = validateModels(
      Array.isArray(data) ? data : (data as { models?: unknown })?.models,
      path.basename(file),
    );
    return finishAdd(a, r, {
      name: realName,
      description,
      origin: { type: 'file', path: file, createdAt: new Date().toISOString() },
      models,
    });
  }

  // 2) 以当前配置为模板（目标感知：Codex 取 config.toml 里选中的模型）
  if (fromCurrent) {
    const adapter = getActiveTargetAdapter(r);
    const isWb = adapter.id === 'workbuddy';
    const models = readTargetCurrentModels(r);
    if (!models || models.length === 0)
      throw new ConfigError(
        `当前没有可用的 ${isWb ? 'models.json' : adapter.name + ' 配置'} 作为模板。`,
        isWb
          ? '改用 --url/--key 手工创建，或先在 WorkBuddy 中添加模型。'
          : `改用 --url/--key 手工创建，或先在 ${adapter.name} 中选择一个模型。`,
      );
    return finishAdd(a, r, {
      name: realName,
      description,
      origin: {
        type: 'current',
        path: isWb ? modelsFile(r) : adapter.configPath(),
        createdAt: new Date().toISOString(),
      },
      models,
    });
  }

  // 3) 命令行给出 url/key（非交互）
  if (url) {
    const model = buildEntry({
      id: modelId ?? realName,
      url,
      apiKey: key ?? '',
      vendor: vendor ?? 'Custom',
      name: modelId ?? realName,
    });
    // 连通性测试（L2：GET /v1/models）——默认开启，--no-test 跳过，--force 失败仍保存
    if (!has(a, 'no-test')) {
      const probe = await runProviderProbe(url, key ?? '');
      if (probe.status === 'fail' && !has(a, 'force')) {
        fail(`连通性测试未通过：${probe.reason}`);
        process.stderr.write(`  ${c.gray('地址')} ${url}\n`);
        process.stderr.write(`  ${c.gray('处理')} 检查地址/密钥后重试；确认可用加 --force 强制保存；跳过测试用 --no-test\n`);
        return ExitCode.CONFIG;
      }
      if (probe.status !== 'fail') {
        updateHealth(r, `provider:${realName}`, probe);
        info(`连通性测试${probe.status === 'degraded' ? '（限流中，降级通过）' : '通过'}${probe.models !== undefined ? ` · ${probe.models} 个模型` : ''}`);
      } else if (has(a, 'force')) {
        updateHealth(r, `provider:${realName}`, probe);
        warn(`连通性测试失败（${probe.reason}），已按 --force 保存（标记未验证）`);
      }
    }
    return finishAdd(a, r, {
      name: realName,
      description,
      origin: { type: 'manual', createdAt: new Date().toISOString() },
      models: [model],
    });
  }

  // 4) 交互式向导
  if (!isInteractive()) {
    throw new UsageError(
      '非交互环境下需要提供 --url 与 --key，或用 --from-current / --from <文件>。',
    );
  }
  info('按提示填写模型信息（直接回车使用默认值）');
  const entryUrl = await promptText('接口地址 (url)', {
    default: 'https://api.example.com/v1/chat/completions',
    required: true,
    validate: (v) => (/^https?:\/\//i.test(v) ? null : '请以 http:// 或 https:// 开头'),
  });
  const entryKey = await promptText('API Key', { required: false });
  const entryModel = await promptText('模型 ID', { default: realName, required: true });
  const entryVendor = await promptText('厂商 (vendor)', { default: 'Custom' });
  const entryDesc = description ?? (await promptText('描述（可留空）', { required: false }));
  const toolCall = await confirm('支持工具调用 (supportsToolCall)？', { default: true });
  const images = await confirm('支持图像输入 (supportsImages)？', { default: false });
  const reasoning = await confirm('支持推理 (supportsReasoning)？', { default: false });

  const entry: ModelEntry = {
    id: entryModel,
    name: entryModel,
    vendor: entryVendor || 'Custom',
    url: entryUrl,
    apiKey: entryKey,
    supportsToolCall: toolCall,
    supportsImages: images,
    supportsReasoning: reasoning,
    useCustomProtocol: false,
  };

  return finishAdd(a, r, {
    name: realName,
    description: entryDesc || undefined,
    origin: { type: 'manual', createdAt: new Date().toISOString() },
    models: [entry],
  });
}

/** health check [源名|组合名]：复测连通性并刷新 health.json 缓存 */
async function cmdHealth(a: Args): Promise<number> {
  const r = requireRoot(a);
  const target = a.positional[1];

  if (target) {
    // 单目标：源 → L2 + 各模型 L3；组合 → 各成员 L3
    let profile: Profile;
    try {
      profile = loadProfile(r, target);
    } catch (err) {
      fail((err as Error).message);
      return 1;
    }

    if (profile.type === 'combo' && profile.combo) {
      info(`复测组合「${profile.name}」的 ${profile.combo.length} 个成员 …`);
      let allPass = true;
      for (const m of profile.combo) {
        for (const s of m.sources) {
          const src = loadProfile(r, s.profile);
          const entry = src.models.find(x => x.id === s.model);
          if (!entry?.url) continue;
          const res = await probeModel(entry.url, String(entry.apiKey ?? ''), s.model);
          updateHealth(r, `${s.profile}/${s.model}`, res);
          const mark = res.status === 'pass' ? c.green('✓') : res.status === 'degraded' ? c.yellow('△') : c.red('✗');
          process.stdout.write(`  ${mark} ${s.profile}/${s.model} — ${res.reason}\n`);
          if (res.status === 'fail') allPass = false;
        }
      }
      return allPass ? ExitCode.OK : 1;
    }

    // 普通源：L2 + 每个模型 L3
    const first = profile.models[0];
    if (!first?.url) {
      fail(`源「${profile.name}」没有可测试的模型条目（缺 url）。`);
      return 1;
    }
    info(`复测源「${profile.name}」：连通性 + ${profile.models.length} 个模型 …`);
    const l2 = await runProviderProbe(first.url, String(first.apiKey ?? ''));
    updateHealth(r, `provider:${profile.name}`, l2);
    const mark = l2.status === 'pass' ? c.green('✓') : c.red('✗');
    process.stdout.write(`  ${mark} 连通性 — ${l2.reason}${l2.models !== undefined ? ` · ${l2.models} 个模型` : ''}\n`);
    let allPass = l2.status !== 'fail';
    for (const m of profile.models) {
      if (!m.url) continue;
      const res = await probeModel(m.url, String(m.apiKey ?? ''), m.id);
      updateHealth(r, `${profile.name}/${m.id}`, res);
      const mk = res.status === 'pass' ? c.green('✓') : res.status === 'degraded' ? c.yellow('△') : c.red('✗');
      process.stdout.write(`  ${mk} ${m.id} — ${res.reason}\n`);
      if (res.status === 'fail') allPass = false;
    }
    return allPass ? ExitCode.OK : 1;
  }

  // 无目标：读缓存全量展示
  const cache = readHealth(r);
  const keys = Object.keys(cache);
  if (keys.length === 0) {
    info('还没有任何连通性测试记录。');
    process.stdout.write(`  ${c.gray('测试')} wb-switch health check <源名|组合名>\n`);
    return 0;
  }
  heading(`连通性记录（${keys.length} 条 · 缓存 1h）`);
  for (const k of keys.sort()) {
    const e = cache[k]!;
    const mark = e.status === 'pass' ? c.green('✓') : e.status === 'degraded' ? c.yellow('△') : c.red('✗');
    const age = Math.round((Date.now() - Date.parse(e.testedAt)) / 60000);
    process.stdout.write(`  ${mark} ${k} — ${e.reason} ${c.gray(`${age} 分钟前`)}\n`);
  }
  return 0;
}

function buildEntry(input: { id: string; name: string; url: string; apiKey: string; vendor: string }): ModelEntry {
  if (!/^https?:\/\//i.test(input.url)) {
    throw new UsageError(`接口地址不合法：${input.url}`, '需以 https:// 开头。');
  }
  return {
    id: input.id,
    name: input.name,
    vendor: input.vendor,
    url: input.url,
    apiKey: input.apiKey,
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: false,
    useCustomProtocol: false,
  };
}

/** L2 探测（add 命令用） */
async function runProviderProbe(url: string, apiKey: string): Promise<ProbeResult> {
  const modelsUrl = url.replace(/\/chat\/completions.*$/, '').replace(/\/+$/, '') + '/models';
  process.stdout.write(`  ${c.gray('测试连通性')} GET ${modelsUrl} …\n`);
  try {
    return await probeProvider(url, apiKey);
  } catch (err) {
    return { status: 'fail', code: 0, reason: (err as Error).message, testedAt: new Date().toISOString() };
  }
}

/** L3 探测（combo add / route add 用）：对目标模型发 max_tokens=1 请求 */
async function runModelProbe(url: string, apiKey: string, modelId: string): Promise<ProbeResult> {
  process.stdout.write(`  ${c.gray('测试模型')} POST ${modelId} (max_tokens=1) …\n`);
  try {
    return await probeModel(url, apiKey, modelId);
  } catch (err) {
    return { status: 'fail', code: 0, reason: (err as Error).message, testedAt: new Date().toISOString() };
  }
}

function finishAdd(a: Args, r: string, profile: Profile): number {
  saveProfile(r, profile);
  if (has(a, 'json')) {
    jsonOut({ created: profile.name, models: profile.models.length });
  } else {
    ok(`已创建源「${c.bold(c.cyan(profile.name))}」 ${c.gray(`(${profile.models.length} 个模型)`)}`);
    const { hosts } = summarize(profile.models);
    if (hosts.length) process.stdout.write(`  ${c.gray('主机')} ${hosts.join(', ')}\n`);
  }
  if (has(a, 'switch')) {
    return cmdUse({ ...a, positional: ['use', profile.name] }, profile.name);
  }
  if (!has(a, 'json')) {
    process.stdout.write(`\n${c.gray('启用它：')}wb-switch use ${profile.name}\n`);
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：remove / rename ───────────────────────────

async function cmdRemove(a: Args): Promise<number> {
  const r = requireRoot(a);
  const query = a.positional[1];
  if (!query) throw new UsageError('用法：wb-switch remove <名称>');
  const realName = resolveProfileName(r, query);
  const state = readState(r);
  const isActive = state.active?.toLowerCase() === realName.toLowerCase();

  if (!has(a, 'yes')) {
    if (!isInteractive()) {
      throw new UsageError('非交互环境删除源需要加 -y 确认。');
    }
    if (isActive) {
      warn(`「${realName}」正是当前生效的源，删除后 models.json 不会被改动，但将失去回滚依据。`);
    }
    const go = await confirm(`确定删除源「${realName}」？`, { default: false });
    if (!go) {
      info('已取消。');
      return ExitCode.OK;
    }
  }

  const kept = deleteProfile(r, realName, has(a, 'purge'));
  if (isActive) setActive(r, null, state.lastBackup ?? null);

  if (has(a, 'json')) {
    jsonOut({ removed: realName, keptAt: kept });
    return ExitCode.OK;
  }
  ok(`已删除源「${realName}」。`);
  if (kept) process.stdout.write(`  ${c.gray('副本保留在')} ${kept}\n`);
  return ExitCode.OK;
}

function cmdRename(a: Args): number {
  const r = requireRoot(a);
  const oldQ = a.positional[1];
  const newName = a.positional[2];
  if (!oldQ || !newName) throw new UsageError('用法：wb-switch rename <旧名称> <新名称>');
  const oldName = resolveProfileName(r, oldQ);
  const state = readState(r);
  renameProfile(r, oldName, validateProfileName(newName));
  if (state.active?.toLowerCase() === oldName.toLowerCase()) {
    setActive(r, validateProfileName(newName), state.lastBackup ?? null);
  }
  ok(`已重命名「${oldName}」→「${newName}」。`);
  return ExitCode.OK;
}

// ─────────────────────────── 命令：diff ───────────────────────────

function cmdDiff(a: Args): number {
  const r = requireRoot(a);
  const query = a.positional[1];
  if (!query) throw new UsageError('用法：wb-switch diff <名称>');
  const realName = resolveProfileName(r, query);
  const profile = loadProfile(r, realName);
  // 目标感知：Codex 只记录当前选中的单个模型
  const adapter = getActiveTargetAdapter(r);
  const isWb = adapter.id === 'workbuddy';
  const current = readTargetCurrentModels(r);
  const cfgLabel = isWb ? 'models.json' : path.basename(adapter.configPath());

  if (current === null || current.length === 0) {
    warn(`当前没有 ${cfgLabel}，无法比较。`);
    return ExitCode.OK;
  }
  if (isWb && modelsEqual(current, profile.models)) {
    ok(`「${realName}」与当前 models.json 完全一致。`);
    return ExitCode.OK;
  }

  // 非 WorkBuddy：diff 语义收窄到「当前选中的这个模型在该源里的差异」，
  // 不能把源里其余模型全列成「移除」（那只是 Codex 一次只用一个模型）。
  let baseline = current;
  let targetModels = profile.models;
  if (!isWb) {
    const sel = current[0]!;
    const mine = profile.models.find((m) => m.id === sel.id);
    if (!mine) {
      if (has(a, 'json')) {
        jsonOut({ profile: realName, selected: sel.id, inProfile: false, profileModels: profile.models.map((m) => m.id) });
        return ExitCode.OK;
      }
      warn(`当前 ${cfgLabel} 选中的模型「${sel.id}」不在源「${realName}」里。`);
      process.stdout.write(`  ${c.gray('该源包含')} ${profile.models.map((m) => m.id).join(', ') || '-'}\n`);
      return ExitCode.OK;
    }
    baseline = [sel];
    targetModels = [mine];
  }

  const curMap = new Map(baseline.map((m) => [m.id, m]));
  const newMap = new Map(targetModels.map((m) => [m.id, m]));
  const added = targetModels.filter((m) => !curMap.has(m.id));
  const removed = baseline.filter((m) => !newMap.has(m.id));
  const changed: { id: string; fields: string[] }[] = [];
  for (const [id, next] of newMap) {
    const prev = curMap.get(id);
    if (!prev) continue;
    const fields: string[] = [];
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const k of keys) {
      if (k === 'apiKey') {
        if (String(prev.apiKey ?? '') !== String(next.apiKey ?? '')) fields.push('apiKey');
        continue;
      }
      if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) fields.push(k);
    }
    if (fields.length) changed.push({ id, fields });
  }

  if (has(a, 'json')) {
    jsonOut({
      profile: realName,
      added: added.map((m) => m.id),
      removed: removed.map((m) => m.id),
      changed,
    });
    return ExitCode.OK;
  }

  heading(`差异：当前 ${cfgLabel}${isWb ? '' : '（选中模型）'} ${sym.arrow} 源「${realName}」`);
  if (added.length) {
    process.stdout.write(`  ${c.green('+ 新增')} ${added.map((m) => m.id).join(', ')}\n`);
  }
  if (removed.length) {
    process.stdout.write(`  ${c.red('- 移除')} ${removed.map((m) => m.id).join(', ')}\n`);
  }
  if (changed.length) {
    process.stdout.write(`  ${c.yellow('~ 修改')}\n`);
    for (const ch of changed) {
      process.stdout.write(`      ${ch.id}: ${ch.fields.join(', ')}\n`);
      for (const f of ch.fields) {
        const prev = curMap.get(ch.id)?.[f];
        const next = newMap.get(ch.id)?.[f];
        if (f === 'apiKey') {
          process.stdout.write(`        ${c.gray(maskKey(String(prev ?? '')))} ${sym.arrow} ${c.gray(maskKey(String(next ?? '')))}\n`);
        } else {
          process.stdout.write(`        ${c.gray(JSON.stringify(prev))} ${sym.arrow} ${JSON.stringify(next)}\n`);
        }
      }
    }
  }
  const unchanged = targetModels.filter((m) => curMap.has(m.id) && !changed.some((c2) => c2.id === m.id));
  if (unchanged.length && has(a, 'verbose')) {
    process.stdout.write(`  ${c.gray(`= 未变 ${unchanged.map((m) => m.id).join(', ')}`)}\n`);
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：config ───────────────────────────

/** 查看 / 修改设置：wb-switch config [key=value ...] */
function cmdConfig(a: Args): number {
  const r = requireRoot(a);
  const pairs = a.positional.slice(1).filter(Boolean);

  if (pairs.length) {
    const patch: { autoBackup?: boolean } = {};
    for (const pair of pairs) {
      const [rawKey, rawVal] = pair.split('=');
      const key = (rawKey ?? '').trim();
      const val = (rawVal ?? '').trim().toLowerCase();
      if (key !== 'autoBackup') {
        throw new UsageError(`不认识的设置项：${key}`, '可用：autoBackup=on|off');
      }
      if (!['on', 'off', 'true', 'false', '1', '0', 'yes', 'no'].includes(val)) {
        throw new UsageError(`autoBackup 只接受 on / off，收到：${rawVal ?? ''}`);
      }
      patch.autoBackup = ['on', 'true', '1', 'yes'].includes(val);
    }
    const next = writeSettings(r, patch);
    if (has(a, 'json')) {
      jsonOut(next);
      return ExitCode.OK;
    }
    ok(`autoBackup = ${next.autoBackup ? 'on' : 'off'}`);
    process.stdout.write(
      `  ${c.gray(
        next.autoBackup
          ? '切换前会把当前 models.json 归档到 backups/'
          : '切换前不再归档备份，需要留档时用 wb-switch backup',
      )}\n`,
    );
    return ExitCode.OK;
  }

  const s = readSettings(r);
  if (has(a, 'json')) {
    jsonOut(s);
    return ExitCode.OK;
  }
  heading('设置');
  process.stdout.write(`  autoBackup   ${s.autoBackup ? c.green('on') : c.gray('off')}  ${c.gray('切换前是否归档备份到 backups/')}\n`);
  process.stdout.write(`  ${c.gray('修改：wb-switch config autoBackup=on|off')}\n`);
  return ExitCode.OK;
}

// ─────────────────────────── 命令：backup / backups / restore ───────────────────────────

function cmdBackup(a: Args): number {
  const r = requireRoot(a);
  // 目标感知：备份当前目标工具的真实配置文件（Codex = config.toml）
  const adapter = getActiveTargetAdapter(r);
  const file = adapter.id === 'workbuddy' ? modelsFile(r) : adapter.configPath();
  if (!exists(file)) {
    warn(`当前没有 ${path.basename(file)} 可备份：${file}`);
    return ExitCode.CONFIG;
  }
  const target = backupFile(file, backupsDir(r), 'manual');
  if (has(a, 'json')) {
    jsonOut({ backup: target });
    return ExitCode.OK;
  }
  ok(`已备份 ${c.gray(path.basename(file))} ${sym.arrow} ${c.gray(target ?? '')}`);
  return ExitCode.OK;
}

function backupList(r: string): { file: string; path: string; size: number; mtime: Date }[] {
  // 两种格式都列：.json（WorkBuddy models.json）与 .toml（Codex config.toml）。
  // 还原时再按当前目标校验格式，避免把 Codex 的备份盖到 WorkBuddy 上。
  return [...listFiles(backupsDir(r), '.json'), ...listFiles(backupsDir(r), '.toml')]
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return { file: path.basename(p), path: p, size: st.size, mtime: st.mtime };
      } catch {
        return null;
      }
    })
    .filter((x): x is { file: string; path: string; size: number; mtime: Date } => x !== null)
    .sort((x, y) => y.mtime.getTime() - x.mtime.getTime());
}

function cmdBackups(a: Args): number {
  const r = requireRoot(a);
  const list = backupList(r);
  if (has(a, 'json')) {
    jsonOut(list.map((b) => ({ file: b.file, size: b.size, mtime: b.mtime.toISOString() })));
    return ExitCode.OK;
  }
  if (list.length === 0) {
    info(`还没有备份。备份目录：${backupsDir(r)}`);
    return ExitCode.OK;
  }
  heading(`共 ${list.length} 个备份 ${c.gray(backupsDir(r))}`);
  process.stdout.write(
    renderTable(list.slice(0, 30), [
      { header: '#', align: 'right', cell: (_b, i) => String(i + 1), maxWidth: 3 },
      { header: '文件', cell: (b) => b.file, maxWidth: 52 },
      { header: '大小', align: 'right', cell: (b) => `${Math.max(1, Math.round(b.size / 1024))}KB`, maxWidth: 6 },
      { header: '时间', cell: (b) => `${b.mtime.toLocaleString('zh-CN')}`, maxWidth: 20 },
      { header: '', cell: (b) => c.gray(ago(b.mtime.toISOString())), maxWidth: 12 },
    ]) + '\n',
  );
  process.stdout.write(`\n${c.gray('还原：')}wb-switch restore <文件名或完整路径>\n`);
  return ExitCode.OK;
}

async function cmdRestore(a: Args): Promise<number> {
  const r = requireRoot(a);
  // 目标感知：只还原与当前目标配置格式相同的备份（Codex=.toml，WorkBuddy=.json）
  const adapter = getActiveTargetAdapter(r);
  const isWb = adapter.id === 'workbuddy';
  const destFile = isWb ? modelsFile(r) : adapter.configPath();
  const destExt = path.extname(destFile);
  const listBackups = () => backupList(r).filter((b) => b.file.endsWith(destExt));
  const arg = a.positional[1];
  let target: string | null = null;

  if (arg) {
    target = exists(arg) ? path.resolve(arg) : path.join(backupsDir(r), arg);
    if (!exists(target)) {
      // 支持按序号：restore 1
      const n = Number.parseInt(arg, 10);
      const list = listBackups();
      if (Number.isFinite(n) && n >= 1 && n <= list.length) target = list[n - 1]!.path;
    }
  } else {
    const list = listBackups();
    if (list.length === 0) {
      throw new ConfigError('没有可用备份。', `备份目录为空：${backupsDir(r)}`);
    }
    if (isInteractive() && list.length > 1) {
      const idx = await pick(
        list.slice(0, 20).map((b) => ({
          label: b.file,
          detail: `${b.mtime.toLocaleString('zh-CN')} · ${Math.max(1, Math.round(b.size / 1024))}KB`,
        })),
        { title: '选择要还原的备份', initialIndex: 0 },
      );
      if (idx === null) {
        info('已取消。');
        return ExitCode.OK;
      }
      target = list[idx]!.path;
    } else {
      target = list[0]!.path;
    }
  }

  if (!target || !exists(target)) {
    throw new ConfigError('找不到指定的备份文件。', '用 wb-switch backups 查看可用备份。');
  }

  // 格式校验：不能把 Codex 的 TOML 备份盖到 WorkBuddy 的 models.json 上（反之亦然）
  if (path.extname(target) !== destExt) {
    throw new ConfigError(
      `备份「${path.basename(target)}」不是当前目标 ${adapter.name} 的配置格式（需要 ${destExt}）。`,
      '先用 wb-switch targets use <目标> 切到对应目标再还原。',
    );
  }

  // WorkBuddy 的 models.json 走 JSON 校验；其它目标的配置文件（TOML）原样恢复
  const models = isWb ? validateModels(readJson<unknown>(target), path.basename(target)) : null;
  if (!has(a, 'yes')) {
    if (!isInteractive()) throw new UsageError('非交互环境还原需要加 -y 确认。');
    warn(
      isWb
        ? `即将用 ${path.basename(target)}（${models!.length} 个模型）覆盖当前 models.json。`
        : `即将用 ${path.basename(target)} 覆盖 ${adapter.name} 的当前配置（${path.basename(destFile)}）。`,
    );
    const go = await confirm('继续？', { default: false });
    if (!go) {
      info('已取消。');
      return ExitCode.OK;
    }
  }

  // 覆盖前再备份一次当前文件（目标感知：Codex 备份 config.toml）
  const safety = exists(destFile) ? backupFile(destFile, backupsDir(r), 'models-before-restore') : null;

  let restoredCount = models?.length ?? 0;
  let restoredActive: string | null = null;
  if (isWb) {
    restoredActive = restoreFromBackup(r, target).active;
  } else {
    // 非 WorkBuddy：备份就是该目标配置文件的归档副本，直接原样写回
    fs.copyFileSync(target, destFile);
    try {
      const sel = adapter.readModels()?.[0]?.id ?? '';
      if (sel) {
        for (const n of listProfileNames(r)) {
          try {
            if (loadProfile(r, n).models.some((m) => m.id === sel)) {
              restoredActive = n;
              break;
            }
          } catch {
            /* 跳过损坏的源 */
          }
        }
      }
    } catch {
      /* 读不到就清空指针 */
    }
    setActive(r, restoredActive, safety ? path.basename(safety) : undefined);
    restoredCount = 1;
  }

  if (has(a, 'json')) {
    jsonOut({
      target: adapter.id,
      restored: path.basename(target),
      configFile: destFile,
      models: restoredCount,
      safety,
    });
    return ExitCode.OK;
  }
  ok(
    isWb
      ? `已还原 ${c.gray(path.basename(target))}（${restoredCount} 个模型）`
      : `已还原 ${c.gray(path.basename(target))} ${sym.arrow} ${destFile}`,
  );
  if (safety) process.stdout.write(`  ${c.gray('还原前的配置已备份')} ${safety}\n`);
  process.stdout.write(
    restoredActive
      ? `  ${c.gray('当前源已回填为')} ${c.cyan(restoredActive)}\n`
      : `  ${c.gray('该内容未匹配任何源，当前源指针已清空。')}\n`,
  );
  return ExitCode.OK;
}

// ─────────────────────────── 命令：export / import ───────────────────────────

function cmdExport(a: Args): number {
  const r = requireRoot(a);
  const query = a.positional[1];
  let name = query;
  if (!name) {
    const state = readState(r);
    if (!state.active) throw new UsageError('未指定源，且当前没有激活的源。用法：wb-switch export <名称>');
    name = state.active;
  }
  const realName = resolveProfileName(r, name);
  const profile = loadProfile(r, realName);
  const content = stringifyJson(profile, { indent: 2, trailingNewline: true, eol: '\n' });
  const out = str(a, 'output') ?? str(a, 'out');

  if (out) {
    const target = path.resolve(out);
    writeFileAtomic(target, content);
    ok(`已导出「${realName}」${sym.arrow}${target}`);
  } else {
    process.stdout.write(content);
  }
  return ExitCode.OK;
}

function cmdImport(a: Args): number {
  const r = requireRoot(a);
  const file = a.positional[1];
  if (!file) throw new UsageError('用法：wb-switch import <文件> [名称]');
  const abs = path.resolve(file);
  if (!exists(abs)) throw new ConfigError(`文件不存在：${abs}`);

  const data = readJson<unknown>(abs);
  const isProfile = Boolean(data) && !Array.isArray(data) && Array.isArray((data as { models?: unknown }).models);
  const name =
    a.positional[2] ??
    (isProfile ? String((data as { name?: string }).name ?? path.basename(abs, '.json')) : path.basename(abs, '.json'));
  const realName = validateProfileName(name);
  if (profileExists(r, realName) && !has(a, 'force')) {
    throw new ProfileError(`源已存在：${realName}`, '换个名称，或加 --force 覆盖。');
  }
  const models = validateModels(
    isProfile ? (data as { models: unknown }).models : data,
    path.basename(abs),
  );
  saveProfile(r, {
    name: realName,
    description: isProfile ? (data as { description?: string }).description : undefined,
    origin: { type: 'file', path: abs, createdAt: new Date().toISOString() },
    models,
  });
  ok(`已导入源「${c.bold(c.cyan(realName))}」 ${c.gray(`(${models.length} 个模型)`)}`);
  return ExitCode.OK;
}

// ─────────────────────────── 命令：doctor ───────────────────────────

type CheckLevel = 'ok' | 'warn' | 'fail';
interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
}

// ─────────────────────────── 命令：migrate ───────────────────────────

function cmdMigrate(a: Args): number {
  const overwrite = has(a, 'force') || has(a, 'overwrite');
  const dryRun = has(a, 'dry-run');
  const json = has(a, 'json');

  const result = migrateFromSourcesJson(undefined, overwrite);

  if (json) {
    jsonOut(result);
    return ExitCode.OK;
  }

  if (!result.legacyPath) {
    info('未找到旧 sources.json，无需迁移。');
    process.stdout.write(`  ${c.gray('查找路径：')} ~/.workbuddy/wb-switch/sources.json\n`);
    return ExitCode.OK;
  }

  process.stdout.write(`\n${c.bold('旧文件')} ${result.legacyPath}\n`);
  process.stdout.write(`${c.bold('源总数')} ${result.total}\n`);

  if (dryRun) {
    process.stdout.write(`\n${c.yellow('--dry-run')} 演算模式，未写入。\n`);
    process.stdout.write(`  将导入 ${result.imported.length} 个，跳过 ${result.skipped.length} 个\n`);
    if (result.imported.length) {
      for (const n of result.imported) process.stdout.write(`    ${c.green('+')} ${n}\n`);
    }
    if (result.skipped.length) {
      process.stdout.write(`  ${c.gray('同名跳过（加 --force 覆盖）：')}\n`);
      for (const n of result.skipped) process.stdout.write(`    ${c.gray('=')} ${n}\n`);
    }
    return ExitCode.OK;
  }

  if (result.imported.length) {
    ok(`成功导入 ${result.imported.length} 个源：`);
    for (const n of result.imported) process.stdout.write(`  ${c.green('+')} ${n}\n`);
  }
  if (result.skipped.length) {
    process.stdout.write(`\n${c.gray(`跳过 ${result.skipped.length} 个同名源（加 --force 覆盖）：`)}\n`);
    for (const n of result.skipped) process.stdout.write(`  ${c.gray('=')} ${n}\n`);
  }
  if (result.failed.length) {
    process.stdout.write(`\n${c.red(`失败 ${result.failed.length} 个：`)}\n`);
    for (const f of result.failed) {
      process.stdout.write(`  ${c.red('!')} ${f.name} — ${f.reason}\n`);
    }
  }
  if (result.imported.length > 0) {
    process.stdout.write(`\n${c.gray('提示')} 迁移后的源位于 profiles/ 目录，旧 sources.json 保留不动。\n`);
  }
  return ExitCode.OK;
}

// ─────────────────────────── 命令：import-ccswitch ───────────────────────────

function cmdImportCcSwitch(a: Args): number {
  const json = has(a, 'json');
  const dryRun = has(a, 'dry-run');
  const overwrite = has(a, 'force') || has(a, 'overwrite');
  const appArg = str(a, 'app');

  // 只读列出模式：ccs / ccswitch 别名 → 列出；import-ccswitch → 导入
  const subCmd = a.positional[0];
  const isListOnly = subCmd === 'ccs' || subCmd === 'ccswitch';

  const appTypes = appArg ? appArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

  if (isListOnly || (dryRun && subCmd !== 'import-ccswitch')) {
    const providers = readCcSwitchProviders(appTypes);
    if (providers.length === 0) {
      info('CC Switch 中没有可导入的 provider。');
      process.stdout.write(`  ${c.gray('数据库：')} ~/.cc-switch/cc-switch.db\n`);
      return ExitCode.OK;
    }

    if (json) {
      jsonOut(providers);
      return ExitCode.OK;
    }

    heading(`CC Switch providers (${providers.length})`);
    process.stdout.write(`\n  ${'NAME'.padEnd(28)} ${'APP'.padEnd(14)} ${'URL'.padEnd(48)} ${'FMT'.padEnd(12)}\n`);
    process.stdout.write(`  ${'-'.repeat(28)} ${'-'.repeat(14)} ${'-'.repeat(48)} ${'-'.repeat(12)}\n`);
    for (const p of providers) {
      const u = p.url.length > 46 ? p.url.slice(0, 46) + '..' : p.url;
      process.stdout.write(
        `  ${p.name.slice(0, 28).padEnd(28)} ${p.appType.padEnd(14)} ${u.padEnd(48)} ${(p.apiFormat || '-').padEnd(12)}\n`,
      );
    }
    process.stdout.write(`\n  ${c.gray('导入：')} wb-switch import-ccswitch${appArg ? ` --app ${appArg}` : ''} ${overwrite ? '--force' : '[--force]'}\n`);
    return ExitCode.OK;
  }

  const result = importFromCcSwitch(appTypes, overwrite);

  if (json) {
    jsonOut(result);
    return ExitCode.OK;
  }

  if (result.total === 0) {
    info('CC Switch 中没有可导入的 provider。');
    return ExitCode.OK;
  }

  heading(`从 CC Switch 导入（共 ${result.total} 个 provider）`);

  if (result.imported.length) {
    ok(`成功导入 ${result.imported.length} 个源：`);
    for (const n of result.imported) process.stdout.write(`  ${c.green('+')} ${n}\n`);
  }
  if (result.skipped.length) {
    process.stdout.write(`\n${c.gray(`跳过 ${result.skipped.length} 个同名源（加 --force 覆盖）：`)}\n`);
    for (const n of result.skipped) process.stdout.write(`  ${c.gray('=')} ${n}\n`);
  }
  if (result.failed.length) {
    process.stdout.write(`\n${c.red(`失败 ${result.failed.length} 个：`)}\n`);
    for (const f of result.failed) {
      process.stdout.write(`  ${c.red('!')} ${f.name} — ${f.reason}\n`);
    }
  }
  return ExitCode.OK;
}

function cmdDoctor(a: Args): number {
  const r = a.configDir ? path.resolve(a.configDir) : resolveConfigRoot();
  const checks: DoctorCheck[] = [];
  const push = (name: string, level: CheckLevel, detail: string) =>
    checks.push({ name, level, detail });

  // 1. 配置根目录
  if (!isDir(r)) {
    push('配置目录', 'fail', `不存在：${r}`);
    return reportDoctor(a, checks, r);
  }
  push('配置目录', 'ok', r);

  // 2. 数据目录可写
  try {
    assertWritable(dataDir(r));
    push('数据目录', 'ok', `可写 ${dataDir(r)}`);
  } catch (err) {
    push('数据目录', 'fail', describeError(err));
  }

  // 3. 当前目标工具的生效配置文件（Codex = config.toml，WorkBuddy = models.json）
  const adapter = getActiveTargetAdapter(r);
  const isWb = adapter.id === 'workbuddy';
  const file = isWb ? modelsFile(r) : adapter.configPath();
  const fileLabel = isWb ? 'models.json' : path.basename(file);
  let diskModels: ModelEntry[] | null = null;
  if (!exists(file)) {
    push(fileLabel, 'warn', `不存在（${adapter.name} 将使用内置/登录态模型）`);
  } else {
    try {
      const models = isWb ? loadModels(file) : adapter.readModels() ?? [];
      diskModels = models;
      const noKey = models.filter((m) => !m.apiKey).length;
      push(
        fileLabel,
        noKey > 0 ? 'warn' : 'ok',
        `${models.length} 个模型${noKey ? `，${noKey} 个未设置 apiKey` : ''}`,
      );
      // 地址重复检查只在 WorkBuddy（多模型并存）下有意义；Codex 一次只有一个模型
      if (isWb) {
        const dup = new Map<string, number>();
        for (const m of models) {
          const h = hostOf(m.url);
          if (h !== '-') dup.set(h, (dup.get(h) ?? 0) + 1);
        }
        for (const [h, n] of dup) {
          if (n > 1) push('地址重复', 'warn', `${h} 出现 ${n} 次（多模型共用一个网关时正常）`);
        }
      }
    } catch (err) {
      push(fileLabel, 'fail', describeError(err));
    }
  }

  // 4. 源目录与完整性
  const names = listProfileNames(r);
  if (names.length === 0) {
    push('源数量', 'warn', '还没有源，执行 wb-switch init 创建第一个');
  } else {
    push('源数量', 'ok', `${names.length} 个：${names.join(', ')}`);
    const broken: string[] = [];
    for (const n of names) {
      try {
        loadProfile(r, n);
      } catch (err) {
        broken.push(`${n}（${describeError(err)}）`);
      }
    }
    push('源完整性', broken.length ? 'fail' : 'ok', broken.length ? broken.join('; ') : '全部可读');
  }

  // 5. state 与磁盘一致性
  const state = readState(r);
  if (!state.active) {
    push('当前源', 'warn', '未设置（尚未通过 wb-switch 切换过）');
  } else {
    const hit = names.find((n) => n.toLowerCase() === state.active!.toLowerCase());
    if (!hit) {
      push('当前源', 'fail', `指针指向不存在的源「${state.active}」`);
    } else if (diskModels === null) {
      push('当前源', 'warn', `「${hit}」，但 ${fileLabel} 不存在`);
    } else {
      try {
        const p = loadProfile(r, hit);
        // Codex 语义：只看「当前选中的那一个模型」是否在源里
        const same = targetInSync(p.models, diskModels, r);
        push(
          '当前源',
          same ? 'ok' : 'warn',
          same
            ? `「${hit}」与磁盘一致（${isWb ? `${p.models.length} 个模型` : `当前选中 ${diskModels[0]?.id ?? '-'}`}）`
            : `「${hit}」与磁盘内容不一致（可能被界面改过）`,
        );
      } catch (err) {
        push('当前源', 'fail', describeError(err));
      }
    }
  }

  // 6. 备份（按当前目标配置格式统计，其它目标的备份单独提一句）
  const allBks = backupList(r);
  const mineBks = allBks.filter((b) => b.file.endsWith(path.extname(file)));
  const otherCount = allBks.length - mineBks.length;
  push(
    '备份',
    mineBks.length ? 'ok' : 'warn',
    mineBks.length
      ? `${mineBks.length} 个，最新 ${mineBks[0]!.file}${otherCount ? `（另有 ${otherCount} 个其它目标的备份）` : ''}`
      : `暂无 ${adapter.name} 的备份${otherCount ? `（目录里有 ${otherCount} 个其它目标的备份）` : '（首次切换时会自动备份）'}`,
  );

  // 7. 运行环境
  push('Node', 'ok', process.version);
  push(
    '终端',
    isInteractive() ? 'ok' : 'warn',
    isInteractive() ? '交互式，选择器可用' : '非交互，需用 wb-switch use <名称> 直接指定',
  );

  return reportDoctor(a, checks, r);
}

function reportDoctor(a: Args, checks: DoctorCheck[], r: string): number {
  const fails = checks.filter((k) => k.level === 'fail');
  const warns = checks.filter((k) => k.level === 'warn');

  if (has(a, 'json')) {
    jsonOut({
      configDir: r,
      ok: fails.length === 0,
      checks: checks.map((k) => ({ name: k.name, level: k.level, detail: k.detail })),
    });
    return fails.length ? ExitCode.CONFIG : ExitCode.OK;
  }

  heading(`环境自检 ${c.gray(r)}`);
  const width = Math.max(...checks.map((k) => displayWidth(k.name))) + 2;
  for (const k of checks) {
    const mark =
      k.level === 'ok' ? c.green(sym.ok) : k.level === 'warn' ? c.yellow('!') : c.red(sym.fail);
    const gap = ' '.repeat(Math.max(1, width - displayWidth(k.name)));
    process.stdout.write(`  ${mark} ${k.name}${gap}${c.gray(k.detail)}\n`);
  }

  process.stdout.write('\n');
  if (fails.length === 0 && warns.length === 0) {
    ok('一切正常。');
    return ExitCode.OK;
  }
  if (fails.length === 0) {
    ok(`${checks.length - warns.length} 项正常，${warns.length} 项提示。`);
    return ExitCode.OK;
  }
  fail(`${fails.length} 项异常${warns.length ? `，${warns.length} 项提示` : ''}。`);
  for (const k of fails) process.stdout.write(`  ${c.gray('-')} ${k.name}：${k.detail}\n`);
  return ExitCode.CONFIG;
}

// ─────────────────────────── 主入口 ───────────────────────────

async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    return handleError(err, false);
  }

  // 多 target：先定「当前目标工具」，再（首次）迁移旧数据。
  // 必须在任何路径函数被调用之前完成，否则会落到默认 target 上。
  initTarget(args);

  if (has(args, 'help') && args.positional.length === 0) {
    printHelp();
    return ExitCode.OK;
  }
  if (has(args, 'version')) {
    printVersion();
    return ExitCode.OK;
  }

  const [cmd, ...rest] = args.positional;
  // targets 子命令用于查看/切换目标工具
  if (cmd === 'targets' || cmd === 'target') {
    return cmdTargets(args, rest);
  }

  try {
    switch (cmd) {
      case undefined:
        return await cmdInteractive(args);
      case 'help':
      case '--help':
        printHelp();
        return ExitCode.OK;
      case 'version':
        printVersion();
        return ExitCode.OK;
      case 'list':
      case 'ls':
        return cmdList(args);
      case 'current':
      case 'status':
        return cmdCurrent(args);
      case 'use':
      case 'switch':
      case 'set':
        return cmdUse(args, rest[0]);
      case 'show':
      case 'cat':
        return cmdShow(args);
      case 'diff':
      case 'compare':
        return cmdDiff(args);
      case 'init':
        return cmdInit(args);
      case 'add':
      case 'new':
        return await cmdAdd(args);
      case 'remove':
      case 'rm':
      case 'delete':
        return await cmdRemove(args);
      case 'rename':
      case 'mv':
        return cmdRename(args);
      case 'config':
      case 'settings':
        return cmdConfig(args);
      case 'backup':
        return cmdBackup(args);
      case 'backups':
      case 'history':
        return cmdBackups(args);
      case 'restore':
        return await cmdRestore(args);
      case 'export':
        return cmdExport(args);
      case 'import':
        return cmdImport(args);
      case 'doctor':
      case 'check':
        return cmdDoctor(args);
      case 'migrate':
        return cmdMigrate(args);
      case 'import-ccswitch':
      case 'ccswitch':
      case 'ccs':
        return cmdImportCcSwitch(args);
      case 'gateway':
      case 'gw':
        return await cmdGateway(args);
      case 'combo':
        return cmdCombo(args);
      case 'append':
        return cmdAppend(args);
      case 'health':
        return await cmdHealth(args);
      case 'image':
      case 'img':
        return await cmdImage(args);
      case 'mcp':
        await runMcpServer({ configDir: args.configDir });
        return ExitCode.OK;
      default: {
        // 未识别的命令：若恰好是源名，则当作切换
        const r = a2root(args);
        if (isDir(r)) {
          const names = listProfileNames(r);
          if (names.some((n) => n.toLowerCase() === cmd.toLowerCase())) {
            return cmdUse({ ...args, positional: ['use', cmd] }, cmd);
          }
          const prefixed = names.filter((n) => n.toLowerCase().startsWith(cmd.toLowerCase()));
          if (prefixed.length === 1) {
            return cmdUse({ ...args, positional: ['use', prefixed[0]!] }, prefixed[0]!);
          }
        }
        throw new UsageError(`未知命令：${cmd}`, '运行 wb-switch help 查看全部用法。');
      }
    }
  } catch (err) {
    return handleError(err, has(args, 'verbose'));
  }
}

function a2root(a: Args): string {
  return a.configDir ? path.resolve(a.configDir) : resolveConfigRoot();
}

function handleError(err: unknown, verbose: boolean): number {
  if (err instanceof WbError) {
    fail(err.message);
    if (err.hint) process.stderr.write(`  ${c.gray(err.hint)}\n`);
    return err.code;
  }
  if (err instanceof Error) {
    fail(err.message);
    if (verbose && err.stack) process.stderr.write(c.gray(err.stack) + '\n');
    else process.stderr.write(`  ${c.gray('加 -v 查看详细堆栈。')}\n`);
    return ExitCode.GENERAL;
  }
  fail(String(err));
  return ExitCode.GENERAL;
}

// 顶层兜底：保证未捕获异常也有可读输出
process.on('uncaughtException', (err) => {
  fail(`未捕获异常：${err.message}`);
  process.exit(ExitCode.GENERAL);
});
process.on('unhandledRejection', (reason) => {
  fail(`未处理的异步错误：${describeError(reason)}`);
  process.exit(ExitCode.GENERAL);
});

process.title = 'wb-switch';

/**
 * 双击 exe 运行时，Windows 会在进程结束后立刻关闭控制台窗口。
 * 因此「无参数运行」（= 双击进入交互模式）时，无论成功还是出错，
 * 都等待一次按键再退出，避免用户看不到报错。--no-pause 可关闭。
 */
const RAW_ARGS = process.argv.slice(2);
const IS_BARE_RUN = RAW_ARGS.length === 0;

async function pauseIfNeeded(code: number): Promise<void> {
  if (!IS_BARE_RUN) return;
  if (!isInteractive()) return;
  await waitAnyKey(code === 0 ? '\n按任意键退出…' : '\n出错了，按任意键退出…');
}

main(RAW_ARGS)
  .then(async (code) => {
    await pauseIfNeeded(code);
    process.exitCode = code;
  })
  .catch(async (err) => {
    const code = handleError(err, RAW_ARGS.includes('-v') || RAW_ARGS.includes('--verbose'));
    await pauseIfNeeded(code);
    process.exitCode = code;
  });
