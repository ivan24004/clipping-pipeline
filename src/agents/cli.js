#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createLlmClient, createUsageTracker, loadLlmConfig } from './llm.js';
import { createMockLlm } from './mockLlm.js';
import { loadNiche } from './niche.js';
import { generateIdeas, renderReport } from './generator.js';

const { values } = parseArgs({
  options: {
    niche: { type: 'string', default: 'boardgames' },
    'per-mode': { type: 'string', default: '3' },
    out: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log('Usage: npm run ideas -- [--niche boardgames|breakup|path/to/niche.json] [--per-mode 3] [--out dir] [--dry-run]');
  process.exit(0);
}

try {
  const perMode = Number(values['per-mode']);
  if (!Number.isInteger(perMode) || perMode < 1 || perMode > 20) throw new Error('--per-mode must be an integer from 1 to 20');
  const niche = loadNiche(values.niche);
  const llmConfig = loadLlmConfig();
  const llm = values['dry-run'] ? createMockLlm() : createLlmClient(llmConfig);
  const tracker = createUsageTracker(llmConfig);
  const outDir = path.resolve(values.out || path.join('data', 'idea-runs', `${niche.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`));

  const ideas = await generateIdeas({ llm, tracker, niche, perMode });
  const usage = tracker.summary();
  const model = values['dry-run'] ? 'mock' : llmConfig.model;
  const report = renderReport({ niche, ideas, usage, model });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'ideas.json'), JSON.stringify({ niche: niche.id, model, usage, ideas }, null, 2));
  fs.writeFileSync(path.join(outDir, 'report.md'), report);
  console.log(report);
  console.log(`Saved to ${outDir}`);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
