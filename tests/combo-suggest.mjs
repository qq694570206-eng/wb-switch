/**
 * 组合策略推荐 + 校验口径测试。
 *
 * 重点不是「推荐得有多聪明」，而是三条不能退化的约束：
 *   1. 认不出来就建议保持顺序，不硬编一套瞎猜的规则；
 *   2. 分类器可以是空（只按关键词直判），但「空分类器 + 零规则」必须报错；
 *   3. 推荐出来的策略本身必须过 lint（不能生成自己都判非法的配置）。
 *
 * 用法：node tests/combo-suggest.mjs
 */

const { suggestComboStrategy } = await import('../dist/combo-suggest.js');
const { lintStrategy } = await import('../dist/combo-strategy.js');

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(`${label}${detail ? ` — ${detail}` : ''}`);
}

const members = [
  { alias: 'fast', sources: [{ profile: 'ds', model: 'deepseek-flash' }] },
  { alias: 'strong', sources: [{ profile: 'ds', model: 'deepseek-pro' }] },
  { alias: 'img', sources: [{ profile: 'sense', model: 'sensenova-u1.5' }] },
];
const routes = [
  { alias: 'clf-flash', kind: 'chat' },
  { alias: 'router', kind: 'chat' },
];

// ── 1. 三角色齐全：图片 / 长文 / 代码 / 默认 ──
{
  const r = suggestComboStrategy({ name: 'router', members, routeAliases: routes });
  const s = r.strategy;
  ok('识别出三个角色时给出智能策略', s?.mode === 'smart');
  const rules = s?.smart?.rules || [];
  const image = rules.find(x => x.intent === 'image');
  const long = rules.find(x => x.intent === 'long_text');
  const code = rules.find(x => x.intent === 'code');
  ok('图片规则指向 img 且按图片接口', image?.target === 'img' && image?.kind === 'image', JSON.stringify(image));
  ok('图片规则带关键词', (image?.when?.keywords || []).length > 0);
  ok('长文规则指向 strong', long?.target === 'strong' && long?.when?.minChars > 0, JSON.stringify(long));
  ok('代码规则指向 strong', code?.target === 'strong' && (code?.when?.keywords || []).length > 0);
  ok('默认目标是便宜成员', s?.smart?.defaultTarget === 'fast', s?.smart?.defaultTarget);
  ok('分类器选到已有小模型路由', s?.smart?.classifier === 'clf-flash', s?.smart?.classifier);
  ok('摘要逐条说明理由', r.summary.length >= 3, JSON.stringify(r.summary));

  const issues = lintStrategy(s, {
    memberAliases: members.map(m => m.alias),
    routeAliases: ['router', 'clf-flash'],
  });
  ok('推荐结果自身通过 lint（无 error）', issues.every(i => i.level !== 'error'), JSON.stringify(issues));
}

// ── 2. 没有小模型路由：分类器留空，但规则仍在 ──
{
  const r = suggestComboStrategy({ name: 'router', members, routeAliases: [{ alias: 'router', kind: 'chat' }] });
  ok('找不到分类器时留空而不是乱填', r.strategy?.smart?.classifier === '');
  ok('仍然生成显式规则', (r.strategy?.smart?.rules || []).length >= 2);
  ok('摘要说明不额外调用模型', r.summary.some(x => x.includes('不额外调用模型')), JSON.stringify(r.summary));
}

// ── 3. 只有一个成员 / 认不出角色：建议顺序 ──
{
  const one = suggestComboStrategy({ name: 'solo', members: [members[0]], routeAliases: [] });
  ok('单成员建议顺序', one.strategy === null && one.summary[0].includes('只有一个成员'), JSON.stringify(one.summary));

  const vague = suggestComboStrategy({
    name: 'vague',
    members: [
      { alias: 'a', sources: [{ profile: 'x', model: 'deepseek-chat' }] },
      { alias: 'b', sources: [{ profile: 'x', model: 'glm-5.3' }] },
    ],
    routeAliases: [],
  });
  ok('认不出角色时不硬编规则', vague.strategy === null, JSON.stringify(vague.strategy));
  ok('给出可执行的解释', vague.summary.length === 2, JSON.stringify(vague.summary));
}

// ── 4. lint：分类器可空，但空分类器 + 零规则必须报错 ──
{
  const base = { memberAliases: ['fast', 'img'], routeAliases: ['router'] };
  const withRule = {
    mode: 'smart',
    smart: {
      classifier: '',
      defaultTarget: 'fast',
      rules: [{ intent: 'image', target: 'img', kind: 'image', priority: 10, when: { keywords: ['画图'] } }],
    },
  };
  const soft = lintStrategy(withRule, base);
  const cls = soft.find(i => i.where === 'classifier');
  ok('空分类器 + 有规则：不产生分类器告警', !cls, JSON.stringify(cls));
  ok('空分类器 + 有规则：没有其它 error', soft.every(i => i.level !== 'error'), JSON.stringify(soft));

  const noRule = {
    mode: 'smart',
    smart: { classifier: '', defaultTarget: 'fast', rules: [] },
  };
  const hard = lintStrategy(noRule, base);
  ok('空分类器 + 零规则：报 error', hard.some(i => i.where === 'classifier' && i.level === 'error'), JSON.stringify(hard));

  const wrongClf = {
    mode: 'smart',
    smart: { classifier: 'nope', defaultTarget: 'fast', rules: [] },
  };
  ok(
    '分类器不是已有路由仍然报 error',
    lintStrategy(wrongClf, base).some(i => i.where === 'classifier' && i.level === 'error'),
  );
}

if (fails.length) {
  console.error(fails.map(f => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`combo-suggest: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
