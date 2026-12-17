import test from 'node:test';
import assert from 'node:assert/strict';
import { BudgetExceededError, createLlmClient, createUsageTracker, loadLlmConfig, parseJsonResponse } from '../src/agents/llm.js';
import { createMockLlm } from '../src/agents/mockLlm.js';
import { loadNiche, normalizeNiche } from '../src/agents/niche.js';
import { generateIdeas, ideasPrompt, renderReport } from '../src/agents/generator.js';
import { ideasSchema } from '../src/agents/schemas.js';

test('one call returns the requested number of ideas per audio mode', async () => {
  const llm = createMockLlm();
  const tracker = createUsageTracker();
  const niche = loadNiche('boardgames');
  const ideas = await generateIdeas({ llm, tracker, niche, perMode: 3 });

  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].schema, ideasSchema);
  assert.deepEqual(ideas.map((i) => i.audio.mode), ['music_only', 'music_only', 'music_only', 'clip_audio', 'clip_audio', 'clip_audio', 'music_over_clip', 'music_over_clip', 'music_over_clip']);
  assert.deepEqual(ideas.map((i) => i.id), Array.from({ length: 9 }, (_, i) => `idea-0${i + 1}`));
  assert.ok(ideas.every((i) => (i.audio.mode === 'clip_audio') === (i.audio.music === null)));
  assert.ok(ideas.every((i) => i.clip.source && i.clip.startCue && i.clip.endCue && i.clip.searchQuery));

  const usage = tracker.summary();
  assert.equal(usage.calls, 1);
  const report = renderReport({ niche, ideas, usage, model: 'mock' });
  assert.match(report, /# Board games: 9 Reel ideas/);
  assert.match(report, /\*\*Search:\*\* mock movie 1 placeholder line scene/);
});

test('prompt carries the niche, its topic, and the per-mode counts', () => {
  const { system, user } = ideasPrompt({ niche: loadNiche('breakup'), perMode: 2 });
  assert.match(system, /Niche: Relatable post-breakup memes/);
  assert.match(system, /The text must be about life after a breakup\./);
  assert.match(system, /Audience: People under 30/);
  assert.match(user, /Give exactly 6 ideas/);
  assert.match(user, /- 2 with audio mode "clip_audio"/);
});

const clip = { source: 'Clue', type: 'movie', startCue: 'Wadsworth: "Let me explain"', endCue: 'He sprints out', description: 'Wadsworth re-enacts the evening', searchQuery: 'clue wadsworth let me explain' };
const song = { track: 'Yakety Sax', artist: 'Boots Randolph' };
const idea = (mode, extra = {}) => ({ overlayText: `text ${mode}`, clip, audio: { mode, music: mode === 'clip_audio' ? null : song }, caption: 'c', whyItWorks: 'w', ...extra });
const replies = (...bodies) => {
  let call = 0;
  return { calls: () => call, complete: async () => ({ text: typeof bodies[call] === 'string' ? bodies[call++] : JSON.stringify(bodies[call++]), usage: { inputTokens: 5, outputTokens: 5 } }) };
};

test('incomplete ideas do not count, and a short or unparseable reply is asked for again once', async () => {
  const good = { ideas: [idea('music_only'), idea('clip_audio', { audio: { mode: 'clip_audio', music: song } }), idea('music_over_clip'), idea('music_only')] };
  const niche = loadNiche('boardgames');

  const llm = replies('not json', good);
  const tracker = createUsageTracker();
  const ideas = await generateIdeas({ llm, tracker, niche, perMode: 1 });
  assert.equal(tracker.summary().calls, 2);
  assert.equal(ideas.length, 3);
  // Music is dropped for clip_audio, the version defaults, and unknown fields become null.
  assert.equal(ideas[1].audio.music, null);
  assert.deepEqual(ideas[0].audio.music, { ...song, version: 'original' });
  assert.equal(ideas[0].clip.season, null);

  const bad = [
    idea('music_over_clip', { audio: { mode: 'music_over_clip', music: null } }),
    idea('music_over_clip', { clip: { ...clip, searchQuery: ' ' } }),
    idea('music_over_clip', { clip: { ...clip, endCue: '' } }),
    idea('music_over_clip', { clip: { ...clip, description: '' } }),
    idea('music_over_clip', { overlayText: '' }),
    idea('music_over_clip', { audio: { mode: 'vibes', music: song } }),
  ];
  const short = { ideas: [idea('music_only'), idea('clip_audio'), ...bad] };
  const failing = replies(short, short);
  await assert.rejects(generateIdeas({ llm: failing, niche, perMode: 1 }), /expected 1 complete "music_over_clip" ideas, got 0/);
  assert.equal(failing.calls(), 2);
});

