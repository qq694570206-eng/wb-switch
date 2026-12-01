/**
 * 组合策略：归一化与校验。
 *
 * 为什么单独一个文件：
 *   - 组合策略会被三处使用：组合编辑（写）、路由同步（展开）、网关（读）。
 *     三处必须用**同一套**归一化，否则「GUI 里看到的」和「网关执行的」会不一致。
 *   - 归一化必须容忍脏数据：手改 routes.json / 旧版本文件 / 复制粘贴错字段，
 *     都不能把网关带崩 —— 最差退化成顺序调度。
 *
 * 类型定义在 types.ts（避免 combo-strategy ↔ types 的循环依赖）。
 */

import type {
  ComboPolicy,
  ComboStrategy,
  SmartConfig,
  SmartRule,
  SmartWhen,
} from './types.js';

/** 分类超时默认值（ms）：足够一次小模型往返，又不至于把客户端拖到超时 */
export const DEFAULT_CLASSIFY_TIMEOUT_MS = 2_000;
export const MIN_CLASSIFY_TIMEOUT_MS = 200;
export const MAX_CLASSIFY_TIMEOUT_MS = 30_000;
/** 规则缺省优先级：数字小的先匹配 */
export const DEFAULT_RULE_PRIORITY = 100;
/** 规则条数上限（防止误把整份提示词粘进来） */
const MAX_RULES = 64;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function intIn(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.floor(v);
  if (n < min || n > max) return undefined;
  return n;
}

/**
 * 归一化触发条件。
 *
 * 空对象返回 undefined：调用方据此判断「这条规则没有显式条件，只能靠分类模型」。
 * 这条区分很重要——`when: {}` 与 `when: undefined` 语义相同，但后者不会在
 * routes.json 里留下一个看起来"配了其实没配"的坑。
 */
export function normalizeWhen(raw: unknown): SmartWhen | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: SmartWhen = {};

  if (Array.isArray(o.keywords)) {
    const kw: string[] = [];
    const seen = new Set<string>();
    for (const x of o.keywords) {
      if (typeof x !== 'string') continue;
      const k = x.trim();
      if (!k) continue;
      const key = k.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kw.push(k);
    }
    if (kw.length) out.keywords = kw;
  }

  // 正则合法性留给 lint 报，这里保留原样：静默丢弃会让用户以为配置生效了
  const pattern = str(o.pattern);
  if (pattern) out.pattern = pattern;

  if (typeof o.hasImage === 'boolean') out.hasImage = o.hasImage;
  if (typeof o.imageParams === 'boolean') out.imageParams = o.imageParams;
  const minChars = intIn(o.minChars, 0, 10_000_000);
  if (minChars !== undefined) out.minChars = minChars;
  const maxChars = intIn(o.maxChars, 0, 10_000_000);
  if (maxChars !== undefined) out.maxChars = maxChars;
  const maxMessages = intIn(o.maxMessages, 0, 1000);
  if (maxMessages !== undefined) out.maxMessages = maxMessages;

  return Object.keys(out).length ? out : undefined;
}

function normalizeRule(raw: unknown): SmartRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const intent = str(o.intent);
  const target = str(o.target);
  if (!intent || !target) return null;
  const rule: SmartRule = {
    intent,
    target,
    priority: intIn(o.priority, 0, 10_000) ?? DEFAULT_RULE_PRIORITY,
  };
  if (o.kind === 'image' || o.kind === 'chat') rule.kind = o.kind;
  const when = normalizeWhen(o.when);
  if (when) rule.when = when;
  const note = str(o.note);
  if (note) rule.note = note;
  return rule;
}

/** 归一化智能配置；classifier/defaultTarget 缺失时保留空串，交给 lint 报错 */
export function normalizeSmart(raw: unknown): SmartConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const rulesRaw = Array.isArray(o.rules) ? o.rules : [];
  const rules = rulesRaw
    .slice(0, MAX_RULES)
    .map(normalizeRule)
    .filter((r): r is SmartRule => r !== null)
    // 稳定排序：priority 升序，同优先级保持配置顺序（用户按重要性排列时符合直觉）
    .sort((a, b) => (a.priority ?? DEFAULT_RULE_PRIORITY) - (b.priority ?? DEFAULT_RULE_PRIORITY));

  const onError = o.onError === 'first' || o.onError === 'fail' ? o.onError : 'default';
  return {
    classifier: str(o.classifier),
    ...(str(o.prompt) ? { prompt: str(o.prompt) } : {}),
    timeoutMs: intIn(o.timeoutMs, MIN_CLASSIFY_TIMEOUT_MS, MAX_CLASSIFY_TIMEOUT_MS) ?? DEFAULT_CLASSIFY_TIMEOUT_MS,
    onError,
    defaultTarget: str(o.defaultTarget),
    rules,
  };
}

