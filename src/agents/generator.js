import { completeJson } from './llm.js';
import { generatorPrompt } from './prompts.js';
import { AUDIO_MODES, CLIP_TYPES, ideasSchema } from './schemas.js';

export const ideaKey = (idea) => String(idea.overlayText || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const int = (v) => (Number.isInteger(v) ? v : null);

// Normalizes one idea to the schema shape (for providers that do not enforce it) and drops incomplete ones.
// A source URL only counts when the generator could search, and is then required.
function cleanIdea(raw, webSearch = false) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = AUDIO_MODES.includes(raw.audio?.mode) ? raw.audio.mode : null;
  const music = mode !== 'clip_audio' && str(raw.audio?.music?.track) && str(raw.audio?.music?.artist)
    ? { track: str(raw.audio.music.track), artist: str(raw.audio.music.artist), version: str(raw.audio.music.version) || 'original' }
    : null;
  const idea = {
    title: str(raw.title),
    overlayText: str(raw.overlayText),
    clip: {
      source: str(raw.clip?.source),
      type: CLIP_TYPES.includes(raw.clip?.type) ? raw.clip.type : 'unknown',
      season: int(raw.clip?.season),
      episode: int(raw.clip?.episode),
      episodeTitle: str(raw.clip?.episodeTitle) || null,
      sourceUrl: webSearch && /^https?:\/\//i.test(str(raw.clip?.sourceUrl)) ? str(raw.clip.sourceUrl) : null,
      section: {
        startCue: str(raw.clip?.section?.startCue),
        endCue: str(raw.clip?.section?.endCue),
        description: str(raw.clip?.section?.description),
        approxTimestamp: str(raw.clip?.section?.approxTimestamp) || null,
      },
    },
    audio: { mode, music },
    caption: str(raw.caption),
    refines: str(raw.refines) || null,
  };
  const hasSection = idea.clip.section.startCue && idea.clip.section.endCue && idea.clip.section.description;
  // A music mode needs a song; clip_audio needs none.
  const audioOk = mode === 'clip_audio' || (mode && music);
  return idea.overlayText && idea.clip.source && hasSection && audioOk && (!webSearch || idea.clip.sourceUrl) ? idea : null;
}

// Generates `count` unique ideas in parallel batches, topping up when batches come back short or duplicated.
export async function generateIdeas({ llm, tracker, niche, round, count, batchSize = 25, feedback = null, seenKeys = new Set(), avoidTitles = [], maxPasses = 3, webSearch = false }) {
  const ideas = [];
  const keys = new Set(seenKeys);

  for (let pass = 0; pass < maxPasses && ideas.length < count; pass += 1) {
    const missing = count - ideas.length;
    const batches = [];
    for (let left = missing; left > 0; left -= batchSize) batches.push(Math.min(batchSize, left));
    const titlesToAvoid = [...avoidTitles, ...ideas.map((i) => i.title)].slice(-400);

    const results = await Promise.all(batches.map((size) => {
      const { system, user } = generatorPrompt({ niche, count: size, feedback, avoidTitles: titlesToAvoid, webSearch });
      return completeJson({
        llm,
        tracker,
        request: { agent: 'generator', system, user, maxTokens: 400 + size * 400, schema: ideasSchema, webSearch, meta: { kind: 'generate', count: size, round } },
        validate: (v) => {
          const list = Array.isArray(v) ? v : v?.ideas;
          if (!Array.isArray(list)) throw new Error('expected {"ideas": [...]}');
          return list;
        },
      });
    }));

    for (const raw of results.flat()) {
      const idea = cleanIdea(raw, webSearch);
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
