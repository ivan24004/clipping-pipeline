import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BudgetExceededError, createLlmClient, createUsageTracker, loadLlmConfig, parseJsonResponse } from '../src/agents/llm.js';
import { createMockLlm } from '../src/agents/mockLlm.js';
import { loadNiche, normalizeNiche } from '../src/agents/niche.js';
import { generateIdeas, ideaKey } from '../src/agents/generator.js';
import { evaluateRound, matchIdea } from '../src/agents/evaluator.js';
import { runIdeaLoop } from '../src/agents/loop.js';

test('full loop: 5 rounds of 100 ideas, top 20 commented each round, final 10', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-run-'));
  const llm = createMockLlm();
  const tracker = createUsageTracker();
  const result = await runIdeaLoop({ llm, tracker, niche: loadNiche('boardgames'), outDir });

  assert.equal(result.rounds.length, 5);
  for (const r of result.rounds) {
    assert.equal(r.ideas.length, 100);
    assert.equal(r.top.length, 20);
    assert.ok(r.top.every((t) => t.evaluation.comment));
  }
  assert.equal(result.final.length, 10);
  assert.equal(new Set(result.rounds.flatMap((r) => r.ideas.map((i) => i.overlayText))).size, 500);

  // 4 generator batches + 1 ranking + 20 scene lookups per round, plus the final pick.
  assert.equal(llm.calls.length, 5 * 25 + 1);
  assert.ok(result.final.every((f) => f.clip.source && f.clip.sourceUrl === null && f.match.note));
  const round2Gen = llm.calls.find((c) => c.meta.kind === 'generate' && c.meta.round === 2);
  assert.match(round2Gen.user, /Mock guidance\./);
  assert.match(round2Gen.user, /Mock comment: shorten the overlay text\./);
  // Web search belongs to the evaluator's scene lookup only, never to the generator.
  const searchRun = createMockLlm();
  const searched = await runIdeaLoop({ llm: searchRun, tracker: createUsageTracker(), niche: loadNiche('boardgames'), options: { rounds: 1, ideasPerRound: 10, topK: 2, finalK: 1, webSearch: true } });
  assert.ok(searchRun.calls.every((c) => Boolean(c.webSearch) === (c.meta.kind === 'match')));
  assert.equal(searched.final[0].clip.sourceUrl, `https://example.com/${searched.final[0].id}`);
  assert.deepEqual(searched.final[0].match.queries, [`mock query ${searched.final[0].id}`]);
  const round1Gen = llm.calls.find((c) => c.meta.kind === 'generate' && c.meta.round === 1);
  assert.doesNotMatch(round1Gen.user, /Evaluator guidance/);

  assert.ok(fs.existsSync(path.join(outDir, 'round-5.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'final.json'), 'utf8')).final.length, 10);
  assert.match(fs.readFileSync(path.join(outDir, 'report.md'), 'utf8'), /## 10\. /);
  fs.rmSync(outDir, { recursive: true, force: true });
});

const scene = { description: 'Someone re-enacts the whole evening at a sprint', sourceHints: 'Clue' };
const audio = { mode: 'music_only', musicIdea: 'frantic chase music' };

test('generator drops duplicates and incomplete ideas, allows no music, then tops up', async () => {
  let call = 0;
  const requests = [];
  const llm = {
    async complete(request) {
      requests.push(request);
      const { meta } = request;
      call += 1;
      const ideas = call === 1
        ? [
            { title: 'a', overlayText: 'Same text', scene, audio },
            { title: 'b', overlayText: 'same TEXT!', scene, audio },
            { title: 'c', overlayText: '', scene, audio },
            { title: 'd', overlayText: 'Already seen', scene, audio },
            { title: 'e', overlayText: 'No scene', scene: { description: ' ' }, audio },
            { title: 'ok', overlayText: 'No music needed', scene: { description: 'A broad scene' }, audio: { mode: 'clip_audio', musicIdea: 'ignored' } },
            { title: 'g', overlayText: 'Music mode without a music idea', scene, audio: { mode: 'music_over_clip', musicIdea: null } },
            { title: 'i', overlayText: 'Unknown mode', scene, audio: { mode: 'vibes', musicIdea: null } },
          ]
        : Array.from({ length: meta.count }, (_, i) => ({ title: `t${i}`, overlayText: `fresh ${call}-${i}`, scene, audio }));
      return { text: `Here you go:\n\`\`\`json\n${JSON.stringify({ ideas })}\n\`\`\``, usage: {} };
    },
  };
  const ideas = await generateIdeas({ llm, niche: loadNiche('boardgames'), round: 1, count: 4, seenKeys: new Set(['already seen']) });
  assert.equal(ideas.length, 4);
  assert.deepEqual(ideas.map((i) => i.id), ['r1-001', 'r1-002', 'r1-003', 'r1-004']);
  assert.equal(ideas[0].overlayText, 'Same text');
  assert.deepEqual(ideas[0].audio, audio);
  assert.equal(ideas[1].overlayText, 'No music needed');
  assert.deepEqual(ideas[1].scene, { description: 'A broad scene', sourceHints: null });
  assert.deepEqual(ideas[1].audio, { mode: 'clip_audio', musicIdea: null });
  assert.equal(requests[0].schema.name, 'reel_ideas');
  assert.equal(requests[0].webSearch, undefined);
});

test('generator keeps non-Latin overlay text', async () => {
  const llm = {
    async complete() {
      const ideas = ['負けた時の顔', 'ルールを読まない友達'].map((overlayText) => ({ title: 't', overlayText, scene, audio }));
      return { text: JSON.stringify({ ideas }), usage: {} };
    },
  };
  const ideas = await generateIdeas({ llm, niche: loadNiche('boardgames'), round: 1, count: 2 });
  assert.equal(ideas.length, 2);
  // Combining marks stay part of the word, and NFC/NFD spellings of the same text match.
  assert.notEqual(ideaKey({ overlayText: 'कि' }), ideaKey({ overlayText: 'की' }));
  assert.equal(ideaKey({ overlayText: 'caf\u00e9' }), ideaKey({ overlayText: 'cafe\u0301' }));
});

const found = { source: 'Clue', type: 'movie', section: { startCue: 'Wadsworth: "Let me explain"', endCue: 'He sprints out', description: 'Wadsworth re-enacts the evening' } };
const song = { track: 'Yakety Sax', artist: 'Boots Randolph' };

test('evaluator ranks known ids, clamps scores, retries on bad JSON, and shortlists only ideas with a real scene', async () => {
  const ideas = [1, 2, 3].map((n) => ({ id: `r1-00${n}`, title: `t${n}`, overlayText: `o${n}`, scene, audio }));
  let rankCalls = 0;
  const llm = {
    async complete({ meta }) {
      if (meta.kind === 'match') {
        const body = meta.id === 'r1-003' ? { found: false, note: 'nothing fits', clip: null, music: null } : { found: true, note: 'search the quote', clip: found, music: null };
        return { text: JSON.stringify(body), usage: {} };
      }
      rankCalls += 1;
      if (rankCalls === 1) return { text: 'not json', usage: { inputTokens: 10, outputTokens: 2 } };
      return {
        text: JSON.stringify({
          top: [
            { id: 'r1-002', viralProbability: 250, scores: { hook: 99 }, comment: 'good' },
            { id: 'made-up', viralProbability: 90, comment: 'x' },
            { id: 'r1-002', viralProbability: 10, comment: 'dup' },
            { id: 'r1-003', viralProbability: 30, comment: 'ok' },
          ],
          guidance: 'g',
        }),
        usage: { inputTokens: 10, outputTokens: 20 },
      };
    },
  };
  const tracker = createUsageTracker();
  const { top, unmatched, guidance } = await evaluateRound({ llm, tracker, niche: loadNiche('boardgames'), ideas, topK: 20 });
  assert.deepEqual(top.map((t) => t.id), ['r1-002']);
  assert.deepEqual(unmatched, ['r1-003']);
  assert.equal(top[0].evaluation.viralProbability, 100);
  assert.equal(top[0].evaluation.scores.hook, 10);
  assert.equal(top[0].clip.source, 'Clue');
  assert.equal(top[0].match.note, 'search the quote');
  // No song was found for a music mode, so it falls back to the clip's own audio.
  assert.deepEqual(top[0].audio, { mode: 'clip_audio', musicIdea: 'frantic chase music', music: null });
  assert.equal(guidance, 'g');
  assert.equal(tracker.summary().byAgent.evaluator.calls, 4);
});

test('scene lookup keeps a web-searched scene only when its link came back from the search', async () => {
  const idea = { id: 'r1-001', title: 't', overlayText: 'o', scene, audio };
  const reply = (body, urls) => ({ complete: async () => ({ text: JSON.stringify(body), usage: {}, search: { queries: ['clue wadsworth explain'], urls } }) });
  const match = (body, urls, webSearch = true) => matchIdea({ llm: reply(body, urls), niche: loadNiche('boardgames'), idea, webSearch });
  const body = { found: true, note: 'n', clip: { ...found, sourceUrl: 'https://www.example.com/clue/?utm_source=openai#quotes' }, music: song };

  const ok = await match(body, ['https://example.com/clue']);
  assert.equal(ok.clip.sourceUrl, body.clip.sourceUrl);
  assert.deepEqual(ok.audio, { mode: 'music_only', musicIdea: 'frantic chase music', music: { ...song, version: 'original' } });
  assert.deepEqual(ok.match.queries, ['clue wadsworth explain']);

  assert.equal(await match(body, ['https://example.com/other']), null);
  // Paths and query values are case-sensitive: a different video id is a different page.
  assert.equal(await match({ ...body, clip: { ...found, sourceUrl: 'https://youtube.com/watch?v=abcDEF' } }, ['https://youtube.com/watch?v=ABCdef']), null);
  assert.ok(await match({ ...body, clip: { ...found, sourceUrl: 'https://YouTube.com/watch?v=abcDEF' } }, ['https://www.youtube.com/watch?v=abcDEF']));
  assert.ok(await match({ ...body, clip: { ...found, sourceUrl: 'https://example.com/caf%c3%a9?q=%c3%a9&utm_source=x' } }, ['https://example.com/caf%C3%A9?q=%C3%A9']));
  assert.equal(await match({ ...body, clip: { ...found, sourceUrl: null } }, ['https://example.com/clue']), null);
  assert.equal(await match({ ...body, clip: { source: 'Clue', type: 'movie' } }, ['https://example.com/clue']), null);
  assert.equal(await match({ found: false, note: 'n', clip: null, music: null }, []), null);
  // Without web search the model's link is not evidence and is dropped.
  assert.equal((await match(body, [], false)).clip.sourceUrl, null);
});

test('usage tracker reports cost and enforces budgets', async () => {
  const tracker = createUsageTracker({ prices: { generator: { input: 1, output: 2 } }, maxCostUsd: 0.5 });
  tracker.record('generator', { inputTokens: 100_000, outputTokens: 100_000 });
  assert.equal(tracker.summary().costUsd, 0.3);
  const searchCost = createUsageTracker({ prices: { generator: { input: 1, output: 2 }, search: 10 }, maxCostUsd: 0.5 });
  searchCost.record('generator', { inputTokens: 100_000, outputTokens: 100_000, searches: 30 });
  assert.equal(searchCost.summary().costUsd, 0.6);
  assert.throws(() => searchCost.assertWithinBudget(), BudgetExceededError);
  const unpriced = createUsageTracker({ prices: { generator: { input: 1, output: 2 } } });
  unpriced.record('generator', { inputTokens: 1, outputTokens: 1, searches: 1 });
  assert.equal(unpriced.summary().costUsd, null);
  tracker.assertWithinBudget();
  tracker.record('generator', { inputTokens: 100_000, outputTokens: 100_000 });
  assert.throws(() => tracker.assertWithinBudget(), BudgetExceededError);

  assert.throws(() => loadLlmConfig({ IDEA_MAX_TOTAL_TOKENS: '1,500,000' }), /IDEA_MAX_TOTAL_TOKENS must be/);
  assert.equal(loadLlmConfig({}).maxTotalTokens, 1_500_000);

  const tokenCapped = createUsageTracker({ maxTotalTokens: 50 });
  await assert.rejects(
    runIdeaLoop({ llm: createMockLlm(), tracker: tokenCapped, niche: loadNiche('boardgames'), options: { rounds: 2, ideasPerRound: 5, topK: 2, finalK: 1 } }),
    BudgetExceededError,
  );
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

  const openai = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm', IDEA_EVALUATOR_MODEL: 'big' }), { fetchImpl, retryBaseMs: 1 });
  const schema = { name: 'thing', schema: { type: 'object', properties: {}, required: [], additionalProperties: false } };
  const a = await openai.complete({ agent: 'evaluator', system: 's', user: 'u', maxTokens: 50, schema });
  assert.deepEqual(a, { text: 'hi', usage: { inputTokens: 1, outputTokens: 2 } });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(requests[1].body.model, 'big');
  assert.equal(requests[1].headers.authorization, 'Bearer k');
  assert.deepEqual(requests[1].body.response_format, { type: 'json_schema', json_schema: { name: 'thing', strict: true, schema: schema.schema } });

  const anthropic = createLlmClient(loadLlmConfig({ LLM_PROVIDER: 'anthropic', LLM_API_KEY: 'k', LLM_MODEL: 'm' }), { fetchImpl });
  const b = await anthropic.complete({ agent: 'generator', system: 's', user: 'u', maxTokens: 50, schema });
  assert.deepEqual(b, { text: 'hi', usage: { inputTokens: 3, outputTokens: 4 } });
  assert.equal(requests[2].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[2].headers['x-api-key'], 'k');
  assert.deepEqual(requests[2].body.tool_choice, { type: 'tool', name: 'thing' });
  assert.deepEqual(requests[2].body.tools[0].input_schema, schema.schema);

  const loose = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm', LLM_ENFORCE_SCHEMA: 'false' }), { fetchImpl });
  await loose.complete({ agent: 'generator', system: 's', user: 'u', maxTokens: 50, schema });
  assert.equal(requests[3].body.response_format, undefined);
  assert.match(requests[3].body.messages[1].content, /Respond with JSON only, matching this JSON Schema/);

  assert.throws(() => createLlmClient(loadLlmConfig({})), /LLM_API_KEY/);

  // Web search goes through the Responses API and reports how many searches ran.
  const searchFetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      output: [{ type: 'web_search_call', action: { type: 'search', queries: ['q1', 'q2'], sources: [{ type: 'url', url: 'https://a.example/1' }] } }, { type: 'web_search_call', action: { type: 'open_page', url: 'https://b.example/2' } }, { type: 'message', content: [{ type: 'output_text', text: '{"ideas":[]}' }] }],
      usage: { input_tokens: 9, output_tokens: 8 },
    }), { status: 200 });
  };
  const searching = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm' }), { fetchImpl: searchFetch });
  const c = await searching.complete({ agent: 'generator', system: 's', user: 'u', maxTokens: 50, schema, webSearch: true });
  assert.deepEqual(c, { text: '{"ideas":[]}', usage: { inputTokens: 9, outputTokens: 8, searches: 2 }, search: { queries: ['q1', 'q2'], urls: ['https://a.example/1', 'https://b.example/2'] } });
  assert.deepEqual(requests.at(-1).body.include, ['web_search_call.action.sources']);
  const sent = requests.at(-1);
  assert.equal(sent.url, 'https://api.openai.com/v1/responses');
  assert.deepEqual(sent.body.tools, [{ type: 'web_search' }]);
  assert.equal(sent.body.text.format.name, 'thing');
  await assert.rejects(anthropic.complete({ agent: 'generator', system: 's', user: 'u', maxTokens: 50, webSearch: true }), /only supported/);

  let quotaCalls = 0;
  const broke = createLlmClient(loadLlmConfig({ LLM_API_KEY: 'k', LLM_MODEL: 'm' }), {
    fetchImpl: async () => {
      quotaCalls += 1;
      return new Response('{"error":{"type":"insufficient_quota"}}', { status: 429 });
    },
    retryBaseMs: 1,
  });
  await assert.rejects(broke.complete({ agent: 'generator', system: 's', user: 'u', maxTokens: 5 }), /insufficient_quota/);
  assert.equal(quotaCalls, 1);
});

test('niche configs are validated and generalize beyond board games', () => {
  assert.equal(loadNiche('boardgames').viralTarget.views, 100_000);
  const custom = normalizeNiche({ id: 'chess', name: 'Chess', audience: 'Club players', viralTarget: { views: 5 } });
  assert.deepEqual(custom.viralTarget, { views: 5, likes: 20_000, shares: 20_000 });
  assert.throws(() => normalizeNiche({ id: 'x' }), /missing "name"/);
  assert.throws(() => loadNiche('nope'), /Unknown niche/);
  assert.throws(() => normalizeNiche({ id: '../../etc', name: 'x', audience: 'y' }), /may only contain/);
  assert.deepEqual(parseJsonResponse('noise {"a":1} trailing'), { a: 1 });
});