/** 归一化组合级调用参数；全部非法时返回 undefined（等于不覆盖） */
export function normalizePolicy(raw: unknown): ComboPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: ComboPolicy = {};
  if (o.scheduling === 'priority' || o.scheduling === 'round-robin') out.scheduling = o.scheduling;
  const retry = intIn(o.retry, 0, 100);
  if (retry !== undefined) out.retry = retry;
  const rateRetry = intIn(o.rateRetry, 0, 5);
  if (rateRetry !== undefined) out.rateRetry = rateRetry;
  const rateMax = intIn(o.rateRetryMaxWaitMs, 200, 60_000);
  if (rateMax !== undefined) out.rateRetryMaxWaitMs = rateMax;
  const budget = intIn(o.budgetMs, 1_000, 1_800_000);
  if (budget !== undefined) out.budgetMs = budget;
  const connect = intIn(o.connectTimeoutMs, 1_000, 300_000);
  if (connect !== undefined) out.connectTimeoutMs = connect;
  const firstByte = intIn(o.firstByteTimeoutMs, 1_000, 3_600_000);
  if (firstByte !== undefined) out.firstByteTimeoutMs = firstByte;
  if (o.scheduler && typeof o.scheduler === 'object' && !Array.isArray(o.scheduler)) {
    const s = o.scheduler as Record<string, unknown>;
    const sch: NonNullable<ComboPolicy['scheduler']> = {};
    const gs = intIn(s.groupSize, 1, 999);
    if (gs !== undefined) sch.groupSize = gs;
    const gt = intIn(s.groupThreshold, 1, 99);
    if (gt !== undefined) sch.groupThreshold = gt;
    const cd = intIn(s.cooldownMs, 1_000, 86_400_000);
    if (cd !== undefined) sch.cooldownMs = cd;
    if (Object.keys(sch).length) out.scheduler = sch;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 归一化整份策略。
 *
 * 返回 undefined = 「这个组合没有策略」，落盘时字段不出现。
 * 注意：mode=smart 但 classifier 为空时**仍然返回对象**（保留用户已填的规则），
 * 由 lint 报 error 提示补全 —— 静默回落成 sequential 会让人以为智能模式生效了。
 */
export function normalizeStrategy(raw: unknown): ComboStrategy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const mode = o.mode === 'smart' ? 'smart' : 'sequential';
  const smart = normalizeSmart(o.smart);
  const policy = normalizePolicy(o.policy);
  // 顺序模式且什么都没配 → 视为无策略，不写字段（旧数据零差异）
  if (mode === 'sequential' && !policy && !smart) return undefined;
  return {
    mode,
    ...(smart ? { smart } : {}),
    ...(policy ? { policy } : {}),
  };
}

export interface StrategyIssue {
  level: 'error' | 'warn';
  /** 出问题的位置：classifier / defaultTarget / rule:<intent> / policy */
  where: string;
  message: string;
}

export interface StrategyLintContext {
  /** 组内成员别名 */
  memberAliases: string[];
  /** 路由表里可解析的 alias（含本组合自身，用于拒绝自指） */
  routeAliases: string[];
  /** alias → 路由类型，用于校验 kind=image */
  routeKinds?: Map<string, 'chat' | 'image'>;
  /** 组合自身名（规则指向自己会造成递归） */
  comboName?: string;
}

