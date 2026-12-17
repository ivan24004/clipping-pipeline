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
    models: {
      generator: env.IDEA_GENERATOR_MODEL || env.LLM_MODEL || '',
      evaluator: env.IDEA_EVALUATOR_MODEL || env.LLM_MODEL || '',
    },
    // USD per 1M tokens; optional, only used for cost reporting and the USD budget.
    prices: {
      generator: { input: num('IDEA_GENERATOR_INPUT_PRICE'), output: num('IDEA_GENERATOR_OUTPUT_PRICE') },
      evaluator: { input: num('IDEA_EVALUATOR_INPUT_PRICE'), output: num('IDEA_EVALUATOR_OUTPUT_PRICE') },
      // USD per 1,000 web searches.
      search: num('IDEA_WEB_SEARCH_PRICE'),
    },
    maxCostUsd: num('IDEA_MAX_COST_USD'),
    maxTotalTokens: num('IDEA_MAX_TOTAL_TOKENS') ?? 1_500_000,
    webSearch: /^(1|true|on|yes)$/i.test(env.IDEA_WEB_SEARCH || ''),
    // Enforce the agents' JSON schemas at the API; turn off for endpoints without structured outputs.
    enforceSchema: !/^(0|false|off|no)$/i.test(env.LLM_ENFORCE_SCHEMA || ''),
  };
}

export function createUsageTracker({ prices = {}, maxCostUsd = null, maxTotalTokens = null } = {}) {
  const byAgent = {};
  const tracker = {
    record(agent, { inputTokens = 0, outputTokens = 0, searches = 0 }) {
      const u = (byAgent[agent] ||= { calls: 0, inputTokens: 0, outputTokens: 0, searches: 0 });
      u.searches += searches;
      u.calls += 1;
      u.inputTokens += inputTokens;
      u.outputTokens += outputTokens;
    },
    summary() {
      let totalTokens = 0;
      let searches = 0;
      let costUsd = 0;
      let costKnown = true;
      for (const [agent, u] of Object.entries(byAgent)) {
        totalTokens += u.inputTokens + u.outputTokens;
        searches += u.searches;
        const p = prices[agent];
        if (p && p.input != null && p.output != null) {
          costUsd += (u.inputTokens * p.input + u.outputTokens * p.output) / 1e6;
        } else {
          costKnown = false;
        }
      }
      if (searches) {
        if (prices.search != null) costUsd += (searches * prices.search) / 1000;
        else costKnown = false;
      }
      return { byAgent, totalTokens, searches, costUsd: costKnown ? Number(costUsd.toFixed(4)) : null };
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

// Returns { complete({ agent, system, user, maxTokens, schema }) -> { text, usage } }.
// `schema` ({ name, schema }) makes the API constrain the reply to that JSON Schema.
// `webSearch` lets the model search the web before answering (OpenAI Responses API only).
export function createLlmClient(config, { fetchImpl = globalThis.fetch, maxRetries = 3, retryBaseMs = 2000 } = {}) {
  if (!config.apiKey) throw new Error('LLM_API_KEY is not set');

  async function callOnce({ agent, system, user, maxTokens, schema, webSearch }) {
    const enforced = config.enforceSchema !== false && schema ? schema : null;
    // Without API enforcement the schema is still stated, so the model knows the JSON shape to return.
    if (schema && !enforced) user = `${user}\n\nRespond with JSON only, matching this JSON Schema:\n${JSON.stringify(schema.schema)}`;
    const model = config.models[agent];
    if (!model) throw new Error(`No model configured for "${agent}" (set LLM_MODEL or IDEA_${agent.toUpperCase()}_MODEL)`);
    if (webSearch) {
      if (config.provider !== 'openai') throw new Error('Web search is only supported with LLM_PROVIDER=openai');
      const data = await postJson(
        `${config.baseUrl}/responses`,
        { authorization: `Bearer ${config.apiKey}` },
        {
          model,
          instructions: system,
          input: user,
          // Search results and tool turns count against the output budget.
          max_output_tokens: maxTokens * 2,
          tools: [{ type: 'web_search' }],
          tool_choice: 'required',
          include: ['web_search_call.action.sources'],
          ...(enforced && { text: { format: { type: 'json_schema', name: enforced.name, strict: true, schema: enforced.schema } } }),
        },
        fetchImpl,
      );
      const output = data.output || [];
      const calls = output.filter((o) => o.type === 'web_search_call');
      return {
        // What was searched and which pages came back, so callers can check cited links against them.
        search: {
          queries: calls.flatMap((o) => o.action?.queries || (o.action?.query ? [o.action.query] : [])),
          urls: calls.flatMap((o) => [...(o.action?.sources || []).map((s) => s.url), o.action?.url]).filter(Boolean),
        },
        text: output.filter((o) => o.type === 'message').flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join(''),
        usage: {
          inputTokens: data.usage?.input_tokens || 0,
          outputTokens: data.usage?.output_tokens || 0,
          searches: calls.length,
        },
      };
    }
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
    const res = await llm.complete(request);
    const { text, usage } = res;
    tracker?.record(request.agent, usage || {});
    try {
      return validate(parseJsonResponse(text), res);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`${request.agent} returned unusable output: ${lastErr.message}`);
}
