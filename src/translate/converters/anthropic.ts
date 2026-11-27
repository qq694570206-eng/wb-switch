/**
 * OpenAI Chat ↔ Anthropic Messages 双向转换。
 *
 * 这是「转换层」的第一个**新增**转换器，用来验证架构的可扩展性：
 * 只需实现纯函数，注册到 rules 表就能用，不碰模型组、不碰调度。
 *
 * 关键差异（转换必须处理的映射）：
 *   | 概念 | OpenAI Chat | Anthropic Messages |
 *   |------|-------------|--------------------|
 *   | 系统提示 | messages[0] role=system | 顶层 system 字段 |
 *   | 单条文本 | content: string | content: [{type:'text',text}] |
 *   | 图片 | content[].type=image_url | content[].type=image, source.base64 |
 *   | 工具定义 | tools[].function.{name,parameters} | tools[].{name,input_schema} |
 *   | 工具调用 | message.tool_calls[] | content[].type=tool_use |
 *   | 工具结果 | role=tool, tool_call_id | content[].type=tool_result |
 *   | 停止原因 | finish_reason: stop/length/tool_calls | stop_reason: end_turn/max_tokens/tool_use |
 *   | 用量 | usage.{prompt,completion}_tokens | usage.{input,output}_tokens |
 *
 * 本模块是**纯函数**：不读文件、不查规则、不感知源。
 */

const ANTHROPIC_VERSION = '2023-06-01';

export interface ChatToAnthropicResult {
  payload: Record<string, unknown>;
  stream: boolean;
  /** 额外需要的请求头（anthropic 特有的版本头） */
  headers: Record<string, string>;
}

/**
 * Chat 请求 → Anthropic Messages 请求。
 *
 * system 从 messages 里抽出来放顶层；其余消息保持顺序。
 * 图片走 base64（anthropic 不支持 image_url 直链，需要下载后转 base64，
 * 这里对 data: URL 直接解，http(s) 直链保守地降级为文本说明）。
 */
export function chatToAnthropic(chat: Record<string, unknown>): ChatToAnthropicResult {
  const messages = Array.isArray(chat.messages) ? (chat.messages as Record<string, unknown>[]) : [];
  const systemParts: string[] = [];
  const out: Record<string, unknown>[] = [];

  for (const m of messages) {
    const role = String(m.role ?? 'user');
    if (role === 'system' || role === 'developer') {
      const text = contentToText(m.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'tool') {
      // OpenAI 的 tool 结果 → anthropic 的 tool_result block（挂在 user 消息下）
      out.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: String(m.tool_call_id ?? ''),
            content: contentToText(m.content),
          },
        ],
      });
      continue;
    }
    const blocks = contentToAnthropicBlocks(m.content);
    // anthropic 要求 assistant 的 tool_calls 以 tool_use block 表达
    if (role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Record<string, unknown>[]) {
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        let input: unknown = {};
        try {
          input = JSON.parse(String(fn.arguments ?? '{}'));
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: String(tc.id ?? ''), name: String(fn.name ?? ''), input });
      }
    }
    out.push({ role: role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }

  const payload: Record<string, unknown> = {
    model: String(chat.model ?? ''),
    max_tokens: numOr(chat.max_completion_tokens, numOr(chat.max_tokens, 4096)),
    messages: out,
  };
  if (systemParts.length) payload.system = systemParts.join('\n\n');
  if (typeof chat.temperature === 'number') payload.temperature = chat.temperature;
  if (typeof chat.top_p === 'number') payload.top_p = chat.top_p;
  if (chat.stream === true) payload.stream = true;

  // 工具定义
  if (Array.isArray(chat.tools)) {
    const tools: Record<string, unknown>[] = [];
    for (const t of chat.tools as Record<string, unknown>[]) {
      const fn = (t.function ?? t) as Record<string, unknown>;
      const name = String(fn.name ?? '');
      if (!name) continue;
      tools.push({
        name,
        description: String(fn.description ?? ''),
        input_schema: fn.parameters ?? { type: 'object', properties: {} },
      });
    }
    if (tools.length) payload.tools = tools;
  }

  return { payload, stream: chat.stream === true, headers: { 'anthropic-version': ANTHROPIC_VERSION } };
}

