/**
 * Claude 适配器 + anthropic 转换器测试（阶段⑥，架构可扩展性验证）。
 *
 * 这一阶段的意义不在「支持 Claude」，而在验证新增一个工具**只需**：
 *   1. targets/claude.ts（实现 TargetAdapter 接口）
 *   2. translate/converters/anthropic.ts（纯函数转换）
 *   3. index.ts 注册一行
 * 不需要改 CLI、GUI、模型组、调度 —— 这就是分层是否真的成立的判据。
 *
 * 用法：node tests/claude.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-claude-'));
const HOME = path.join(TMP, 'home');
const CLAUDE = path.join(TMP, 'claude');
process.env.WB_SWITCH_HOME = HOME;
process.env.CLAUDE_CONFIG_DIR = CLAUDE;
fs.mkdirSync(CLAUDE, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });

const { ClaudeTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'claude.js'));
const { getTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'index.js'));
const conv = await import(path.join(HERE, '..', 'dist', 'translate', 'converters', 'anthropic.js'));
const trules = await import(path.join(HERE, '..', 'dist', 'translate', 'rules.js'));

try {
  // ── 1. 适配器被注册，且语义字段正确 ──
  {
    const t = getTarget('claude', {});
    ok('claude 已注册到 target 注册表', t.id === 'claude', t.id);
    ok('claude 协议是 anthropic', t.protocol === 'anthropic', t.protocol);
    ok('claude 是单选语义（settings.json 只有一个模型）', t.selection === 'single', t.selection);
    ok('claude 走网关（便于协议转换）', t.routesViaGateway === true);
    ok('claude 配置路径是 settings.json', t.configPath().endsWith('settings.json'), t.configPath());
  }

  // ── 2. 写入：只改 env 三个键，保留用户其它配置 ──
  {
    const t = new ClaudeTarget();
    // 预先放入用户自己的配置（permissions/hooks 等）
    fs.writeFileSync(
      t.configPath(),
      JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [] }, env: { FOO: 'bar' } }, null, 2),
    );
    const res = t.writeModels([{ id: 'gpt-4o', name: 'gpt-4o' }, { id: 'other', name: 'other' }]);
    const data = JSON.parse(fs.readFileSync(t.configPath(), 'utf8'));

    ok('写入后保留用户 permissions', JSON.stringify(data.permissions) === JSON.stringify({ allow: ['Bash(ls)'] }));
    ok('写入后保留用户 hooks', Boolean(data.hooks));
    ok('写入后保留用户自定义 env', data.env.FOO === 'bar');
    ok('设置了 ANTHROPIC_BASE_URL', typeof data.env.ANTHROPIC_BASE_URL === 'string' && data.env.ANTHROPIC_BASE_URL.includes('/anthropic'), data.env.ANTHROPIC_BASE_URL);
    ok('设置了 ANTHROPIC_MODEL 为第一个模型', data.env.ANTHROPIC_MODEL === 'gpt-4o', data.env.ANTHROPIC_MODEL);
    ok('返回的 modelCount 正确', res.modelCount === 2, String(res.modelCount));
  }

  // ── 3. 读取与同步判定（single 语义）──
  {
    const t = new ClaudeTarget();
    const cur = t.readModels();
    ok('readModels 只返回 1 条（single 语义）', cur?.length === 1, JSON.stringify(cur));
    ok('readModels 取到 ANTHROPIC_MODEL', cur?.[0]?.id === 'gpt-4o', JSON.stringify(cur));

    const models = [{ id: 'gpt-4o' }, { id: 'other' }];
    ok('选中模型属于该源 → inSync', t.isInSync(models, cur) === true);
    ok('选中模型不属于该源 → 不同步', t.isInSync([{ id: 'zzz' }], cur) === false);
  }

  // ── 4. 请求转换：anthropic → chat ──
  {
    const anth = {
      model: 'claude-x',
      system: 'You are helpful.',
      max_tokens: 100,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'calling tool' },
            { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'SF' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'sunny' }] },
      ],
      tools: [{ name: 'get_weather', description: 'get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
    };
    const { payload } = conv.anthropicRequestToChat(anth, 'mapped-model');

    const msgs = payload.messages;
    ok('system 被搬到 messages[0]', msgs[0]?.role === 'system' && msgs[0]?.content === 'You are helpful.', JSON.stringify(msgs[0]));
    ok('model 被改写为目标模型', payload.model === 'mapped-model', String(payload.model));
    ok('max_tokens 透传', payload.max_tokens === 100, String(payload.max_tokens));
    const asst = msgs.find((m) => m.role === 'assistant');
    ok('tool_use 被转成 tool_calls', Array.isArray(asst?.tool_calls) && asst.tool_calls[0].function.name === 'get_weather', JSON.stringify(asst));
    const toolMsg = msgs.find((m) => m.role === 'tool');
    ok('tool_result 被转成 role=tool 消息', toolMsg?.tool_call_id === 'tu_1' && toolMsg?.content === 'sunny', JSON.stringify(toolMsg));
    ok('tools 的 input_schema 转成 parameters', payload.tools?.[0]?.function?.parameters?.properties?.city?.type === 'string', JSON.stringify(payload.tools));
  }

  // ── 5. 响应转换：chat → anthropic ──
  {
    const chat = {
      id: 'c1',
      model: 'x',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
    const anth = conv.chatToAnthropicResponse(chat, 'claude-out');
    ok('响应 type=message', anth.type === 'message', String(anth.type));
    ok('正文进入 content[0].text', anth.content[0]?.type === 'text' && anth.content[0]?.text === 'hi there', JSON.stringify(anth.content));
    ok('stop_reason 映射为 end_turn', anth.stop_reason === 'end_turn', String(anth.stop_reason));
    ok('usage 字段被重命名', anth.usage.input_tokens === 10 && anth.usage.output_tokens === 5, JSON.stringify(anth.usage));

    // 工具调用
    const chat2 = {
      choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }],
    };
    const anth2 = conv.chatToAnthropicResponse(chat2, 'm');
    const tu = anth2.content.find((b) => b.type === 'tool_use');
    ok('tool_calls 转成 tool_use block', tu?.name === 'f' && tu?.input?.a === 1, JSON.stringify(anth2.content));
    ok('finish_reason=tool_calls → stop_reason=tool_use', anth2.stop_reason === 'tool_use', String(anth2.stop_reason));
  }

  // ── 6. 流式转换 ──
  {
    const st = conv.createChatToAnthropicState();
    const first = conv.chatChunkToAnthropicEvent({ choices: [{ delta: { content: 'he' } }] }, 'm', st);
    ok('首个 chunk 触发 message_start', first.includes('message_start'), first.slice(0, 120));
    ok('首个 chunk 触发 content_block_start', first.includes('content_block_start'), first.slice(0, 200));
    ok('内容作为 text_delta 下发', first.includes('text_delta') && first.includes('he'), first);
    const second = conv.chatChunkToAnthropicEvent({ choices: [{ delta: { content: 'llo' } }] }, 'm', st);
    ok('后续 chunk 不重复 message_start', !second.includes('message_start'), second.slice(0, 120));
    ok('后续 chunk 仍有 text_delta', second.includes('text_delta'), second);
    const fin = conv.chatChunkToAnthropicEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }, 'm', st);
    ok('结束 chunk 发 message_delta + stop_reason', fin.includes('message_delta') && fin.includes('end_turn'), fin);
  }

  // ── 7. 规则注册：anthropic 相关转换已实现且可查 ──
  {
    const rules = trules.readRules();
    ok('chat→anthropic 有内置规则', rules.rules.some((r) => r.from === 'chat' && r.to === 'anthropic' && r.enabled));
    ok('anthropic→chat 有内置规则', rules.rules.some((r) => r.from === 'anthropic' && r.to === 'chat' && r.enabled));
    ok('chat→anthropic 转换器已实现', trules.isConversionImplemented('chat', 'anthropic') === true);
    ok('chat→gemini 未实现（诚实报告）', trules.isConversionImplemented('chat', 'gemini') === false);
    ok('未实现的转换即使有规则也拒绝', trules.canTranslate(rules, 'chat', 'gemini') === false);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`claude: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
