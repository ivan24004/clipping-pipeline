import { completeJson } from './llm.js';
import { AUDIO_MODES, CLIP_TYPES, ideasSchema } from './schemas.js';

const bullets = (items) => items.map((i) => `- ${i}`).join('\n');
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const int = (v) => (Number.isInteger(v) ? v : null);

const MODE_ASK = {
  music_only: '"music_only" (clip muted, only the song)',
  clip_audio: '"clip_audio" (only the clip\'s own sound, music null)',
  music_over_clip: '"music_over_clip" (song layered over the clip\'s sound)',
};

export function ideasPrompt({ niche, perMode }) {
  const system = [
    'You write Instagram Reel ideas for a niche account.',
    `Niche: ${niche.name}`,
    `Audience: ${niche.audience}`,
    `Tone: ${niche.tone}`,
    niche.themes.length ? `Themes that resonate:\n${bullets(niche.themes)}` : '',
    niche.clipSources.length ? `Clip sources to draw from:\n${bullets(niche.clipSources)}` : '',
    niche.avoid.length ? `Avoid:\n${bullets(niche.avoid)}` : '',
    `
Format: a 5-20 second vertical Reel made only of an existing clip from a real movie, TV show or stream, one on-screen text overlay, and optionally an existing song. Nothing AI-generated.
- The text must be about ${niche.topic}. The clip can be any clip, about ${niche.topic} or not, as long as it fits the text.
- Prefer clips and music that this audience is also likely to love (the films, shows, streams and artists it overlaps with).
- One story: the clip, the text and the song must work as a single joke or moment. The text sets up the situation, the clip is the reaction or payoff to exactly that situation, and the song's mood or best-known lyric says the same thing. If any one of the three could be swapped out without weakening the idea, pick a different one. In whyItWorks, say in one sentence how the three connect.
- With "music_over_clip" both the clip's dialogue and the song are heard together, so pick a clip whose spoken line matters and a song that supports that line without competing with it, and set musicVolume so every word of the dialogue is still easy to understand (the more talking, the lower the song).
- Voice: write the on-screen text and caption the way this audience actually posts, not like ad copy. If the audience is young, use the casual phrasing and current slang they use for this topic, only where it sounds natural; do not stack slang or use terms that are already dated.
- The clip must be real and searchable: a well-known, specific scene that someone can find with one Google or YouTube search. Only name scenes, episodes and quotes you are confident exist; leave season/episode null when unsure instead of guessing.
- Music must be an existing song (original, or a named existing remix / sped-up / slowed version).
- Aim for maximum chance of going viral: a hook readable in one second, a situation people send to a specific friend, an iconic clip, a recognizable song whose best-known moment lands on the punchline.`,
  ].filter(Boolean).join('\n');
  const user = [
    `Give exactly ${perMode * AUDIO_MODES.length} ideas, in this order:`,
    ...AUDIO_MODES.map((m) => `- ${perMode} with audio mode ${MODE_ASK[m]}`),
    `Use ${perMode * AUDIO_MODES.length} different clip sources.`,
  ].join('\n');
  return { system, user };
}

export const DEFAULT_MUSIC_VOLUME = 35;
const musicVolume = (v) => (Number.isFinite(v) ? Math.min(100, Math.max(10, Math.round(v))) : DEFAULT_MUSIC_VOLUME);

// Normalizes one idea to the schema shape (for providers that do not enforce it); null when incomplete.
function cleanIdea(raw) {
  const mode = AUDIO_MODES.includes(raw?.audio?.mode) ? raw.audio.mode : null;
  const m = raw?.audio?.music;
  const music = mode !== 'clip_audio' && str(m?.track) && str(m?.artist)
    ? { track: str(m.track), artist: str(m.artist), version: str(m.version) || 'original' }
    : null;
  const c = raw?.clip;
  const idea = {
    overlayText: str(raw?.overlayText),
    clip: {
      source: str(c?.source),
      type: CLIP_TYPES.includes(c?.type) ? c.type : 'unknown',
      season: int(c?.season),
      episode: int(c?.episode),
      episodeTitle: str(c?.episodeTitle) || null,
      startCue: str(c?.startCue),
      endCue: str(c?.endCue),
      description: str(c?.description),
      searchQuery: str(c?.searchQuery),
    },
    audio: { mode, music, musicVolume: mode === 'music_over_clip' && music ? musicVolume(raw?.audio?.musicVolume) : null },
    caption: str(raw?.caption),
    whyItWorks: str(raw?.whyItWorks),
  };
  const { clip } = idea;
  const complete = idea.overlayText && clip.source && clip.startCue && clip.endCue && clip.description && clip.searchQuery && mode && (mode === 'clip_audio' || music);
  return complete ? idea : null;
}

// One LLM call returning `perMode` ideas for each audio mode. The call is repeated once when the
// reply is not valid JSON or a mode comes back short.
export async function generateIdeas({ llm, tracker, niche, perMode = 3 }) {
  const { system, user } = ideasPrompt({ niche, perMode });
  const total = perMode * AUDIO_MODES.length;
  return completeJson({
    llm,
    tracker,
    request: { system, user, maxTokens: 1000 + total * 600, schema: ideasSchema, meta: { perMode } },
    validate: (v) => {
      const list = Array.isArray(v) ? v : v?.ideas;
      if (!Array.isArray(list)) throw new Error('expected {"ideas": [...]}');
      const clean = list.map(cleanIdea).filter(Boolean);
      const ideas = AUDIO_MODES.flatMap((mode) => {
        const ofMode = clean.filter((i) => i.audio.mode === mode).slice(0, perMode);
        if (ofMode.length < perMode) throw new Error(`expected ${perMode} complete "${mode}" ideas, got ${ofMode.length}`);
        return ofMode;
      });
      return ideas.map((idea, i) => ({ id: `idea-${String(i + 1).padStart(2, '0')}`, ...idea }));
    },
  });
}

const AUDIO_LABEL = { music_only: 'song only, clip muted', clip_audio: "clip's own sound, no music", music_over_clip: 'song over the clip\'s sound' };

export function renderReport({ niche, ideas, usage, model }) {
  const lines = [
    `# ${niche.name}: ${ideas.length} Reel ideas`,
    '',
    `Model: ${model}. Tokens used: ${usage.totalTokens.toLocaleString('en-US')}${usage.costUsd != null ? ` (about $${usage.costUsd})` : ''}.`,
    '',
    'Clips and songs were named from the model\'s memory and have not been checked. Verify each clip and check usage rights before editing. The structured version is in ideas.json.',
    '',
  ];
  ideas.forEach((idea, i) => {
    const { clip, audio } = idea;
    const ep = clip.season != null && clip.episode != null ? ` S${clip.season}E${clip.episode}` : '';
    lines.push(
      `## ${i + 1}. ${idea.overlayText}`,
      '',
      `- **Clip:** ${clip.source}${ep}${clip.episodeTitle ? ` "${clip.episodeTitle}"` : ''} (${clip.type}): ${clip.description}`,
      `- **Section:** from "${clip.startCue}" to "${clip.endCue}"`,
      `- **Search:** ${clip.searchQuery}`,
      `- **Audio:** ${AUDIO_LABEL[audio.mode]}${audio.music ? `: ${audio.music.track} by ${audio.music.artist} (${audio.music.version})` : ''}${audio.musicVolume ? `, song at ${audio.musicVolume}% of the clip's volume` : ''}`,
      `- **Caption:** ${idea.caption}`,
      `- **Why it works:** ${idea.whyItWorks}`,
      '',
    );
  });
  return lines.join('\n');
}
