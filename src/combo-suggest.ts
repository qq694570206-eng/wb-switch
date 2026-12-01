/**
 * 组合策略推荐（纯函数，无 IO）。
 *
 * 为什么要有它：v2.7 的策略模型是对的，但配置面要求用户同时理解
 * 「意图 / 关键词 / 目标 / 类型 / 优先级 / 分类模型 / 兜底」七件事，
 * 绝大多数人只想说「画图走图片模型，长文走强模型，其它走便宜的」。
 *
 * 这里按**成员本身的命名**（别名 + 引用的模型名 + 源名）做保守推断：
 *   - 命中 img/image/vision/... → 图片成员
 *   - 命中 pro/max/reason/...  → 强模型成员
 *   - 命中 flash/mini/lite/... → 便宜成员（默认目标）
 *   - 分类器只在「已有对话路由」里找像小模型的别名，找不到就留空
 *     —— 空分类器是合法的：只按关键词直判，灰区走默认目标。
 *
 * 刻意不调用任何模型：一次配置推荐不该产生 token 账单、延迟和不确定性。
 * 推断不出来时不硬编瞎猜，直接建议保持顺序模式。
 */

import type { ComboMember, ComboStrategy, SmartRule } from './types.js';

export interface ComboSuggestionInput {
  name: string;
  members: ComboMember[];
  /** 当前路由表里的别名（分类器只能选已有路由） */
  routeAliases: { alias: string; kind: 'chat' | 'image' }[];
}

export interface ComboSuggestion {
  /** null = 建议保持「按成员顺序」 */
  strategy: ComboStrategy | null;
  /** 给用户看的推断理由，逐条一行 */
  summary: string[];
}

const RE_IMAGE = /(^|[^a-z])(img|image|vision|draw|paint|diffus|flux|dall[-_ ]?e?|midjourney|mj|sdxl|sd[-_ ]?x|kolors|seedream|kling|nano[-_ ]?banana|u1)([^a-z]|$)/i;
const RE_STRONG = /(^|[^a-z])(pro|max|opus|reason|thinking|r1|o1|o3|qwq|large|ultra|plus|sonnet)([^a-z]|$)/i;
const RE_FAST = /(^|[^a-z])(flash|mini|lite|small|haiku|turbo|instant|fast|cheap|economy|air|nano)([^a-z]|$)/i;

const IMAGE_KEYWORDS = ['画图', '画一张', '生成图片', '生成图', '出图', '海报', '插画', '头像', 'logo'];
const CODE_KEYWORDS = ['代码', '报错', '重构', '调试', '堆栈', 'TypeError', '异常', 'review'];
const LONG_TEXT_MIN_CHARS = 1500;

function memberText(m: ComboMember): string {
  const bits = [m.alias];
  for (const s of m.sources ?? []) bits.push(s.model, s.profile);
  return bits.join(' ');
}

function matchMember(members: ComboMember[], re: RegExp, exclude: Set<string>): ComboMember | undefined {
  return members.find(m => !exclude.has(m.alias) && re.test(memberText(m)));
}

/**
 * 生成推荐策略。
 *
 * 规则只覆盖三个高确定性场景（图片 / 长文 / 代码），其余走默认成员。
 * 不生成「万能规则」：没有 when 的规则只能靠分类模型命中，对新手是纯噪音。
 */
export function suggestComboStrategy(input: ComboSuggestionInput): ComboSuggestion {
  const members = input.members ?? [];
  const first = members[0];
  if (!first) {
    return { strategy: null, summary: ['这个组合还没有成员，先加成员再配置策略。'] };
  }
  if (members.length === 1) {
    return {
      strategy: null,
      summary: ['只有一个成员，按顺序调度就够了；等加了第二个成员再来分流。'],
    };
  }

  const used = new Set<string>();
  const image = matchMember(members, RE_IMAGE, used);
  if (image) used.add(image.alias);
  const strong = matchMember(members, RE_STRONG, used);
  if (strong) used.add(strong.alias);
  const fast = matchMember(members, RE_FAST, used) ?? first;

  const defaultTarget = fast.alias;
  const rules: SmartRule[] = [];
  const summary: string[] = [];

  if (image) {
    rules.push({
      intent: 'image',
      target: image.alias,
      kind: 'image',
      priority: 10,
      when: { keywords: IMAGE_KEYWORDS },
      note: '要出图 / 生成图片',
    });
    summary.push(`图片请求（画图、出图、海报…）→ ${image.alias}`);
  }

  if (strong && strong.alias !== defaultTarget) {
    rules.push({
      intent: 'long_text',
      target: strong.alias,
      priority: 20,
      when: { minChars: LONG_TEXT_MIN_CHARS },
      note: '长文 / 复杂推理',
    });
    rules.push({
      intent: 'code',
      target: strong.alias,
      priority: 30,
      when: { keywords: CODE_KEYWORDS },
      note: '代码 / 报错 / 重构',
    });
    summary.push(`长文（≥${LONG_TEXT_MIN_CHARS} 字）与代码请求 → ${strong.alias}`);
  }

  if (!rules.length) {
    return {
      strategy: null,
      summary: [
        `没看出哪个成员是图片或强模型，建议先按顺序用；需要时再手工加规则。`,
        `默认会走第一个成员 ${first.alias}。`,
      ],
    };
  }

  summary.push(`其余请求 → ${defaultTarget}（默认成员）`);

  // 分类器：只在已有对话路由里找「像小模型」的别名，找不到就留空。
  const cheapRoute = input.routeAliases.find(
    r => r.kind === 'chat' && r.alias !== input.name && RE_FAST.test(r.alias),
  );
  const classifier = cheapRoute?.alias ?? '';
  if (classifier) {
    summary.push(`灰区交给分类模型 ${classifier}`);
  } else {
    summary.push('未找到合适的小模型作分类器：只按关键词直判，不额外调用模型');
  }

  const strategy: ComboStrategy = {
    mode: 'smart',
    smart: {
      classifier,
      timeoutMs: 2000,
      onError: 'default',
      defaultTarget,
      rules,
    },
  };
  return { strategy, summary };
}
