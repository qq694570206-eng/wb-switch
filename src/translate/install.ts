/**
 * 转换器的实际注册（把所有已实现的转换接进注册表）。
 *
 * 单独一个文件的原因：注册是「副作用」，谁 import 谁生效。
 * 放在 registry.ts 里会造成循环依赖（registry ← converters ← registry）。
 * 这里只 import 转换实现，不 import 编排代码。
 *
 * 加新转换只需：
 *   1. 在 converters/ 下写转换函数（纯函数 + 可选的 streamer）
 *   2. 在本文件 registerTranslator 一条
 * 不需要改 server.ts、不需要改 plan.ts、不需要改规则表结构。
 */

import { registerTranslator, type StreamTranslator } from './registry.js';
import { responsesToChat, chatToResponses, sseEvent, ChatToResponsesStreamer } from '../gateway/responses.js';
import {
  anthropicRequestToChat,
  anthropicResponseToChat,
  chatToAnthropic,
  chatToAnthropicResponse,
  chatChunkToAnthropicEvent,
  createChatToAnthropicState,
  AnthropicToChatStreamer,
  anthropicDeltaText,
} from './converters/anthropic.js';

// ─────────────────────── responses ↔ chat ───────────────────────

/** chat SSE chunk → responses 事件（复用 ChatToResponsesStreamer） */
class ChatToResponsesStreamAdapter implements StreamTranslator {
  private streamer: ChatToResponsesStreamer;
  constructor(private modelName: string) {
    this.streamer = new ChatToResponsesStreamer(modelName);
  }
  push(event: Record<string, unknown>, _model: string): string {
    return this.streamer.feed(event);
  }
  finish(): string {
    // ChatToResponsesStreamer 在收到 finish_reason 时已自行收尾；
    // 这里补一个完成事件，防止上游没给 finish_reason 就断了
    return sseEvent({ type: 'response.completed', response: { id: `resp_${Date.now().toString(36)}`, status: 'completed' } });
  }
  fromWholeResponse(body: Record<string, unknown>): string {
    // 上游无视 stream 回整包：把整包当作一个 chunk 喂进去，由 streamer 展开
    const choices = Array.isArray(body.choices) ? (body.choices as Record<string, unknown>[]) : [];
    const first = choices[0] ?? {};
    const msg = (first.message ?? {}) as Record<string, unknown>;
    return (
      this.streamer.feed({
        choices: [{ index: 0, delta: { content: typeof msg.content === 'string' ? msg.content : '' } }],
      }) +
      this.streamer.feed({ choices: [{ index: 0, delta: {}, finish_reason: String(first.finish_reason ?? 'stop') }] })
    );
  }
}

/** responses SSE 事件 → chat chunk */
class ResponsesToChatStreamAdapter implements StreamTranslator {
  push(event: Record<string, unknown>, model: string): string {
    const type = String(event.type ?? '');
    // responses 的文本增量事件 → chat 的 delta.content
    if (type === 'response.output_text.delta') {
      const text = String(event.delta ?? '');
      if (!text) return '';
      return chatChunk(model, { content: text }, null);
    }
    // 工具调用增量
    if (type === 'response.function_call_arguments.delta') {
      return chatChunk(model, { tool_calls: [{ index: 0, function: { arguments: String(event.delta ?? '') } }] }, null);
    }
    if (type === 'response.completed') {
      return chatChunk(model, {}, 'stop');
    }
    return '';
  }
  finish(): string {
    return 'data: [DONE]\n\n';
  }
  fromWholeResponse(body: Record<string, unknown>, model: string): string {
    const out = Array.isArray(body.output) ? (body.output as Record<string, unknown>[]) : [];
    let text = '';
    for (const item of out) {
      if (String(item.type ?? '') !== 'message') continue;
      const content = Array.isArray(item.content) ? (item.content as Record<string, unknown>[]) : [];
      for (const c of content) {
        if (String(c.type ?? '') === 'output_text') text += String(c.text ?? '');
      }
    }
    return chatChunk(model, { role: 'assistant', content: text }, null) + chatChunk(model, {}, 'stop');
  }
}

