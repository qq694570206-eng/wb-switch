/**
 * 命令行参数解析。
 *
 * 从 cli.ts 拆出（阶段⑧）。抽成独立模块的理由：
 *   1. 纯函数、零业务依赖 —— 除了 UsageError 之外什么都不需要
 *   2. 是「新增命令时最容易漏改的地方」：STRING_FLAGS 漏一个 flag，
 *      `--label 某值` 就会被当成布尔 true，且**静默失败**（踩过两次）
 *   3. 独立成文件后，测试可以直接 import 它，不必经由整包 cli
 *
 * 改动约定（很重要）：
 *   任何新命令用到的**取参 flag**（后面要跟一个值的），必须加进
 *   STRING_FLAGS，否则它会退化成布尔开关，参数值被当成下一个位置参数。
 */

import { UsageError } from '../errors.js';

export interface Args {
  positional: string[];
  flags: Map<string, string | boolean>;
  configDir?: string;
}

/** 纯开关型 flag（出现即为 true，不消费后续参数） */
export const BOOLEAN_FLAGS = new Set([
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
  'no-color',
  'ascii',
  'pause',
  'no-pause',
  'about',
  // 协议补全：预览是默认，--apply 才落盘
  'apply',
]);

/**
 * 取参型 flag：后面必须跟一个值。
 *
 * 新增命令时**务必**把用到的 flag 加到这里（见文件头说明）。
 */
export const STRING_FLAGS = new Set([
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
  // 源管理（sources）
  'label',
  'protocol',
  'source',
  'scope',
  'url-match',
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
  'set',
  // 组合策略（combo strategy）
  'mode',
  'classifier',
  'default',
  'on-error',
  'timeout',
  'rules',
]);

/** 短参数 → 长参数映射（仅这三个短参数取值） */
const SHORT_VALUE_FLAGS: Record<string, string> = { d: 'config-dir', o: 'output', t: 'target' };

/** 短开关型参数 */
const SHORT_BOOLEAN_FLAGS: Record<string, string> = {
  h: 'help',
  V: 'version',
  y: 'yes',
  n: 'dry-run',
  f: 'force',
  v: 'verbose',
  q: 'quiet',
};

/**
 * 解析 argv（不含 node 与脚本路径）。
 *
 * 规则：
 *   --key=value  直接取值
 *   --key value  key 在 STRING_FLAGS 里时取下一个 token
 *   --key        否则视为布尔 true
 *   --           之后全部作为位置参数（终止解析）
 *   -abc         短参数可组合
 */
export function parseArgs(argv: string[]): Args {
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
      const chars = token.slice(1);
      for (const ch of chars) {
        const boolName = SHORT_BOOLEAN_FLAGS[ch];
        if (boolName) {
          flags.set(boolName, true);
          continue;
        }
        const valName = SHORT_VALUE_FLAGS[ch];
        if (valName) {
          const val = argv[i + 1];
          if (!val) throw new UsageError(`参数 -${ch} 需要一个值。`);
          flags.set(valName, val);
          i++;
          continue;
        }
        throw new UsageError(`未知参数：-${ch}`, '运行 wb-switch help 查看全部用法。');
      }
      continue;
    }
    positional.push(token);
  }

  const cfg = flags.get('config-dir');
  return { positional, flags, configDir: typeof cfg === 'string' ? cfg : undefined };
}

/** flag 是否存在且不为 false */
export const has = (a: Args, k: string): boolean => a.flags.has(k) && a.flags.get(k) !== false;

/** 取字符串型 flag（非字符串视为未提供） */
export function str(a: Args, k: string): string | undefined {
  const v = a.flags.get(k);
  return typeof v === 'string' ? v : undefined;
}
