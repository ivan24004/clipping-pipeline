// Offline stand-in for a real model: lets `--dry-run` and tests exercise the loop without an API key.
export function createMockLlm() {
  let n = 0;
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      const { meta } = request;
      let body;
      if (meta.kind === 'generate') {
        body = {
          ideas: Array.from({ length: meta.count }, () => {
            n += 1;
            return {
              title: `Mock idea ${n}`,
              overlayText: `Mock overlay text ${n}`,
              clip: { source: `Mock Movie ${n % 7}`, type: 'movie', scene: `Placeholder character says line ${n} in the final act` },
              music: { track: `Mock Song ${n % 5}`, artist: 'Mock Artist', version: 'original' },
              caption: `Mock caption ${n}`,
              refines: null,
            };
          }),
        };
      } else if (meta.kind === 'evaluate') {
        body = {
          top: meta.ids.slice(0, meta.topK).map((id, i) => ({
            id,
            viralProbability: 60 - i,
            scores: { hook: 7, shareability: 7, clipFit: 6, originality: 6, feasibility: 8 },
            comment: 'Mock comment: shorten the overlay text.',
          })),
          guidance: 'Mock guidance.',
        };
      } else {
        body = {
          final: meta.ids.slice(0, meta.finalK).map((id, i) => ({ id, viralProbability: 60 - i, rationale: 'Mock rationale.', risks: 'Mock risks.' })),
        };
      }
      const text = JSON.stringify(body);
      return {
        text,
        usage: { inputTokens: Math.ceil((request.system.length + request.user.length) / 4), outputTokens: Math.ceil(text.length / 4) },
      };
    },
  };
}