/** Anthropic Messages **响应** → Chat 响应（非流式） */
export function anthropicResponseToChat(anth: Record<string, unknown>, model: string): Record<string, unknown> {
  const content = Array.isArray(anth.content) ? (anth.content as Record<string, unknown>[]) : [];
  let text = '';
  const toolCalls: Record<string, unknown>[] = [];

  for (const block of content) {
    const type = String(block.type ?? '');
    if (type === 'text') {
      text += String(block.text ?? '');
    } else if (type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? ''),
        type: 'function',
        function: { name: String(block.name ?? ''), arguments: JSON.stringify(block.input ?? {}) },
      });
    }
    // thinking / redacted_thinking 等块在 chat 协议里没有对应物，丢弃
  }

  const message: Record<string, unknown> = { role: 'assistant', content: text };
  if (toolCalls.length) message.tool_calls = toolCalls;

  const usage = (anth.usage ?? {}) as Record<string, unknown>;
  const stop = String(anth.stop_reason ?? '');
  return {
    id: String(anth.id ?? `chatcmpl-${Date.now().toString(36)}`),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapStopReason(stop),
      },
    ],
    usage: {
      prompt_tokens: numOr(usage.input_tokens, 0),
      completion_tokens: numOr(usage.output_tokens, 0),
      total_tokens: numOr(usage.input_tokens, 0) + numOr(usage.output_tokens, 0),
    },
  };
}

function mapStopReason(s: string): string {
  if (s === 'tool_use') return 'tool_calls';
  if (s === 'end_turn' || s === 'stop_sequence') return 'stop';
  if (s === 'max_tokens') return 'length';
  return s || 'stop';
}

/** 任意 content（string / 块数组）→ 纯文本 */
function contentToText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  const out: string[] = [];
  for (const part of c as Record<string, unknown>[]) {
    if (typeof part?.text === 'string') out.push(part.text);
  }
  return out.join('\n');
}

/**
 * OpenAI content → Anthropic content blocks。
 *
 * 图片：data: URL 直接解成 base64；http(s) 直链无法在纯函数里下载，
 * 降级成一段文字说明（明确告知用户，而不是静默丢图）。
 */
