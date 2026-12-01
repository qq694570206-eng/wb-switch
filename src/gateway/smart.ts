/**
 * 智能路由决策引擎。
 *
 * 输入是一次请求（body + 组合路由 + 路由表），输出是「这次该打哪条路由」。
 * 决策分三段，**越靠前越省钱、越靠后越聪明**：
 *
 *   ① 显式条件（when）  零成本，纯文本/结构判断
 *   ② 前置分类模型      一次小模型往返（可配超时），处理语义模糊
 *   ③ 兜底              defaultTarget → 第一个成员 → 原顺序链
 *
 * 为什么先跑显式条件：用户写了「含"画图"就进图片模型」，就没必要为了确认
 * 这件事再花一次模型调用。反过来，只在规则判不了时才调分类器，
 * 才能让智能模式在成本和延迟上站得住。
 *
 * 本文件刻意不含任何 HTTP/IO：分类器通过 `ClassifierInvoker` 注入，
 * 这样纯逻辑可以被单测直接打，不必起网关。
 */

import type { ComboStrategy, SmartRule, SmartWhen } from '../types.js';
import type { RouteEntry, RouteMember } from './routes.js';

/** 从请求体里提炼出的判断依据（与协议无关的公共部分） */
export interface RequestFacts {
  /** 用户文本（多条 user 消息用换行拼接；不含 system） */
  text: string;
  /** 文本字符数 */
  chars: number;
  /** 消息/输入条目数 */
  messageCount: number;
  /** 是否带图片输入 */
  hasImage: boolean;
  /** 请求是否显式带图片参数（size / n / quality / style …） */
  imageParams: boolean;
  /** 是否声明了工具（tools / functions） */
  hasTools: boolean;
}

type Unknown = Record<string, unknown>;

function textOfContent(content: unknown): { text: string; hasImage: boolean } {
  if (typeof content === 'string') return { text: content, hasImage: false };
  if (!Array.isArray(content)) return { text: '', hasImage: false };
  const texts: string[] = [];
  let hasImage = false;
  for (const part of content as Unknown[]) {
    if (!part || typeof part !== 'object') continue;
    const type = typeof part.type === 'string' ? part.type : '';
    if (typeof part.text === 'string') texts.push(part.text);
    if (type === 'image_url' || type === 'image' || type === 'input_image') hasImage = true;
    // anthropic: { type:'image', source:{...} }
    if (type === 'image' && part.source && typeof part.source === 'object') hasImage = true;
  }
  return { text: texts.join('\n'), hasImage };
}

/**
 * 从请求体提取判断依据。
 *
 * 同时兼容三种形状：chat（messages）、responses（input/instructions）、
 * anthropic（messages + system）。JSON 不合法时返回空事实（不会抛）。
 */
export function extractFacts(body: Buffer | string): RequestFacts {
  let parsed: Unknown;
  try {
    parsed = JSON.parse(typeof body === 'string' ? body : body.toString('utf8')) as Unknown;
  } catch {
    return { text: '', chars: 0, messageCount: 0, hasImage: false, imageParams: false, hasTools: false };
  }

  const texts: string[] = [];
  let hasImage = false;
  let messageCount = 0;

  const messages = Array.isArray(parsed.messages) ? (parsed.messages as Unknown[]) : null;
  if (messages) {
    for (const m of messages) {
      if (!m || typeof m !== 'object') continue;
      messageCount++;
      const role = typeof m.role === 'string' ? m.role : '';
      const got = textOfContent(m.content);
      if (got.hasImage) hasImage = true;
      // 只收用户侧文本：system 提示词往往很长且与任务无关，
      // 混进来会让「关键词命中」出现大量假阳性
      if (role === 'user' && got.text) texts.push(got.text);
    }
  }

  const input = parsed.input;
  if (typeof input === 'string') {
    texts.push(input);
    messageCount = Math.max(messageCount, 1);
  } else if (Array.isArray(input)) {
    messageCount = Math.max(messageCount, input.length);
    for (const item of input as Unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const got = textOfContent(item.content ?? item.text);
      if (got.hasImage) hasImage = true;
      if (got.text) texts.push(got.text);
    }
  }

  if (typeof parsed.prompt === 'string' && texts.length === 0) texts.push(parsed.prompt);

  const text = texts.join('\n').trim();
  const imageParams =
    typeof parsed.size === 'string' ||
    typeof parsed.n === 'number' ||
    typeof parsed.quality === 'string' ||
    typeof parsed.style === 'string' ||
    typeof parsed.response_format === 'string';
  const hasTools =
    (Array.isArray(parsed.tools) && parsed.tools.length > 0) ||
    (Array.isArray(parsed.functions) && parsed.functions.length > 0) ||
    typeof parsed.tool_choice === 'object';

  return { text, chars: text.length, messageCount, hasImage, imageParams, hasTools };
}

