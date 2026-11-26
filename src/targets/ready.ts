/**
 * 目标工具就绪校验（收口 P0-3）。
 *
 * 历史问题：`prepareRoot` / `prepareAppendRoot` 两份逐字重复的实现都按
 * 「WorkBuddy 配置目录」校验，导致只装了 Codex 的用户在 `--target codex` 下
 * 得到「WorkBuddy 配置目录不存在」这种串台报错，甚至直接不可用。
 *
 * 现在每个适配器自己声明「我这个工具要什么才算就绪」，本模块提供
 * 通用工具函数（目录存在 + 可写），错误文案由适配器按 target 名生成。
 */

import fs from 'node:fs';
import { EnvError } from '../errors.js';

/** 目录存在且可写；否则抛出带工具名的错误 */
export function assertDirReady(dir: string, toolName: string, hint?: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new EnvError(
      `${toolName} 配置目录不存在：${dir}`,
      hint ?? `请确认 ${toolName} 已安装并至少运行过一次，或检查路径是否正确。`,
    );
  }
  if (!stat.isDirectory()) {
    throw new EnvError(`${toolName} 配置路径不是目录：${dir}`);
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new EnvError(
      `${toolName} 配置目录不可写：${dir}`,
      '请检查目录权限后再试。',
    );
  }
}

/**
 * 确保某个目录存在且可写（用于本工具自己的数据目录）。
 * 不存在就创建——数据目录归 wb-switch 所有，不像工具配置根那样要求预先存在。
 */
export function ensureDirReady(dir: string, toolName: string): void {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new EnvError(
      `${toolName} 数据目录不可写：${dir}`,
      '请检查目录权限后再试。',
    );
  }
}
