import { completeJson } from './llm.js';
import { generatorPrompt } from './prompts.js';
import { AUDIO_MODES, ideasSchema } from './schemas.js';

export const ideaKey = (idea) => String(idea.overlayText || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Normalizes one idea to the schema shape (for providers that do not enforce it) and drops incomplete ones.
function cleanIdea(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = AUDIO_MODES.includes(raw.audio?.mode) ? raw.audio.mode : null;
  const idea = {
    title: str(raw.title),
    overlayText: str(raw.overlayText),
    scene: { description: str(raw.scene?.description), sourceHints: str(raw.scene?.sourceHints) || null },
    // The music idea only applies to the music modes; clip_audio has none.
    audio: { mode, musicIdea: mode === 'clip_audio' ? null : str(raw.audio?.musicIdea) || null },
    caption: str(raw.caption),
    refines: str(raw.refines) || null,
  };
  const audioOk = mode === 'clip_audio' || (mode && idea.audio.musicIdea);
  return idea.overlayText && idea.scene.description && audioOk ? idea : null;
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
        request: { agent: 'generator', system, user, maxTokens: 400 + size * 250, schema: ideasSchema, meta: { kind: 'generate', count: size, round } },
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