/** 一条规则的所有条件是否都成立（空条件视为「无法判定」，由分类器接手） */
function whenMatches(when: SmartWhen, facts: RequestFacts): { ok: boolean; why: string } {
  const reasons: string[] = [];

  if (when.keywords?.length) {
    const lower = facts.text.toLowerCase();
    const hit = when.keywords.find(k => lower.includes(k.toLowerCase()));
    if (!hit) return { ok: false, why: '' };
    reasons.push(`关键词「${hit}」`);
  }

  if (when.pattern) {
    let re: RegExp;
    try {
      re = new RegExp(when.pattern, 'i');
    } catch {
      // 非法正则：这条条件不成立（lint 已经报过，不在这里抛）
      return { ok: false, why: '' };
    }
    const m = facts.text.match(re);
    if (!m) return { ok: false, why: '' };
    reasons.push(`正则 /${when.pattern}/`);
  }

  if (when.hasImage !== undefined && facts.hasImage !== when.hasImage) {
    return { ok: false, why: '' };
  }
  if (when.hasImage !== undefined) reasons.push(when.hasImage ? '含图片输入' : '无图片输入');

  if (when.imageParams !== undefined && facts.imageParams !== when.imageParams) {
    return { ok: false, why: '' };
  }
  if (when.imageParams !== undefined) reasons.push(when.imageParams ? '带图片参数' : '无图片参数');

  if (when.minChars !== undefined && facts.chars < when.minChars) return { ok: false, why: '' };
  if (when.maxChars !== undefined && facts.chars > when.maxChars) return { ok: false, why: '' };
  if (when.minChars !== undefined || when.maxChars !== undefined) {
    reasons.push(`长度 ${facts.chars}`);
  }
  if (when.maxMessages !== undefined && facts.messageCount > when.maxMessages) {
    return { ok: false, why: '' };
  }
  if (when.maxMessages !== undefined) reasons.push(`消息数 ${facts.messageCount}`);

  // 有条件但一条 reason 都没产生 = when 是空对象 → 无法判定
  if (reasons.length === 0) return { ok: false, why: '' };
  return { ok: true, why: reasons.join(' + ') };
}

export interface RuleHit {
  rule: SmartRule;
  reason: string;
}

/**
 * 显式条件匹配：按 priority 升序，**返回第一条全部条件成立的规则**。
 *
 * 没有 when 的规则直接跳过 —— 它是给分类模型准备的标签，
 * 不能因为「没条件」就变成"永远命中"。
 */
export function matchExplicit(rules: readonly SmartRule[], facts: RequestFacts): RuleHit | null {
  for (const rule of rules) {
    if (!rule.when) continue;
    const r = whenMatches(rule.when, facts);
    if (r.ok) return { rule, reason: r.why };
  }
  return null;
}

/** 分类器调用器（由 server 注入；返回原始文本，失败返回 null） */
export type ClassifierInvoker = (args: {
  alias: string;
  system: string;
  user: string;
  timeoutMs: number;
}) => Promise<{ text: string; ms: number } | { error: string }>;

const BASE_SYSTEM = [
  '你是一个请求路由器。你的唯一任务是把用户请求归类到给定标签之一。',
  '只输出一个 JSON 对象，不要任何解释、不要 markdown 代码块。',
  '格式：{"intent":"<标签>","confidence":<0到1的小数>,"reason":"<20字以内理由>"}',
  '标签必须严格来自给定列表；无法判断时选列表里的第一个，并把 confidence 给低值。',
].join('\n');

export function buildClassifyPrompt(
  intents: { intent: string; note?: string }[],
  text: string,
  extra?: string,
): { system: string; user: string } {
  const list = intents
    .map(i => (i.note ? `- ${i.intent}：${i.note}` : `- ${i.intent}`))
    .join('\n');
  const clipped = text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断）` : text;
  const user = [
    '可用标签：',
    list,
    extra ? `\n额外约束：${extra}` : '',
    '\n用户请求：',
    clipped || '（空）',
  ].join('\n');
  return { system: BASE_SYSTEM, user };
}

/**
 * 解析分类模型输出。
 *
 * 三级容错：纯 JSON → ```json 代码块 → 首个 { 到末个 } 的子串。
 * 真实小模型经常带一句"好的，分类结果如下"，直接 JSON.parse 会失败。
 */
export function parseClassifyOutput(
  raw: string,
  allowed: ReadonlySet<string>,
): { intent: string; confidence: number; reason: string } | null {
  const candidates: string[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return null;
  candidates.push(trimmed);

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) candidates.push(fence[1].trim());

  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const c of candidates) {
    let obj: Unknown;
    try {
      obj = JSON.parse(c) as Unknown;
    } catch {
      continue;
    }
    const intent = typeof obj.intent === 'string' ? obj.intent.trim() : '';
    // 大小写不一致很常见（Image_Generation），按小写归一后再对上原始标签
    const matched = [...allowed].find(a => a.toLowerCase() === intent.toLowerCase());
    if (!matched) continue;
    const confidence =
      typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
        ? Math.max(0, Math.min(1, obj.confidence))
        : 0.5;
    const reason = typeof obj.reason === 'string' ? obj.reason.slice(0, 120) : '';
    return { intent: matched, confidence, reason };
  }
  return null;
}

