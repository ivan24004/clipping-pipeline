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
- One on-screen text overlay (aim for 10 words or fewer) supplies the joke/insight by re-contextualizing the clip for the niche.
- Named scene: state exactly which scene it is (who is in it, what is said or done, and the episode or point in the film when you know it). Never write "any episode", "a scene where", "find a moment", or leave the choice to the editor.
- Only cite scenes you are confident really exist. Prefer iconic, widely memed scenes that people recognize with the sound off.
- Music: one specific existing song (title and artist), either the original or a named existing remix / sped-up / slowed version of it. No mood-only descriptions and no AI-generated music.

What makes these go viral:
- The first second hooks: the overlay is readable instantly and the clip opens on the reaction, not the setup.
- It names a situation people recognize and want to send to a specific friend.
- The clip and the song are both instantly recognizable, and the song's best-known moment lines up with the punchline.
- It works for people outside the niche and loops cleanly.`;

export function generatorPrompt({ niche, count, feedback, avoidTitles }) {
  const system = `You are a short-form video idea generator for Instagram Reels.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const parts = [`Generate exactly ${count} distinct Reel ideas. Mix clip types within the niche's clip sources: where they allow movies, use them for at least a third, and include streams where a real, well-known moment fits.`];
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
    'Respond with JSON only: {"ideas":[{"title":"short internal name","overlayText":"exact on-screen text","clip":{"source":"title of movie/show/stream","type":"movie|tv|stream","scene":"the named scene: who, what is said or done, episode or point in the film"},"music":{"track":"song title","artist":"artist","version":"original, or the named remix / sped-up / slowed version"},"caption":"post caption","refines":"id of the idea this improves, or null"}]}',
  );
  return { system, user: parts.join('\n\n') };
}

function targetLine(niche) {
  const t = niche.viralTarget;
  return `at least ${t.views.toLocaleString('en-US')} views, ${t.likes.toLocaleString('en-US')} likes, or ${t.shares.toLocaleString('en-US')} shares`;
}

const compactIdea = (i) => ({ id: i.id, title: i.title, overlayText: i.overlayText, clip: i.clip, music: i.music, caption: i.caption });

export function evaluatorPrompt({ niche, ideas, topK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}\n\nYou estimate how likely each idea is to reach ${targetLine(niche)}. Judge hook strength in the first second, relatability, shareability ("send this to the friend who..."), how recognizable the clip is, how well the song fits and how recognizable it is, originality, and feasibility (the clip must really exist and be findable). Do not shortlist an idea whose scene is not specifically named, whose scene you doubt exists, or whose music is not a real existing song, unless too few ideas pass; then include the least bad ones, score their feasibility low, and say what is wrong. Always return at least one idea. Be calibrated: most Reels never reach that target, so probabilities above 30 should be rare and reserved for ideas with an iconic clip, a recognizable song, and a hook that lands in one second.`;
  const user = [
    `Here are ${ideas.length} ideas:\n${JSON.stringify(ideas.map(compactIdea))}`,
    `Pick the best ${Math.min(topK, ideas.length)}, ranked best first, and comment on each with a concrete improvement.`,
    'Respond with JSON only: {"top":[{"id":"idea id","viralProbability":0-100,"scores":{"hook":1-10,"shareability":1-10,"clipFit":1-10,"audioFit":1-10,"originality":1-10,"feasibility":1-10},"comment":"what works and exactly what to change to raise its chance of going viral"}],"guidance":"3-6 sentences on patterns that scored well or badly this round, to steer the next batch"}',
  ].join('\n\n');
  return { system, user };
}

export function finalPrompt({ niche, candidates, finalK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator making the final cut for a human reviewer.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const user = [
    `These are the shortlisted ideas from all rounds, with your earlier scores and comments:\n${JSON.stringify(candidates.map((c) => ({ ...compactIdea(c), viralProbability: c.evaluation.viralProbability, comment: c.evaluation.comment })))}`,
    `Pick the ${Math.min(finalK, candidates.length)} ideas most likely to reach ${targetLine(niche)}, ranked best first. Prefer variety: do not pick near-duplicates or two versions of the same idea. Keep probabilities calibrated: most Reels never reach that target.`,
    'Respond with JSON only: {"final":[{"id":"idea id","viralProbability":0-100,"rationale":"why this is worth a human\'s time","risks":"what could stop it (clip hard to find, rights, niche too narrow...)"}]}',
  ].join('\n\n');
  return { system, user };
}
