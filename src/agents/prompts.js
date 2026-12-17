const bullets = (items) => items.map((i) => `- ${i}`).join('\n');

function nicheBlock(niche) {
  return [
    `Niche: ${niche.name}`,
    `Audience: ${niche.audience}`,
    `Tone: ${niche.tone}`,
    niche.themes.length ? `Themes that resonate:\n${bullets(niche.themes)}` : '',
    niche.clipSources.length ? `Allowed clip sources:\n${bullets(niche.clipSources)}` : '',
    niche.avoid.length ? `Avoid:\n${bullets(niche.avoid)}` : '',
  ].filter(Boolean).join('\n');
}

const FORMAT_RULES = `Video format (hard rules):
- 5-20 second vertical Instagram Reel.
- Footage is ONLY an existing clip from a real movie, TV show, or stream. No AI-generated video, images, or voiceover.
- One short on-screen text overlay supplies the joke/insight by re-contextualizing the clip for the niche.
- Background music is an existing track or a mood description.
- Only cite scenes you are confident really exist; describe them precisely enough for a human editor to find.`;

export function generatorPrompt({ niche, count, feedback, avoidTitles }) {
  const system = `You are a short-form video idea generator for Instagram Reels.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const parts = [`Generate exactly ${count} distinct Reel ideas.`];
  if (feedback) {
    parts.push(
      `Evaluator guidance from the previous round:\n${feedback.guidance || '(none)'}`,
      `Best ideas from the previous round with evaluator comments:\n${JSON.stringify(feedback.top)}`,
      'About a third of your ideas should be improved versions of those (apply the comments); the rest must be new angles that follow the guidance.',
    );
  }
  if (avoidTitles?.length) {
    parts.push(`Do not repeat these already-proposed ideas:\n${avoidTitles.join(' | ')}`);
  }
  parts.push(
    'Respond with JSON only: {"ideas":[{"title":"short internal name","overlayText":"exact on-screen text","clip":{"source":"title of movie/show/stream","type":"movie|tv|stream","scene":"which scene and what happens"},"music":"track or mood","caption":"post caption","refines":"id of the idea this improves, or null"}]}',
  );
  return { system, user: parts.join('\n\n') };
}

function targetLine(niche) {
  const t = niche.viralTarget;
  return `at least ${t.views.toLocaleString('en-US')} views, ${t.likes.toLocaleString('en-US')} likes, or ${t.shares.toLocaleString('en-US')} shares`;
}

const compactIdea = (i) => ({ id: i.id, title: i.title, overlayText: i.overlayText, clip: i.clip, music: i.music, caption: i.caption });

export function evaluatorPrompt({ niche, ideas, topK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}\n\nYou estimate how likely each idea is to reach ${targetLine(niche)}. Judge hook strength in the first second, relatability, shareability ("send this to the friend who..."), how recognizable the clip is, originality, and feasibility (the clip must really exist and be findable). Penalize ideas whose scene you doubt exists.`;
  const user = [
    `Here are ${ideas.length} ideas:\n${JSON.stringify(ideas.map(compactIdea))}`,
    `Pick the best ${Math.min(topK, ideas.length)}, ranked best first, and comment on each with a concrete improvement.`,
    'Respond with JSON only: {"top":[{"id":"idea id","viralProbability":0-100,"scores":{"hook":1-10,"shareability":1-10,"clipFit":1-10,"originality":1-10,"feasibility":1-10},"comment":"what works and exactly what to change"}],"guidance":"3-6 sentences on patterns that scored well or badly this round, to steer the next batch"}',
  ].join('\n\n');
  return { system, user };
}

export function finalPrompt({ niche, candidates, finalK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator making the final cut for a human reviewer.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const user = [
    `These are the shortlisted ideas from all rounds, with your earlier scores and comments:\n${JSON.stringify(candidates.map((c) => ({ ...compactIdea(c), viralProbability: c.evaluation.viralProbability, comment: c.evaluation.comment })))}`,
    `Pick the ${Math.min(finalK, candidates.length)} ideas most likely to reach ${targetLine(niche)}, ranked best first. Prefer variety: do not pick near-duplicates or two versions of the same idea.`,
    'Respond with JSON only: {"final":[{"id":"idea id","viralProbability":0-100,"rationale":"why this is worth a human\'s time","risks":"what could stop it (clip hard to find, rights, niche too narrow...)"}]}',
  ].join('\n\n');
  return { system, user };
}