/** 决策结果 */
export interface SmartOutcome {
  /** 本次实际要打的路由（成员目标会是临时构造的 RouteEntry） */
  target: RouteEntry;
  /** 决策来源 */
  by: 'explicit' | 'classifier' | 'default' | 'fallback';
  /** 命中的意图标签（规则模式下为 rule.intent；兜底时为空） */
  intent: string;
  /** 人类可读的理由（写日志 / GUI 试跑展示） */
  reason: string;
  /** 决策耗时（ms） */
  ms: number;
  /** 分类器原始输出（仅调试用，可能很长，落日志时截断） */
  raw?: string;
  // 分类置信度（仅 classifier 来源）
  confidence?: number;
  /**
   * 规则/兜底目标解析失败的原因（如「规则目标 u1.5 已不存在」）。
   * 这类问题**不会让请求失败**，只是悄悄退到兜底模型，
   * 所以必须显式带出来写日志——否则"图片请求却回答了文字"无从追查。
   */
  miss?: string;
}

export interface SmartDecisionInput {
  strategy: ComboStrategy;
  route: RouteEntry;
  facts: RequestFacts;
  routeMap: Map<string, RouteEntry>;
  invoke: ClassifierInvoker;
}

/**
 * 把目标名解析成可执行路由。
 *
 * 解析顺序：组内成员 → 路由表 alias（大小写不敏感）。
 * 组内成员优先，因为智能模式的定义域就是"这个组合里的成员"；
 * 只有在组合里找不到时才跨到外部路由（允许"图片任务转给专用图片组合"）。
 */
export function resolveTargetRoute(
  alias: string,
  kindHint: 'chat' | 'image' | undefined,
  route: RouteEntry,
  routeMap: Map<string, RouteEntry>,
): RouteEntry | null {
  const key = alias.trim();
  if (!key) return null;

  const member: RouteMember | undefined =
    route.members?.find(m => m.alias === key) ??
    route.members?.find(m => m.alias.toLowerCase() === key.toLowerCase());
  if (member) {
    // kindHint（规则里显式声明的任务类型）优先于成员自身类型：
    // 同一个成员被「图片任务」借用时，要按图片端点转发
    return {
      alias: member.alias,
      kind: kindHint ?? member.kind ?? 'chat',
      backends: member.backends,
    };
  }

  const direct = routeMap.get(key);
  if (direct) return direct;
  for (const [name, r] of routeMap) {
    if (name.toLowerCase() === key.toLowerCase()) return r;
  }
  return null;
}

/**
 * 智能决策主流程。
 *
 * 注意 ctx.strategy 里 mode 必须是 smart（调用方判断），这里不再重复校验。
 */
