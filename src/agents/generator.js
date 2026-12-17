import { completeJson } from './llm.js';
import { generatorPrompt } from './prompts.js';

const CLIP_TYPES = new Set(['movie', 'tv', 'stream']);

// Scene descriptions that leave the choice of footage to the editor are not named scenes.
const VAGUE_SCENE = /\b(any|some) (episode|scene|moment|clip)\b|\bfind (a|an|the|any|one) (scene|episode|moment|clip)\b|\b(a|an|any|the) (scene|episode|moment|clip) (where|in which|when|featuring)\b|\beditor (chooses|picks|can)\b|\bpick (a|an|the|any|one) (scene|episode|moment|clip)\b/i;

export const ideaKey = (idea) => String(idea.overlayText || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

function cleanIdea(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const idea = {
    title: str(raw.title),
    overlayText: str(raw.overlayText),
    clip: {
      source: str(raw.clip?.source),
      type: CLIP_TYPES.has(raw.clip?.type) ? raw.clip.type : 'unknown',
      scene: str(raw.clip?.scene),
    },
    music: { track: str(raw.music?.track), artist: str(raw.music?.artist), version: str(raw.music?.version) || 'original' },
    caption: str(raw.caption),
    refines: str(raw.refines) || null,
  };
  const namedScene = idea.clip.scene && !VAGUE_SCENE.test(idea.clip.scene);
  return idea.overlayText && idea.clip.source && namedScene && idea.music.track && idea.music.artist ? idea : null;
}

// Generates `count` unique ideas in parallel batches, topping up when batches come back short or duplicated.
export async function generateIdeas({ llm, tracker, niche, round, count, batchSize = 25, feedback = null, seenKeys = new Set(), avoidTitles = [], maxPasses = 3 }) {
  const ideas = [];
  const keys = new Set(seenKeys);

  for (let pass = 0; pass < maxPasses && ideas.length < count; pass += 1) {
    const missing = count - ideas.length;
    const batches = [];
    for (let left = missing; left > 0; left -= batchSize) batches.push(Math.min(batchSize, left));
    const titlesToAvoid = [...avoidTitles, ...ideas.map((i) => i.title)].slice(-400);

    const results = await Promise.all(batches.map((size) => {
      const { system, user } = generatorPrompt({ niche, count: size, feedback, avoidTitles: titlesToAvoid });
      return completeJson({
        llm,
        tracker,
        request: { agent: 'generator', system, user, maxTokens: 400 + size * 260, meta: { kind: 'generate', count: size, round } },
        validate: (v) => {
          const list = Array.isArray(v) ? v : v?.ideas;
          if (!Array.isArray(list)) throw new Error('expected {"ideas": [...]}');
          return list;
        },
      });
    }));

    for (const raw of results.flat()) {
      const idea = cleanIdea(raw);
      if (!idea || ideas.length >= count) continue;
      const key = ideaKey(idea);
      if (!key || keys.has(key)) continue;
      keys.add(key);
      ideas.push({ id: `r${round}-${String(ideas.length + 1).padStart(3, '0')}`, round, ...idea });
    }
  }

  if (!ideas.length) throw new Error(`Generator produced no usable ideas in round ${round}`);
  return ideas;
}
