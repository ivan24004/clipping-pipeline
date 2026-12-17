import { completeJson } from './llm.js';
import { evaluatorPrompt, finalPrompt, matchPrompt } from './prompts.js';
import { CLIP_TYPES, evaluationSchema, finalSchema, matchSchema } from './schemas.js';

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

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const int = (v) => (Number.isInteger(v) ? v : null);

// Compares links ignoring the fragment, tracking parameters, a trailing slash, host case, and the case of percent escapes.
function urlKey(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (k.startsWith('utm_')) u.searchParams.delete(k);
    return `${u.host.replace(/^www\./, '').toLowerCase()}${`${u.pathname.replace(/\/+$/, '')}${u.search}`.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase())}`;
  } catch {
    return null;
  }
}

function cleanClip(raw) {
  const clip = {
    source: str(raw?.source),
    type: CLIP_TYPES.includes(raw?.type) ? raw.type : 'unknown',
    season: int(raw?.season),
    episode: int(raw?.episode),
    episodeTitle: str(raw?.episodeTitle) || null,
    sourceUrl: str(raw?.sourceUrl) || null,
    section: {
      startCue: str(raw?.section?.startCue),
      endCue: str(raw?.section?.endCue),
      description: str(raw?.section?.description),
      approxTimestamp: str(raw?.section?.approxTimestamp) || null,
    },
  };
  return clip.source && clip.section.startCue && clip.section.endCue && clip.section.description ? clip : null;
}

// Looks for real footage (and a song, when the idea wants music) matching one idea.
// Returns the idea with `clip` and `audio.music` filled in, or null when nothing was found.
// With web search, the scene only counts when its sourceUrl is a page the search actually returned.
export async function matchIdea({ llm, tracker, niche, idea, webSearch = false }) {
  const { system, user } = matchPrompt({ niche, idea, webSearch });
  return completeJson({
    llm,
    tracker,
    request: { agent: 'evaluator', system, user, maxTokens: 1200, schema: matchSchema, webSearch, meta: { kind: 'match', id: idea.id } },
    validate: (v, res) => {
      if (typeof v?.found !== 'boolean') throw new Error('expected {"found": true|false, ...}');
      const clip = v.found ? cleanClip(v.clip) : null;
      if (!clip) return null;
      const returned = new Set((res?.search?.urls || []).map(urlKey));
      if (!webSearch) clip.sourceUrl = null;
      else if (!clip.sourceUrl || !returned.has(urlKey(clip.sourceUrl))) return null;
      const wantsMusic = idea.audio.mode !== 'clip_audio';
      const music = wantsMusic && str(v.music?.track) && str(v.music?.artist)
        ? { track: str(v.music.track), artist: str(v.music.artist), version: str(v.music.version) || 'original' }
        : null;
      return {
        ...idea,
        clip,
        // A music mode with no song found falls back to the clip's own audio.
        audio: { ...idea.audio, mode: wantsMusic && !music ? 'clip_audio' : idea.audio.mode, music },
        match: { note: str(v.note), queries: res?.search?.queries || [] },
      };
    },
  });
}

// Ranks one round's ideas, then looks for real footage for the best K. Only ideas with a real scene
// are shortlisted, so `top` may be shorter than K or empty.
export async function evaluateRound({ llm, tracker, niche, ideas, topK = 20, webSearch = false, matchConcurrency = 5 }) {
  const byId = new Map(ideas.map((i) => [i.id, i]));
  const { system, user } = evaluatorPrompt({ niche, ideas, topK });
  const { ranked, guidance } = await completeJson({
    llm,
    tracker,
    request: { agent: 'evaluator', system, user, maxTokens: 800 + topK * 250, schema: evaluationSchema, meta: { kind: 'evaluate', ids: ideas.map((i) => i.id), topK } },
    validate: (v) => {
      if (!Array.isArray(v?.top)) throw new Error('expected {"top": [...]}');
      const known = pickKnown(v.top, byId, topK, (idea, e) => ({
        ...idea,
        evaluation: {
          viralProbability: clamp(e.viralProbability, 0, 100),
          scores: Object.fromEntries(Object.entries(e.scores || {}).map(([k, s]) => [k, clamp(s, 1, 10)])),
          comment: String(e.comment || ''),
        },
      }));
      if (v.top.length && !known.length) throw new Error('no known idea ids in "top"');
      return { ranked: known, guidance: String(v.guidance || '') };
    },
  });

  const top = [];
  const unmatched = [];
  for (let i = 0; i < ranked.length; i += matchConcurrency) {
    const chunk = ranked.slice(i, i + matchConcurrency);
    const matched = await Promise.all(chunk.map((idea) => matchIdea({ llm, tracker, niche, idea, webSearch })));
    matched.forEach((m, j) => (m ? top.push(m) : unmatched.push(chunk[j].id)));
  }
  return { top, unmatched, guidance };
}

// Picks the final K ideas for human review from the shortlists of every round.
export async function pickFinal({ llm, tracker, niche, candidates, finalK = 10 }) {
  const byId = new Map(candidates.map((i) => [i.id, i]));
  const { system, user } = finalPrompt({ niche, candidates, finalK });
  return completeJson({
    llm,
    tracker,
    request: { agent: 'evaluator', system, user, maxTokens: 600 + finalK * 250, schema: finalSchema, meta: { kind: 'final', ids: candidates.map((i) => i.id), finalK } },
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