export async function decideSmartRoute(input: SmartDecisionInput): Promise<SmartOutcome> {
  const { strategy, route, facts, routeMap, invoke } = input;
  const smart = strategy.smart;
  const t0 = Date.now();
  const done = (o: Omit<SmartOutcome, 'ms'>): SmartOutcome => ({ ...o, ms: Date.now() - t0 });

  /** 规则/兜底目标解析失败的留痕，最后统一并进 reason 与 miss */
  let miss = '';

  const asFallback = (reason: string): SmartOutcome =>
    done({ target: route, by: 'fallback', intent: '', reason, ...(miss ? { miss } : {}) });

  if (!smart) return asFallback('智能模式缺少配置，退回顺序调度');

  /**
   * ── ① 显式条件 ──
   * 命中即用，不问模型。这是延迟与成本的主要节省点。
   */
  const hit = matchExplicit(smart.rules, facts);
  if (hit) {
    const target = resolveTargetRoute(hit.rule.target, hit.rule.kind, route, routeMap);
    if (target) {
      return done({
        target,
        by: 'explicit',
        intent: hit.rule.intent,
        reason: `${hit.reason} → ${hit.rule.intent}`,
      });
    }
    /**
     * 目标配错（成员被删、路由改名）→ 不放弃这次请求，继续走分类/兜底。
     * 但必须留痕：曾经这里只写了注释说"在理由里留痕"却没真做，
     * 结果 intent=image 的规则指向已改名的 u1.5 时，
     * 图片请求被静默交给兜底的 chat 模型，日志上只看到"走了兜底"。
     */
    miss = `显式规则 ${hit.rule.intent} 的目标 "${hit.rule.target}" 不在路由表中（可能已改名或删除）`;
  }

  /**
   * ── ② 前置分类 ──
   * 只把「有 intent 的规则」当候选标签：分类结果没有对应规则就没意义。
   */
  const ruleIntents = smart.rules.map(r => ({ intent: r.intent, ...(r.note ? { note: r.note } : {}) }));
  if (smart.classifier && ruleIntents.length > 0) {
    const { system, user } = buildClassifyPrompt(ruleIntents, facts.text, smart.prompt);
    const res = await invoke({
      alias: smart.classifier,
      system,
      user,
      timeoutMs: smart.timeoutMs ?? 2000,
    });

    if ('error' in res) {
      return fallbackAfterError(smart.onError, route, routeMap, smart.defaultTarget, done, `分类器失败：${res.error}`, undefined, miss);
    }

    const allowed = new Set(ruleIntents.map(i => i.intent));
    const parsed = parseClassifyOutput(res.text, allowed);
    if (!parsed) {
      return fallbackAfterError(
        smart.onError,
        route,
        routeMap,
        smart.defaultTarget,
        done,
        '分类器输出无法解析',
        res.text,
        miss,
      );
    }

    const rule = smart.rules.find(r => r.intent === parsed.intent);
    const target = rule ? resolveTargetRoute(rule.target, rule.kind, route, routeMap) : null;
    if (rule && target) {
      return done({
        target,
        by: 'classifier',
        intent: parsed.intent,
        reason: parsed.reason ? `分类：${parsed.reason}` : `分类：${parsed.intent}`,
        confidence: parsed.confidence,
        raw: res.text,
        ...(miss ? { miss } : {}),
      });
    }
    return fallbackAfterError(
      smart.onError,
      route,
      routeMap,
      smart.defaultTarget,
      done,
      rule
        ? `分类命中「${parsed.intent}」但目标 "${rule.target}" 不在路由表中`
        : `分类命中「${parsed.intent}」但没有对应规则`,
      res.text,
      miss,
    );
  }

  // 没有分类器或没有规则：直接走默认目标
  return fallbackAfterError(
    smart.onError === 'fail' ? 'fail' : 'default',
    route,
    routeMap,
    smart.defaultTarget,
    done,
    smart.classifier ? '没有可用的意图标签' : '未配置分类模型',
    undefined,
    miss,
  );
}

/**
 * 分类失败后的降级链。
 *
 * 顺序很重要：先按用户配的 onError，再无条件退到第一个成员。
 * 「fail」只在用户**明确**要求时抛出，因为一条分类失败就 500
 * 通常比走默认模型更糟 —— 用户要的是回答，不是错误码。
 */
function fallbackAfterError(
  onError: 'default' | 'first' | 'fail' | undefined,
  route: RouteEntry,
  routeMap: Map<string, RouteEntry>,
  defaultTarget: string,
  done: (o: Omit<SmartOutcome, 'ms'>) => SmartOutcome,
  reason: string,
  raw?: string,
  /** 更早的失败留痕（如显式规则目标已不存在），一并带进决策结果 */
  miss?: string,
): SmartOutcome {
  const trail = miss ? { miss } : {};
  if (onError === 'fail') {
    throw new Error(`智能路由失败：${miss ? `${miss}；` : ''}${reason}`);
  }

  if (onError !== 'first' && defaultTarget) {
    const target = resolveTargetRoute(defaultTarget, undefined, route, routeMap);
    if (target) {
      return done({
        target,
        by: 'default',
        intent: '',
        reason: `${reason} → 默认目标 ${defaultTarget}`,
        ...(raw ? { raw } : {}),
        ...trail,
      });
    }
  }

  const first = route.members?.[0];
  if (first) {
    const target = resolveTargetRoute(first.alias, undefined, route, routeMap);
    if (target) {
      return done({
        target,
        by: 'fallback',
        intent: '',
        reason: `${reason} → 第一个成员 ${first.alias}`,
        ...(raw ? { raw } : {}),
        ...trail,
      });
    }
  }

  return done({ target: route, by: 'fallback', intent: '', reason: `${reason} → 顺序调度`, ...trail });
}
