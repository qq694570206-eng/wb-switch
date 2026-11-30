/**
 * 从上游拉模型清单（GET <base>/models）。
 *
 * 为什么需要这一步：
 *   源的模型清单原先只存在于各 target 的 profile 快照里 —— 也就是说
 *   **只有被某个客户端引用过的模型才「存在」**。新建一个源、还没绑模型时，
 *   「模型协议」弹窗是空的：用户明明知道上游有哪几个模型、也知道它们分别
 *   说什么协议，却没有地方可以先标。等模型绑进来再标，等于把配置顺序
 *   反过来卡住用户。
 *
 * 只读、只缓存：拉回来的清单存进 Source.models 供界面展示与预配置，
 * 不影响任何请求路由（真正决定流量的是 profile 里的模型条目）。
 */

/** 去掉端点尾巴，得到可拼 /models 的 base */
function baseOf(url: string): string {
  return String(url ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|completions|responses|messages)$/i, '');
}

/**
 * 兼容三种常见返回形状：
 *   OpenAI      { data: [{ id }] }
 *   部分中转    { models: [{ name }] } / { models: ['x'] }
 *   裸数组      [{ id }] / ['x']
 */
function parseModels(raw: unknown): string[] {
  const obj = raw as { data?: unknown; models?: unknown } | null;
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(obj?.data)
      ? (obj!.data as unknown[])
      : Array.isArray(obj?.models)
        ? (obj!.models as unknown[])
        : [];
  const out: string[] = [];
  for (const item of arr) {
    const rec = item as { id?: unknown; name?: unknown; model?: unknown } | null;
    const id =
      typeof item === 'string'
        ? item
        : typeof rec?.id === 'string'
          ? rec.id
          : typeof rec?.name === 'string'
            ? rec.name
            : typeof rec?.model === 'string'
              ? rec.model
              : '';
    const clean = id.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export interface ModelListResult {
  models: string[];
  fetchedAt: string;
  /** 上游回了 200 但没有可识别的模型：把原文片段带回去，便于判断是不是格式不认识 */
  note?: string;
}

/**
 * 拉取模型清单。
 *
 * 失败一律抛错并带上状态码与响应片段 —— 这一步最容易踩的是
 * 「地址少了 /v1」和「Key 只对某个子路径有效」，只报一句「拉取失败」
 * 等于让用户自己猜。
 */
export async function fetchUpstreamModels(opts: {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}): Promise<ModelListResult> {
  const base = baseOf(opts.baseUrl);
  if (!base) throw new Error('这个源没有可用的 base url');
  const url = `${base}/models`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 15_000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
      signal: ac.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? '（Key 无效或没有列模型的权限）'
          : res.status === 404
            ? '（这个地址下没有 /models，检查是否少了 /v1）'
            : '';
      throw new Error(`拉取 ${url} 返回 ${res.status}${hint}${text ? `：${text.slice(0, 160)}` : ''}`);
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`上游返回的不是 JSON：${text.slice(0, 160)}`);
    }
    const models = parseModels(parsed);
    return {
      models,
      fetchedAt: new Date().toISOString(),
      ...(models.length ? {} : { note: text.slice(0, 200) }),
    };
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new Error(`拉取模型清单超时（${Math.round((opts.timeoutMs ?? 15_000) / 1000)}s）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
