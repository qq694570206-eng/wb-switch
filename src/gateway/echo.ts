/**
 * 响应「模型名回显」改写。
 *
 * 背景：客户端（WorkBuddy 桌面端 / Codex）会把响应体里的 `model` 字段当成
 * 「本次回答是哪个模型产生的」显示在消息下方。网关转发时会把请求体里的
 * `model` 换成后端真实模型名（`forwardOnce` 里 `parsed.model = backend.model`），
 * 上游遂如实回显——于是：
 *
 *   选了组合 / 别名 z-st，路由后端是 z-sensenova-6.8-flash-lite
 *   → 界面上显示 "z-sensenova-6.8-flash-lite"
 *   → 回退到另一个后端时又变成 "deepseek-v.1-flash"
 *
 * 用户视角这就是「模型被偷偷换了」。正确语义是：**客户端只应看到自己请求的
 * 那个名字（alias）**，实际命中的后端属于诊断信息，走 `x-wb-gateway` 响应头
 * 和日志，不进响应体。
 *
 * 因此这里只做一件事：把响应 JSON / SSE 事件里的 `model` 改写成 alias。
 * 仅在 `alias !== backend.model` 时才启用（直连同名模型时保持零改写的纯透传）。
 */

/**
 * 改写一段 JSON 文本里的 `model` 字段。
 * 解析失败、非对象、或本来就没有 model 字段时，原样返回（绝不吞内容）。
 */
export function rewriteJsonModel(text: string, alias: string): string {
  if (!text || !alias) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
  const obj = parsed as Record<string, unknown>;
  if (!('model' in obj)) return text;
  if (obj.model === alias) return text;
  obj.model = alias;
  return JSON.stringify(obj);
}

/**
 * SSE 流里的 model 改写器。
 *
 * 按「行」而不是按「事件块」处理：上游可能用 \n 或 \r\n 分隔，
 * 事件块之间是空行，只要逐行改写 `data:` 行即可，帧结构完全不动。
 * 跨 chunk 被切断的行留在内部缓冲，下次 push 再处理——
 * 这一点必须做对：真实上游经常把一个 JSON 事件切成两三个 TCP 包。
 */
export class SseModelRewriter {
  private buf = '';

  constructor(private readonly alias: string) {}

  /** 喂入一段（已解码为字符串的）数据，返回可以立即写回的片段 */
  push(chunk: string): string {
    if (!chunk) return '';
    this.buf += chunk;
    let out = '';
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      out += this.rewriteLine(line) + '\n';
      nl = this.buf.indexOf('\n');
    }
    return out;
  }

  /** 流结束时把残余的半行吐出来 */
  flush(): string {
    const rest = this.buf;
    this.buf = '';
    return rest ? this.rewriteLine(rest) : '';
  }

  private rewriteLine(line: string): string {
    // 保留 CRLF 里的 \r，避免改动上游的换行风格
    const hasCr = line.endsWith('\r');
    const body = hasCr ? line.slice(0, -1) : line;
    const m = /^(\s*data:\s*)(.*)$/.exec(body);
    if (!m) return line;
    const payload = m[2]!.trim();
    if (!payload || payload === '[DONE]') return line;
    const rewritten = rewriteJsonModel(payload, this.alias);
    // 没变就逐字返回原行（连多余空白都不动）
    if (rewritten === payload) return line;
    return `${m[1]}${rewritten}${hasCr ? '\r' : ''}`;
  }
}