function contentToAnthropicBlocks(c: unknown): Record<string, unknown>[] {
  if (typeof c === 'string') return c ? [{ type: 'text', text: c }] : [];
  if (!Array.isArray(c)) return [];
  const out: Record<string, unknown>[] = [];
  for (const part of c as Record<string, unknown>[]) {
    const type = String(part?.type ?? '');
    if (type === 'text') {
      out.push({ type: 'text', text: String(part.text ?? '') });
      continue;
    }
    if (type === 'image_url') {
      const url = String((part.image_url as Record<string, unknown>)?.url ?? part.image_url ?? '');
      const m = /^data:([^;]+);base64,(.*)$/.exec(url);
      if (m) {
        out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      } else if (url) {
        // 直链：anthropic 只接受 base64 或 url source（新版支持 url），先按 url 试
        out.push({ type: 'image', source: { type: 'url', url } });
      }
      continue;
    }
  }
  return out;
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

// ─────────────────────── 反向：anthropic 请求 → chat 请求 ───────────────────────

/**
 * Anthropic Messages **请求** → Chat 请求。
 *
 * 用于「Claude 客户端 + 只支持 chat 的上游」：
 *   system 顶层字段 → messages[0] role=system
 *   content blocks → chat content（text 合并 / image 转 image_url / tool_use → tool_calls）
 *   tool_result block → role=tool 消息
 */
export function anthropicRequestToChat(anth: Record<string, unknown>, model: string): {
  payload: Record<string, unknown>;
  stream: boolean;
} {
  const out: Record<string, unknown>[] = [];
  const system = anth.system;
  if (typeof system === 'string' && system) {
    out.push({ role: 'system', content: system });
  } else if (Array.isArray(system)) {
    const text = system
      .map((b) => (typeof (b as Record<string, unknown>)?.text === 'string' ? String((b as Record<string, unknown>).text) : ''))
      .filter(Boolean)
      .join('\n\n');
    if (text) out.push({ role: 'system', content: text });
  }

  const msgs = Array.isArray(anth.messages) ? (anth.messages as Record<string, unknown>[]) : [];
  for (const m of msgs) {
    const role = String(m.role ?? 'user');
    const blocks = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : null;

    // 纯字符串 content：直接映射
    if (!blocks) {
      out.push({ role, content: typeof m.content === 'string' ? m.content : '' });
      continue;
    }

    // tool_result 要拆成独立的 role=tool 消息（chat 协议的规定）
    const toolResults = blocks.filter((b) => String(b.type ?? '') === 'tool_result');
    for (const tr of toolResults) {
      out.push({
        role: 'tool',
        tool_call_id: String(tr.tool_use_id ?? ''),
        content: anthropicToolResultText(tr.content),
      });
    }

    // 其余块合并成一条消息
    const parts: Record<string, unknown>[] = [];
    const toolCalls: Record<string, unknown>[] = [];
    let textOnly = '';
    let hasNonText = false;

    for (const b of blocks) {
      const type = String(b.type ?? '');
      if (type === 'text') {
        textOnly += String(b.text ?? '');
        parts.push({ type: 'text', text: String(b.text ?? '') });
      } else if (type === 'image') {
        hasNonText = true;
        const src = (b.source ?? {}) as Record<string, unknown>;
        if (String(src.type ?? '') === 'base64') {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${String(src.media_type ?? 'image/png')};base64,${String(src.data ?? '')}` },
          });
        } else if (String(src.type ?? '') === 'url' && src.url) {
          parts.push({ type: 'image_url', image_url: { url: String(src.url) } });
        }
      } else if (type === 'tool_use') {
        hasNonText = true;
        toolCalls.push({
          id: String(b.id ?? ''),
          type: 'function',
          function: { name: String(b.name ?? ''), arguments: JSON.stringify(b.input ?? {}) },
        });
      }
      // thinking 等块丢弃（chat 无对应）
    }

    if (toolResults.length && parts.length === 0 && toolCalls.length === 0) continue;

    const msg: Record<string, unknown> = {
      role,
      content: hasNonText ? parts : textOnly,
    };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    out.push(msg);
  }

  const payload: Record<string, unknown> = {
    model,
    messages: out,
    max_tokens: numOr(anth.max_tokens, 4096),
  };
  if (typeof anth.temperature === 'number') payload.temperature = anth.temperature;
  if (typeof anth.top_p === 'number') payload.top_p = anth.top_p;
  if (anth.stream === true) payload.stream = true;

  // 工具定义（anthropic input_schema → chat parameters）
  if (Array.isArray(anth.tools)) {
    const tools: Record<string, unknown>[] = [];
    for (const t of anth.tools as Record<string, unknown>[]) {
      const name = String(t.name ?? '');
      if (!name) continue;
      tools.push({
        type: 'function',
        function: {
          name,
          description: String(t.description ?? ''),
          parameters: t.input_schema ?? { type: 'object', properties: {} },
        },
      });
    }
    if (tools.length) payload.tools = tools;
  }

  return { payload, stream: anth.stream === true };
}

/** anthropic tool_result 的 content 可能是 string 或 blocks */
function anthropicToolResultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return (c as Record<string, unknown>[])
    .map((b) => (typeof b?.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

/** Chat 响应 → Anthropic Messages 响应（非流式） */
export function chatToAnthropicResponse(chat: Record<string, unknown>, model: string): Record<string, unknown> {
  const choices = Array.isArray(chat.choices) ? (chat.choices as Record<string, unknown>[]) : [];
  const first = choices[0] ?? {};
  const message = (first.message ?? {}) as Record<string, unknown>;
  const content: Record<string, unknown>[] = [];

  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
  if (reasoning) {
    // chat 的 reasoning_content → anthropic 的 thinking block
    content.push({ type: 'thinking', thinking: reasoning, signature: '' });
  }
  const text = typeof message.content === 'string' ? message.content : '';
  if (text) content.push({ type: 'text', text });

  const toolCalls = Array.isArray(message.tool_calls) ? (message.tool_calls as Record<string, unknown>[]) : [];
  for (const tc of toolCalls) {
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    let input: unknown = {};
    try {
      input = JSON.parse(String(fn.arguments ?? '{}'));
    } catch {
      input = {};
    }
    content.push({ type: 'tool_use', id: String(tc.id ?? ''), name: String(fn.name ?? ''), input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  const usage = (chat.usage ?? {}) as Record<string, unknown>;
  const finish = String(first.finish_reason ?? '');
  return {
    id: String(chat.id ?? `msg_${Date.now().toString(36)}`),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: mapFinishToStopReason(finish),
    stop_sequence: null,
    usage: {
      input_tokens: numOr(usage.prompt_tokens, 0),
      output_tokens: numOr(usage.completion_tokens, 0),
    },
  };
}

function mapFinishToStopReason(f: string): string {
  if (f === 'tool_calls') return 'tool_use';
  if (f === 'length') return 'max_tokens';
  if (f === 'stop' || f === '') return 'end_turn';
  return 'end_turn';
}

/**
 * Chat 流式 chunk → Anthropic SSE 事件（字符串，已含 event:/data: 行）。
 *
 * @param state 每个响应流创建一个（见 createChatToAnthropicState），
 *              用于「message_start 只发一次」与 block 序号。多请求之间不能共用。
 */
export function createChatToAnthropicState(): { started: boolean; blockIndex: number } {
  return { started: false, blockIndex: 0 };
}

export function chatChunkToAnthropicEvent(
  chunk: Record<string, unknown>,
  model: string,
  state: { started: boolean; blockIndex: number } = createChatToAnthropicState(),
): string {
  const st = state;
  const choices = Array.isArray(chunk.choices) ? (chunk.choices as Record<string, unknown>[]) : [];
  const c0 = choices[0] ?? {};
  const delta = (c0.delta ?? {}) as Record<string, unknown>;
  let out = '';

  if (!st.started) {
    st.started = true;
    out +=
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: String(chunk.id ?? `msg_${Date.now().toString(36)}`),
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })}\n\n`;
    out += `event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: st.blockIndex,
      content_block: { type: 'text', text: '' },
    })}\n\n`;
    out += `event: ping\ndata: {"type":"ping"}\n\n`;
  }

  const text = typeof delta.content === 'string' ? delta.content : '';
  if (text) {
    out += `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: st.blockIndex,
      delta: { type: 'text_delta', text },
    })}\n\n`;
  }

  // 工具调用增量
  const toolCalls = Array.isArray(delta.tool_calls) ? (delta.tool_calls as Record<string, unknown>[]) : [];
  for (const tc of toolCalls) {
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    if (fn.name) {
      out += `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: st.blockIndex,
        delta: { type: 'input_json_delta', partial_json: '' },
      })}\n\n`;
    }
    if (fn.arguments) {
      out += `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: st.blockIndex,
        delta: { type: 'input_json_delta', partial_json: String(fn.arguments) },
      })}\n\n`;
    }
  }

  const finish = c0.finish_reason;
  if (typeof finish === 'string' && finish) {
    out += `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: st.blockIndex })}\n\n`;
    out += `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: mapFinishToStopReason(finish), stop_sequence: null },
      usage: { output_tokens: 0 },
    })}\n\n`;
  }
  return out;
}

// ─────────────────────────── 流式 ───────────────────────────

/** Anthropic SSE 事件名 → 该事件是否承载文本增量 */
export function anthropicDeltaText(event: Record<string, unknown>): string | null {
  if (String(event.type ?? '') !== 'content_block_delta') return null;
  const delta = (event.delta ?? {}) as Record<string, unknown>;
  if (String(delta.type ?? '') === 'text_delta') return String(delta.text ?? '');
  return null;
}

/**
 * Anthropic 流式 → Chat 流式（SSE 数据行）。
 *
 * 有状态：需要记录是否已发过首个 chunk（chat 流首包要带 role）。
 */
export class AnthropicToChatStreamer {
  private started = false;

  /** 处理一个 anthropic 事件，返回要写给客户端的 chat SSE 数据（不含 'data: ' 前缀） */
  push(event: Record<string, unknown>, model: string): string[] {
    const type = String(event.type ?? '');
    const out: string[] = [];

    if (type === 'message_start') {
      this.started = true;
      out.push(this.chunk(model, { role: 'assistant', content: '' }, null));
      return out;
    }
    const text = anthropicDeltaText(event);
    if (text !== null && text !== '') {
      out.push(this.chunk(model, { content: text }, null));
      return out;
    }
    if (type === 'message_delta') {
      const d = (event.delta ?? {}) as Record<string, unknown>;
      const stop = d.stop_reason;
      if (typeof stop === 'string' && stop) {
        out.push(this.chunk(model, {}, mapStopReason(stop)));
      }
      return out;
    }
    if (type === 'content_block_start') {
      const block = (event.content_block ?? {}) as Record<string, unknown>;
      if (String(block.type ?? '') === 'tool_use') {
        out.push(
          this.chunk(
            model,
            {
              tool_calls: [
                {
                  index: 0,
                  id: String(block.id ?? ''),
                  type: 'function',
                  function: { name: String(block.name ?? ''), arguments: '' },
                },
              ],
            },
            null,
          ),
        );
      }
      return out;
    }
    if (type === 'content_block_delta') {
      const delta = (event.delta ?? {}) as Record<string, unknown>;
      if (String(delta.type ?? '') === 'input_json_delta') {
        out.push(
          this.chunk(
            model,
            { tool_calls: [{ index: 0, function: { arguments: String(delta.partial_json ?? '') } }] },
            null,
          ),
        );
      }
      return out;
    }
    // message_stop / ping / error 等：chat 侧用 [DONE] 收尾，由调用方处理
    return out;
  }

  private chunk(model: string, delta: Record<string, unknown>, finish: string | null): string {
    return JSON.stringify({
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  }
}