function chatChunk(model: string, delta: Record<string, unknown>, finish: string | null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-stream',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

// ─────────────────────── chat ↔ anthropic ───────────────────────

/** chat chunk → anthropic SSE（复用 chatChunkToAnthropicEvent） */
class ChatToAnthropicStreamAdapter implements StreamTranslator {
  private st = createChatToAnthropicState();
  constructor(private modelName: string) {}
  push(event: Record<string, unknown>, model: string): string {
    return chatChunkToAnthropicEvent(event, model, this.st);
  }
  finish(): string {
    return 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  }
  fromWholeResponse(body: Record<string, unknown>, model: string): string {
    // 整包 chat 响应 → 当作一个带 finish 的 chunk 走同一套逻辑
    const choices = Array.isArray(body.choices) ? (body.choices as Record<string, unknown>[]) : [];
    const first = choices[0] ?? {};
    const msg = (first.message ?? {}) as Record<string, unknown>;
    return (
      this.push({ choices: [{ delta: { content: typeof msg.content === 'string' ? msg.content : '' } }] }, model) +
      this.push({ choices: [{ delta: {}, finish_reason: String(first.finish_reason ?? 'stop') }] }, model)
    );
  }
}

/** anthropic SSE → chat chunk（复用 AnthropicToChatStreamer） */
class AnthropicToChatStreamAdapter implements StreamTranslator {
  private streamer = new AnthropicToChatStreamer();
  push(event: Record<string, unknown>, model: string): string {
    const chunks = this.streamer.push(event, model);
    return chunks.map((c) => `data: ${c}\n\n`).join('');
  }
  finish(): string {
    return 'data: [DONE]\n\n';
  }
  fromWholeResponse(body: Record<string, unknown>, model: string): string {
    // 整包 anthropic 响应 → 拆成 message_start + delta 序列
    const content = Array.isArray(body.content) ? (body.content as Record<string, unknown>[]) : [];
    let out = '';
    for (const block of content) {
      if (String(block.type ?? '') === 'text') {
        out += this.push(
          { type: 'content_block_delta', delta: { type: 'text_delta', text: String(block.text ?? '') } },
          model,
        );
      }
    }
    out += this.push({ type: 'message_delta', delta: { stop_reason: String(body.stop_reason ?? 'end_turn') } }, model);
    return out;
  }
}

// ─────────────────────── 注册 ───────────────────────

/** 幂等注册（重复调用不会重复添加） */
/**
 * 注册表的方向约定（所有条目必须一致，否则回程会转出空对象且不报错）：
 *
 *   `from` = 客户端（请求的起点）
 *   `to`   = 上游（请求的终点）
 *   convertRequest  : from → to
 *   convertResponse : to → from
 *   createStreamer  : 把 to 的 SSE 增量转成 from 的 SSE 文本
 *
 * 编排侧（server.convertRequestOnce）按 `hops[i] → hops[i+1]` 逐跳调 convertRequest，
 * 所以 from/to 天然是「客户端侧 / 上游侧」，回程必须取反方向。
 *
 * 历史上 anthropic 这两条的 convertResponse/streamer 是**互换了方向**的
 * （请求方向对、回程方向反）。在 chat 客户端也参与协议协商之前没人消费回程，
 * 所以一直没暴露；v2.6 放开后会直接转出格式不对的响应体，故在此修正。
 */
export function installBuiltinTranslators(): void {
  registerTranslator({
    from: 'responses',
    to: 'chat',
    convertRequest: (body) => {
      const r = responsesToChat(body);
      return { payload: r.payload, stream: r.stream };
    },
    convertResponse: (body, model) => chatToResponses(body, model),
    createStreamer: () => new ChatToResponsesStreamAdapter(''),
    note: 'Codex 流量打到 chat 上游',
  });

  registerTranslator({
    from: 'chat',
    to: 'responses',
    convertRequest: (body) => {
      // chat → responses：字段映射（messages → input 等）
      const messages = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
      const input = messages
        .map((m) => {
          const role = String(m.role ?? 'user');
          const text = typeof m.content === 'string' ? m.content : '';
          return `${role}: ${text}`;
        })
        .join('\n');
      return {
        payload: {
          model: String(body.model ?? ''),
          input,
          ...(typeof body.max_tokens === 'number' ? { max_output_tokens: body.max_tokens } : {}),
          ...(body.stream === true ? { stream: true } : {}),
        },
        stream: body.stream === true,
      };
    },
    convertResponse: (body, model) => {
      // responses → chat（非流式）
      const out = Array.isArray(body.output) ? (body.output as Record<string, unknown>[]) : [];
      let text = '';
      for (const item of out) {
        if (String(item.type ?? '') !== 'message') continue;
        const content = Array.isArray(item.content) ? (item.content as Record<string, unknown>[]) : [];
        for (const c of content) if (String(c.type ?? '') === 'output_text') text += String(c.text ?? '');
      }
      return {
        id: String(body.id ?? `chatcmpl-${Date.now().toString(36)}`),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      };
    },
    createStreamer: () => new ResponsesToChatStreamAdapter(),
    note: 'chat 客户端打到 responses 上游',
  });

  registerTranslator({
    from: 'anthropic',
    to: 'chat',
    convertRequest: (body, model) => {
      const r = anthropicRequestToChat(body, model);
      return { payload: r.payload, stream: r.stream };
    },
    // 客户端 anthropic / 上游 chat：回程是 chat → anthropic
    convertResponse: (body, model) => chatToAnthropicResponse(body, model),
    createStreamer: () => new ChatToAnthropicStreamAdapter(''),
    note: 'Claude 客户端打到 chat 源',
  });

  registerTranslator({
    from: 'chat',
    to: 'anthropic',
    convertRequest: (body) => {
      const r = chatToAnthropic(body);
      return { payload: r.payload, stream: r.stream, headers: r.headers };
    },
    // 客户端 chat / 上游 anthropic：回程是 anthropic → chat
    convertResponse: (body, model) => anthropicResponseToChat(body, model),
    createStreamer: () => new AnthropicToChatStreamAdapter(),
    note: 'chat 客户端打到 Anthropic 源',
  });
}

// 模块加载即注册（副作用）；重复 import 由 ESM 缓存保证只跑一次
installBuiltinTranslators();
