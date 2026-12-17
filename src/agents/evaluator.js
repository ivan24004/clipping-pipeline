import { completeJson } from './llm.js';
import { evaluatorPrompt, finalPrompt } from './prompts.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Number(v) : lo));

function pickKnown(list, byId, limit, map) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const idea = byId.get(String(entry?.id));
    if (!idea || seen.has(idea.id)) continue;
    seen.add(idea.id);
    out.push(map(idea, entry));
    if (out.length >= limit) break;
  }
  return out;
}

// Scores one round's ideas and returns the top K with comments plus guidance for the next round.
export async function evaluateRound({ llm, tracker, niche, ideas, topK = 20 }) {
  const byId = new Map(ideas.map((i) => [i.id, i]));
  const { system, user } = evaluatorPrompt({ niche, ideas, topK });
  return completeJson({
    llm,
    tracker,
    request: { agent: 'evaluator', system, user, maxTokens: 800 + topK * 220, meta: { kind: 'evaluate', ids: ideas.map((i) => i.id), topK } },
    validate: (v) => {
      const top = pickKnown(v?.top, byId, topK, (idea, e) => ({
        ...idea,
        evaluation: {
          viralProbability: clamp(e.viralProbability, 0, 100),
          scores: Object.fromEntries(Object.entries(e.scores || {}).map(([k, s]) => [k, clamp(s, 1, 10)])),
          comment: String(e.comment || ''),
        },
      }));
      if (!top.length) throw new Error('no known idea ids in "top"');
      return { top, guidance: String(v.guidance || '') };
    },
  });
}

// Picks the final K ideas for human review from the shortlists of every round.
export async function pickFinal({ llm, tracker, niche, candidates, finalK = 10 }) {
  const byId = new Map(candidates.map((i) => [i.id, i]));
  const { system, user } = finalPrompt({ niche, candidates, finalK });
  return completeJson({
    llm,
    tracker,
    request: { agent: 'evaluator', system, user, maxTokens: 600 + finalK * 250, meta: { kind: 'final', ids: candidates.map((i) => i.id), finalK } },
    validate: (v) => {
      const final = pickKnown(v?.final, byId, finalK, (idea, e) => ({
        ...idea,
        final: {
          viralProbability: clamp(e.viralProbability ?? idea.evaluation.viralProbability, 0, 100),
          rationale: String(e.rationale || ''),
          risks: String(e.risks || ''),
        },
      }));
      if (!final.length) throw new Error('no known idea ids in "final"');
      return final;
    },
  });
}
