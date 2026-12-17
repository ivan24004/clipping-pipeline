// Minimal provider-agnostic chat client (OpenAI-compatible or Anthropic) with usage/cost tracking.

export class BudgetExceededError extends Error {}

export function loadLlmConfig(env = process.env) {
  const provider = (env.LLM_PROVIDER || 'openai').toLowerCase();
  const num = (name) => {
    const v = env[name];
    if (v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${v}"`);
    return n;
  };
  return {
    provider,
    apiKey: env.LLM_API_KEY || '',
    baseUrl: (env.LLM_BASE_URL || (provider === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, ''),
    model: env.LLM_MODEL || '',
    // USD per 1M tokens; optional, only used for cost reporting and the USD budget.
    prices: { input: num('LLM_INPUT_PRICE'), output: num('LLM_OUTPUT_PRICE') },
    maxCostUsd: num('IDEA_MAX_COST_USD'),
    maxTotalTokens: num('IDEA_MAX_TOTAL_TOKENS') ?? 200_000,
    // Enforce the JSON schema at the API; turn off for endpoints without structured outputs.
    enforceSchema: !/^(0|false|off|no)$/i.test(env.LLM_ENFORCE_SCHEMA || ''),
  };
}

export function createUsageTracker({ prices = {}, maxCostUsd = null, maxTotalTokens = null } = {}) {
  const u = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const tracker = {
    record({ inputTokens = 0, outputTokens = 0 }) {
      u.calls += 1;
      u.inputTokens += inputTokens;
      u.outputTokens += outputTokens;
    },
    summary() {
      const priced = prices.input != null && prices.output != null;
      return {
        ...u,
        totalTokens: u.inputTokens + u.outputTokens,
        costUsd: priced ? Number(((u.inputTokens * prices.input + u.outputTokens * prices.output) / 1e6).toFixed(4)) : null,
      };
    },
    assertWithinBudget() {
      const s = tracker.summary();
      if (maxTotalTokens != null && s.totalTokens > maxTotalTokens) {
        throw new BudgetExceededError(`Token budget exceeded: ${s.totalTokens} > ${maxTotalTokens}`);
      }
      if (maxCostUsd != null && s.costUsd != null && s.costUsd > maxCostUsd) {
        throw new BudgetExceededError(`Cost budget exceeded: $${s.costUsd} > $${maxCostUsd}`);
      }
    },
  };
  return tracker;
}

async function postJson(url, headers, body, fetchImpl) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`LLM request failed (${res.status}): ${text.slice(0, 500)}`);
    err.status = res.status;
    // An exhausted balance also comes back as 429 but will not recover on retry.
    err.fatal = /insufficient_quota|credit_balance/.test(text);
    throw err;
  }
  return JSON.parse(text);
}

// Returns { complete({ system, user, maxTokens, schema }) -> { text, usage } }.
// `schema` ({ name, schema }) makes the API constrain the reply to that JSON Schema.
export function createLlmClient(config, { fetchImpl = globalThis.fetch, maxRetries = 3, retryBaseMs = 2000 } = {}) {
  if (!config.apiKey) throw new Error('LLM_API_KEY is not set');
  if (!config.model) throw new Error('LLM_MODEL is not set');
  const { model } = config;

  async function callOnce({ system, user, maxTokens, schema }) {
    const enforced = config.enforceSchema !== false && schema ? schema : null;
    // Without API enforcement the schema is still stated, so the model knows the JSON shape to return.
    if (schema && !enforced) user = `${user}\n\nRespond with JSON only, matching this JSON Schema:\n${JSON.stringify(schema.schema)}`;
    if (config.provider === 'anthropic') {
      const data = await postJson(
        `${config.baseUrl}/messages`,
        { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
        {
          model,
          max_tokens: maxTokens,
          system,
          messages: [{ role: 'user', content: user }],
          ...(enforced && {
            tools: [{ name: enforced.name, description: 'Return the result.', input_schema: enforced.schema }],
            tool_choice: { type: 'tool', name: enforced.name },
          }),
        },
        fetchImpl,
      );
      const toolUse = (data.content || []).find((c) => c.type === 'tool_use');
      return {
        text: toolUse ? JSON.stringify(toolUse.input) : (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''),
        usage: { inputTokens: data.usage?.input_tokens || 0, outputTokens: data.usage?.output_tokens || 0 },
      };
    }
    const data = await postJson(
      `${config.baseUrl}/chat/completions`,
      { authorization: `Bearer ${config.apiKey}` },
      {
        model,
        max_completion_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        ...(enforced && { response_format: { type: 'json_schema', json_schema: { name: enforced.name, strict: true, schema: enforced.schema } } }),
      },
      fetchImpl,
    );
    return {
      text: data.choices?.[0]?.message?.content || '',
      usage: { inputTokens: data.usage?.prompt_tokens || 0, outputTokens: data.usage?.completion_tokens || 0 },
    };
  }

  return {
    async complete(request) {
      let lastErr;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          return await callOnce(request);
        } catch (err) {
          lastErr = err;
          const retryable = !err.fatal && (!err.status || err.status === 429 || err.status >= 500);
          if (!retryable || attempt === maxRetries) break;
          await new Promise((r) => setTimeout(r, retryBaseMs * 2 ** attempt));
        }
      }
      throw lastErr;
    },
  };
}

export function parseJsonResponse(text) {
  const trimmed = String(text).trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
    if (start === -1 || end <= start) throw new Error('LLM response did not contain JSON');
    return JSON.parse(candidate.slice(start, end + 1));
  }
}

// Calls the LLM, records usage, and re-asks when the reply is not valid JSON.
export async function completeJson({ llm, tracker, request, validate = (v) => v, jsonRetries = 1 }) {
  let lastErr;
  for (let attempt = 0; attempt <= jsonRetries; attempt += 1) {
    tracker?.assertWithinBudget();
    const { text, usage } = await llm.complete(request);
    tracker?.record(usage || {});
    try {
      return validate(parseJsonResponse(text));
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`LLM returned unusable output: ${lastErr.message}`);
}
