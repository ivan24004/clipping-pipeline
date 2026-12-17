#!/usr/bin/env node
import 'dotenv/config';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createLlmClient, createUsageTracker, loadLlmConfig } from './llm.js';
import { createMockLlm } from './mockLlm.js';
import { loadNiche } from './niche.js';
import { DEFAULT_LOOP, runIdeaLoop } from './loop.js';

const { values } = parseArgs({
  options: {
    niche: { type: 'string', default: 'boardgames' },
    rounds: { type: 'string' },
    ideas: { type: 'string' },
    top: { type: 'string' },
    final: { type: 'string' },
    out: { type: 'string' },
    'web-search': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log(`Usage: npm run ideas -- [--niche boardgames|path/to/niche.json] [--rounds ${DEFAULT_LOOP.rounds}] [--ideas ${DEFAULT_LOOP.ideasPerRound}] [--top ${DEFAULT_LOOP.topK}] [--final ${DEFAULT_LOOP.finalK}] [--web-search] [--out dir] [--dry-run]`);
  process.exit(0);
}

const int = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
};

try {
  const niche = loadNiche(values.niche);
  const llmConfig = loadLlmConfig();
  const llm = values['dry-run'] ? createMockLlm() : createLlmClient(llmConfig);
  const tracker = createUsageTracker(llmConfig);
  const options = Object.fromEntries(Object.entries({
    rounds: int(values.rounds, 'rounds'),
    ideasPerRound: int(values.ideas, 'ideas'),
    topK: int(values.top, 'top'),
    finalK: int(values.final, 'final'),
    webSearch: values['web-search'] || llmConfig.webSearch || undefined,
  }).filter(([, v]) => v !== undefined));
  if (options.webSearch && !values['dry-run'] && llmConfig.provider !== 'openai') throw new Error('Web search is only supported with LLM_PROVIDER=openai');
  const outDir = path.resolve(values.out || path.join('data', 'idea-runs', `${niche.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`));

  const result = await runIdeaLoop({ llm, tracker, niche, options, outDir, log: console.log });
  console.log(`\n${result.report}`);
  console.log(`Saved to ${outDir}`);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
