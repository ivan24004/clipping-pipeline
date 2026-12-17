// JSON Schemas for the messages the agents exchange. They are sent to the model API as an enforced
// output format (OpenAI strict structured outputs / Anthropic forced tool call), so every field
// is required and optional values are expressed as nullable.

const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const nullable = (type) => ({ type: [type, 'null'] });
const str = (description) => ({ type: 'string', description });

export const AUDIO_MODES = ['clip_audio', 'music_over_clip', 'music_only'];
export const CLIP_TYPES = ['movie', 'tv', 'stream'];

const clip = obj({
  source: str('Title of the movie or show; for a stream, the streamer or channel and the event'),
  type: { type: 'string', enum: CLIP_TYPES },
  season: { ...nullable('integer'), description: 'TV season number; null for movies/streams or when unsure' },
  episode: { ...nullable('integer'), description: 'TV episode number; null for movies/streams or when unsure' },
  episodeTitle: { ...nullable('string'), description: 'Episode title, or the stream/video title and date; null when not applicable or unsure' },
  sourceUrl: { ...nullable('string'), description: 'URL of a page you found by web search that confirms this scene (quote page, wiki, transcript, or the video itself); null when you did not search' },
  section: obj({
    startCue: str('Where the 5-20 second section starts: the named character and their quoted line, or the named character and their specific action'),
    endCue: str('Where the section ends: the named character and their quoted line or specific action'),
    description: str('What is literally on screen: which named characters or people, and what they say and do. Not why it fits the niche.'),
    approxTimestamp: { ...nullable('string'), description: 'Approximate position such as "about 01:12:00" or "cold open"; null when unknown' },
  }),
});

const audio = obj({
  mode: {
    type: 'string',
    enum: AUDIO_MODES,
    description: 'clip_audio: only the clip\'s own sound, no music. music_over_clip: song layered over the clip\'s sound. music_only: clip muted, only the song.',
  },
  music: {
    anyOf: [
      { type: 'null' },
      obj({
        track: str('Title of an existing song'),
        artist: str('Artist of that song'),
        version: str('"original", or the named existing remix / sped-up / slowed version'),
      }),
    ],
    description: 'null when mode is clip_audio; otherwise the existing song to use',
  },
});

export const ideasSchema = {
  name: 'reel_ideas',
  schema: obj({
    ideas: {
      type: 'array',
      items: obj({
        title: str('Short internal name'),
        overlayText: str('Exact on-screen text'),
        clip,
        audio,
        caption: str('Post caption'),
        refines: { ...nullable('string'), description: 'Id of the earlier idea this improves, or null' },
      }),
    },
  }),
};

const score = { type: 'integer', description: '1-10' };

export const evaluationSchema = {
  name: 'round_evaluation',
  schema: obj({
    top: {
      type: 'array',
      items: obj({
        id: str('Idea id'),
        findable: { type: 'boolean', description: 'Could another agent reasonably find this exact clip section using only a Google search?' },
        findabilityNote: str('One sentence: why it is or is not findable, e.g. what to search for'),
        viralProbability: { type: 'integer', description: '0-100' },
        scores: obj({ hook: score, shareability: score, clipFit: score, audioFit: score, originality: score }),
        comment: str('What works and exactly what to change to raise its chance of going viral'),
      }),
    },
    guidance: str('3-6 sentences on patterns that scored well or badly this round, to steer the next batch'),
  }),
};

export const finalSchema = {
  name: 'final_selection',
  schema: obj({
    final: {
      type: 'array',
      items: obj({
        id: str('Idea id'),
        viralProbability: { type: 'integer', description: '0-100' },
        rationale: str('Why this is worth a human\'s time'),
        risks: str('What could stop it (rights, niche too narrow, weak hook...)'),
      }),
    },
  }),
};