/** 策略静态校验：引用是否存在、正则是否合法、智能配置是否完整 */
export function lintStrategy(
  strategy: ComboStrategy | undefined,
  ctx: StrategyLintContext,
): StrategyIssue[] {
  const issues: StrategyIssue[] = [];
  if (!strategy) return issues;

  if (strategy.mode === 'sequential' && strategy.smart) {
    issues.push({
      level: 'warn',
      where: 'mode',
      message: '已配置智能规则但模式是「按序」，规则不会生效；切到智能模式或删掉规则。',
    });
  }

  if (strategy.mode !== 'smart') return issues;

  const smart = strategy.smart;
  if (!smart) {
    issues.push({ level: 'error', where: 'smart', message: '智能模式缺少配置（classifier / defaultTarget）。' });
    return issues;
  }

  const members = new Set(ctx.memberAliases.map(a => a.toLowerCase()));
  const routes = new Set(ctx.routeAliases.map(a => a.toLowerCase()));
  const self = (ctx.comboName ?? '').toLowerCase();

  const resolvable = (target: string): boolean => {
    const t = target.toLowerCase();
    if (!t) return false;
    return members.has(t) || routes.has(t);
  };

  if (!smart.classifier) {
    // 分类器只是「灰区兜底」：只要有一条带显式条件的规则，关键词就能定路，
    // 其余请求走默认目标 —— 这是完全合法的简化用法，不该反复报警。
    const hasExplicitRule = smart.rules.some(r => r.when);
    if (!hasExplicitRule) {
      issues.push({
        level: 'error',
        where: 'classifier',
        message: '智能模式至少需要一条带条件的规则，或指定一个分类模型，否则无从判断。',
      });
    }
  } else if (!routes.has(smart.classifier.toLowerCase())) {
    issues.push({
      level: 'error',
      where: 'classifier',
      message: `分类模型「${smart.classifier}」不是一条已有路由；先给它建路由，否则每次都要走兜底。`,
    });
  } else if (smart.classifier.toLowerCase() === self) {
    issues.push({
      level: 'error',
      where: 'classifier',
      message: '分类模型不能是本组合自己（会无限递归）。',
    });
  }

  if (!smart.defaultTarget) {
    issues.push({ level: 'error', where: 'defaultTarget', message: '智能模式必须指定默认目标。' });
  } else if (!resolvable(smart.defaultTarget)) {
    issues.push({
      level: 'error',
      where: 'defaultTarget',
      message: `默认目标「${smart.defaultTarget}」既不是组内成员，也不是已有路由。`,
    });
  } else if (smart.defaultTarget.toLowerCase() === self) {
    issues.push({
      level: 'error',
      where: 'defaultTarget',
      message: '默认目标不能是本组合自己（会无限递归）。',
    });
  }

  if (smart.rules.length === 0) {
    issues.push({
      level: 'warn',
      where: 'rules',
      message: '没有任何规则：每次都只能走分类模型 + 默认目标，分类结果无处可用。',
    });
  }

  const seenIntent = new Set<string>();
  for (const rule of smart.rules) {
    const where = `rule:${rule.intent}`;
    if (seenIntent.has(rule.intent)) {
      issues.push({ level: 'warn', where, message: `意图「${rule.intent}」重复，只有第一条会生效。` });
    }
    seenIntent.add(rule.intent);

    if (!resolvable(rule.target)) {
      issues.push({
        level: 'error',
        where,
        message: `目标「${rule.target}」既不是组内成员，也不是已有路由。`,
      });
    } else if (rule.target.toLowerCase() === self) {
      issues.push({ level: 'error', where, message: '目标不能是本组合自己（会无限递归）。' });
    }

    if (rule.when?.pattern) {
      try {
        new RegExp(rule.when.pattern);
      } catch (err) {
        issues.push({
          level: 'error',
          where,
          message: `正则不合法（${(err as Error).message}），该条件会被忽略。`,
        });
      }
    }

    if (rule.kind === 'image') {
      const targetKind = ctx.routeKinds?.get(rule.target.toLowerCase());
      // 组内成员没有独立的 kind：只有"外部路由"能提前判断，成员只能等试跑
      if (targetKind && targetKind !== 'image') {
        issues.push({
          level: 'warn',
          where,
          message: `目标「${rule.target}」是对话路由，却被标成图片任务：会按图片端点转发，大概率 404。`,
        });
      }
    }

    const when = rule.when;
    if (!when) {
      issues.push({
        level: 'warn',
        where,
        message: '没有显式条件：只能等分类模型返回该意图，无法用关键词直判。',
      });
    } else if (when.minChars !== undefined && when.maxChars !== undefined && when.minChars > when.maxChars) {
      issues.push({ level: 'error', where, message: 'minChars 大于 maxChars，该条件永不成立。' });
    }
  }

  return issues;
}
