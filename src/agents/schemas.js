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
  sourceUrl: { ...nullable('string'), description: 'URL of a page your web search returned that confirms this scene (transcript, quote page, wiki, or the video itself); null when you did not search' },
  section: obj({
    startCue: str('Where the 5-20 second section starts: the named character and their quoted line, or the named character and their specific action'),
    endCue: str('Where the section ends: the named character and their quoted line or specific action'),
    description: str('What is literally on screen: which named characters or people, and what they say and do'),
    approxTimestamp: { ...nullable('string'), description: 'Approximate position such as "about 01:12:00" or "cold open"; null when unknown' },
  }),
});

const music = obj({
  track: str('Title of an existing song'),
  artist: str('Artist of that song'),
  version: str('"original", or the named existing remix / sped-up / slowed version'),
});

const audioMode = {
  type: 'string',
  enum: AUDIO_MODES,
  description: 'clip_audio: only the clip\'s own sound, no music. music_over_clip: song layered over the clip\'s sound. music_only: clip muted, only the song.',
};

// Generator output: a broad scene and music idea. The evaluator turns it into real footage and a real song.
export const ideasSchema = {
  name: 'reel_ideas',
  schema: obj({
    ideas: {
      type: 'array',
      items: obj({
        title: str('Short internal name'),
        overlayText: str('Exact on-screen text'),
        scene: obj({
          description: str('The kind of scene the text needs: what happens, the emotion, the reaction it ends on. No exact episode or quote required.'),
          sourceHints: { ...nullable('string'), description: 'Movies, shows or streams where such a scene probably exists; null when you have no suggestion' },
        }),
        audio: obj({
          mode: audioMode,
          musicIdea: { ...nullable('string'), description: 'null when mode is clip_audio; otherwise the kind of song wanted (mood, era, genre) or a suggested existing song' },
        }),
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
        viralProbability: { type: 'integer', description: '0-100' },
        scores: obj({ hook: score, shareability: score, sceneFit: score, audioFit: score, originality: score }),
        comment: str('What works and exactly what to change to raise its chance of going viral'),
      }),
    },
    guidance: str('3-6 sentences on patterns that scored well or badly this round, to steer the next batch'),
  }),
};

// Evaluator output when it looks for real footage and a real song matching one idea.
export const matchSchema = {
  name: 'scene_match',
  schema: obj({
    found: { type: 'boolean', description: 'true only when a real, specific scene matching the idea was identified' },
    note: str('One or two sentences: what was found and how to search for it, or why nothing fits'),
    clip: { anyOf: [{ type: 'null' }, clip], description: 'The real scene; null when found is false' },
    music: { anyOf: [{ type: 'null' }, music], description: 'The real song for the idea\'s music; null when the idea uses clip_audio or no fitting song was found' },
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
