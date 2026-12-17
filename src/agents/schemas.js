// JSON Schema for the model's reply. It is sent to the model API as an enforced output format
// (OpenAI strict structured outputs / Anthropic forced tool call), so every field is required
// and optional values are expressed as nullable.

const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const nullable = (type, description) => ({ type: [type, 'null'], description });
const str = (description) => ({ type: 'string', description });

export const AUDIO_MODES = ['music_only', 'clip_audio', 'music_over_clip'];
export const CLIP_TYPES = ['movie', 'tv', 'stream'];

export const ideasSchema = {
  name: 'reel_ideas',
  schema: obj({
    ideas: {
      type: 'array',
      items: obj({
        overlayText: str('Exact on-screen text, 10 words or fewer'),
        clip: obj({
          source: str('Title of the movie or show; for a stream, the channel and event'),
          type: { type: 'string', enum: CLIP_TYPES },
          season: nullable('integer', 'TV season; null for movies/streams or when unsure'),
          episode: nullable('integer', 'TV episode; null for movies/streams or when unsure'),
          episodeTitle: nullable('string', 'Episode title; null when not applicable or unsure'),
          startCue: str('Where the 5-20 second section starts: named character and quoted line or specific action'),
          endCue: str('Where it ends: named character and quoted line or specific action'),
          description: str('What is literally on screen'),
          searchQuery: str('The Google or YouTube search that finds this exact clip'),
        }),
        audio: obj({
          mode: {
            type: 'string',
            enum: AUDIO_MODES,
            description: 'music_only: clip muted, only the song. clip_audio: only the clip\'s own sound, no music. music_over_clip: song layered over the clip\'s sound.',
          },
          music: {
            anyOf: [
              { type: 'null' },
              obj({ track: str('Existing song title'), artist: str('Artist'), version: str('"original" or a named existing remix / sped-up / slowed version') }),
            ],
            description: 'null for clip_audio',
          },
          musicVolume: nullable('integer', 'Only for music_over_clip, otherwise null: how loud the song is next to the clip\'s own sound, 10-100 (100 = as loud as the dialogue). 15-30 when the clip is mostly talking, 35-60 when it is one short line or a reaction. The dialogue must stay easy to understand.'),
        }),
        caption: str('Post caption'),
        whyItWorks: str("One sentence: how the clip, text and song connect, and why this audience would share it"),
      }),
    },
  }),
};
