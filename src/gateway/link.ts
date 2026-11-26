/**
 * 网关地址与入口条目的唯一来源（收口 P0-4 / P2-4）。
 *
 * 历史问题：
 *   - `createTargets` 与 `CodexTarget` 各自硬编码 7533，而 WorkBuddy 侧走
 *     routes.json 的 port。用户把 routes.json 改成 7600 后，Codex 的
 *     config.toml 仍写 127.0.0.1:7533 —— 改端口即 Codex 全挂，且只在
 *     Codex 侧炸，排查成本高。
 *   - `http://127.0.0.1:${port}/v1/chat/completions` 这一串常量出现在
 *     appender / combo / routes / service / gateway cli 共 5 处，
 *     vendor `wb-combo` / `wb-gateway`、apiKey `wb-gateway` 散落 6 处。
 *
 * 本模块是这些值的**唯一出口**：端口从路由表读，地址由端口拼，条目由函数造。
 */

import type { ModelEntry } from '../types.js';
import { DEFAULT_GATEWAY_PORT } from './routes.js';

/** 网关本地 base url（不含 /v1） */
export function gatewayBase(port: number = DEFAULT_GATEWAY_PORT): string {
  return `http://127.0.0.1:${port}`;
}

/** 网关的 OpenAI 兼容 base url（Codex 等写进 config 用，含 /v1） */
export function gatewayBaseV1(port: number = DEFAULT_GATEWAY_PORT): string {
  return `${gatewayBase(port)}/v1`;
}

/** chat 端点完整地址（models.json 里 url 字段用） */
export function gatewayChatUrl(port: number = DEFAULT_GATEWAY_PORT): string {
  return `${gatewayBase(port)}/v1/chat/completions`;
}

/** 指向网关的模型条目 vendor（组合 / 网关别名两类） */
export const VENDOR_COMBO = 'wb-combo';
export const VENDOR_GATEWAY = 'wb-gateway';

/** 指向网关的条目统一用这个占位 key（网关本身不校验鉴权） */
export const GATEWAY_API_KEY = 'wb-gateway';

export interface GatewayEntryOptions {
  /** 组合条目（vendor=wb-combo，可被旧版迁移逻辑识别并清理） */
  combo?: boolean;
  /** 是否支持工具调用 */
  supportsToolCall?: boolean;
  /** 是否支持图片输入 */
  supportsImages?: boolean;
  /** 是否支持思考强度 */
  supportsReasoning?: boolean;
}

/**
 * 构造一条「指向本地网关」的模型条目。
 *
 * 组合与网关别名（bind）的条目结构完全一致，差别只在 vendor；
 * 历史上这两处各写了一份 9 行相同的字面量，改协议路径时要改两处。
 */
export function gatewayEntry(
  alias: string,
  port: number = DEFAULT_GATEWAY_PORT,
  options: GatewayEntryOptions = {},
): ModelEntry {
  return {
    id: alias,
    name: alias,
    vendor: options.combo ? VENDOR_COMBO : VENDOR_GATEWAY,
    url: gatewayChatUrl(port),
    apiKey: GATEWAY_API_KEY,
    supportsToolCall: options.supportsToolCall ?? true,
    supportsImages: options.supportsImages ?? false,
    supportsReasoning: options.supportsReasoning ?? false,
    useCustomProtocol: false,
  };
}