test('usage tracker reports cost and enforces budgets', async () => {
  const tracker = createUsageTracker({ prices: { input: 1, output: 2 }, maxCostUsd: 0.5 });
  tracker.record({ inputTokens: 100_000, outputTokens: 100_000 });
  assert.equal(tracker.summary().costUsd, 0.3);
  assert.equal(tracker.summary().totalTokens, 200_000);
  tracker.assertWithinBudget();
  tracker.record({ inputTokens: 100_000, outputTokens: 100_000 });
  assert.throws(() => tracker.assertWithinBudget(), BudgetExceededError);
  assert.equal(createUsageTracker({ prices: { input: 1, output: null } }).summary().costUsd, null);

  assert.throws(() => loadLlmConfig({ IDEA_MAX_TOTAL_TOKENS: '200,000' }), /IDEA_MAX_TOTAL_TOKENS must be/);
  assert.equal(loadLlmConfig({}).maxTotalTokens, 200_000);
  assert.deepEqual(loadLlmConfig({ LLM_INPUT_PRICE: '8', LLM_OUTPUT_PRICE: '40' }).prices, { input: 8, output: 40 });

  // The retry after a bad reply is refused once the budget is spent.
  const capped = createUsageTracker({ maxTotalTokens: 5 });
  await assert.rejects(generateIdeas({ llm: replies('not json', 'not json'), tracker: capped, niche: loadNiche('boardgames'), perMode: 1 }), BudgetExceededError);
  assert.equal(capped.summary().calls, 1);
});

test('LLM client speaks OpenAI-compatible and Anthropic APIs and retries on 429', async () => {
  const requests = [];
  let first = true;
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (first) {
      first = false;
      return new Response('slow down', { status: 429 });
    }
    const body = url.endsWith('/messages')
      ? { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 3, output_tokens: 4 } }
      : { choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } };
    return new Response(JSON.stringify(body), { status: 200 });
  };

  const openai = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm' }), { fetchImpl, retryBaseMs: 1 });
  const schema = { name: 'thing', schema: { type: 'object', properties: {}, required: [], additionalProperties: false } };
  const a = await openai.complete({ system: 's', user: 'u', maxTokens: 50, schema });
  assert.deepEqual(a, { text: 'hi', usage: { inputTokens: 1, outputTokens: 2 } });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(requests[1].body.model, 'm');
  assert.equal(requests[1].headers.authorization, 'Bearer k');
  assert.deepEqual(requests[1].body.response_format, { type: 'json_schema', json_schema: { name: 'thing', strict: true, schema: schema.schema } });

  const anthropic = createLlmClient(loadLlmConfig({ LLM_PROVIDER: 'anthropic', LLM_API_KEY: 'k', LLM_MODEL: 'm' }), { fetchImpl });
  const b = await anthropic.complete({ system: 's', user: 'u', maxTokens: 50, schema });
  assert.deepEqual(b, { text: 'hi', usage: { inputTokens: 3, outputTokens: 4 } });
  assert.equal(requests[2].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[2].headers['x-api-key'], 'k');
  assert.deepEqual(requests[2].body.tool_choice, { type: 'tool', name: 'thing' });
  assert.deepEqual(requests[2].body.tools[0].input_schema, schema.schema);

  const loose = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm', LLM_ENFORCE_SCHEMA: 'false' }), { fetchImpl });
  await loose.complete({ system: 's', user: 'u', maxTokens: 50, schema });
  assert.equal(requests[3].body.response_format, undefined);
  assert.match(requests[3].body.messages[1].content, /Respond with JSON only, matching this JSON Schema/);

  assert.throws(() => createLlmClient(loadLlmConfig({})), /LLM_API_KEY/);
  assert.throws(() => createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k' })), /LLM_MODEL/);

  let quotaCalls = 0;
  const broke = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm' }), {
    fetchImpl: async () => {
      quotaCalls += 1;
      return new Response('{"error":{"type":"insufficient_quota"}}', { status: 429 });
    },
    retryBaseMs: 1,
  });
  await assert.rejects(broke.complete({ system: 's', user: 'u', maxTokens: 5 }), /insufficient_quota/);
  assert.equal(quotaCalls, 1);
});

test('niche configs are validated and generalize beyond board games', () => {
  assert.equal(loadNiche('boardgames').topic, 'board games');
  const custom = normalizeNiche({ id: 'chess', name: 'Chess', audience: 'Club players' });
  assert.equal(custom.topic, 'chess');
  assert.deepEqual(custom.themes, []);
  assert.throws(() => normalizeNiche({ id: 'x' }), /missing "name"/);
  assert.throws(() => loadNiche('nope'), /Unknown niche/);
  assert.throws(() => normalizeNiche({ id: '../../etc', name: 'x', audience: 'y' }), /may only contain/);
  assert.deepEqual(parseJsonResponse('noise {"a":1} trailing'), { a: 1 });
});
