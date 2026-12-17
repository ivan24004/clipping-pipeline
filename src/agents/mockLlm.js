import { AUDIO_MODES } from './schemas.js';

// Offline stand-in for a real model: lets `--dry-run` and tests run without an API key.
export function createMockLlm() {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      let n = 0;
      const ideas = AUDIO_MODES.flatMap((mode) => Array.from({ length: request.meta.perMode }, () => {
        n += 1;
        return {
          overlayText: `Mock overlay text ${n}`,
          clip: {
            source: `Mock Movie ${n}`, type: 'movie', season: null, episode: null, episodeTitle: null,
            startCue: 'Placeholder line', endCue: 'Placeholder reaction', description: 'Placeholder character says the line', searchQuery: `mock movie ${n} placeholder line scene`,
          },
          audio: { mode, music: mode === 'clip_audio' ? null : { track: 'Mock Song', artist: 'Mock Artist', version: 'original' }, musicVolume: mode === 'music_over_clip' ? 30 : null },
          caption: `Mock caption ${n}`,
          whyItWorks: 'Mock reason.',
        };
      }));
      const text = JSON.stringify({ ideas });
      return { text, usage: { inputTokens: Math.ceil((request.system.length + request.user.length) / 4), outputTokens: Math.ceil(text.length / 4) } };
    },
  };
}
