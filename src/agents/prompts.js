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
- Footage is ONLY an existing clip from a real movie, TV show, or stream. No AI-generated video, images, voiceover, or music.
- One on-screen text overlay (aim for 10 words or fewer) supplies the joke/insight by re-contextualizing the clip for the niche.
- Clip reference: it is handed to another agent that must locate the exact footage using only a Google search. Give the source, season/episode/episode title for TV (or streamer, event and date for streams), and the exact section: the named character and quoted line (or specific action) it starts on, the one it ends on, and what literally happens on screen. A cue like "a character reacts" or "someone explains something" identifies nothing; if you cannot name who does what, pick a scene you know better. Use null for a number or timestamp you are not sure of rather than guessing, and only cite scenes you are confident really exist.
- Audio: decide per idea, do not default to one mode. "clip_audio" keeps only the clip's own sound (music is null) and suits scenes whose dialogue or sound is the joke. "music_over_clip" layers a song over the clip's sound. "music_only" mutes the clip and plays only the song and suits reaction shots and scenes that read with the sound off, where a recognizable song adds the punchline. Any song must be a specific existing one (title and artist), either the original or a named existing remix / sped-up / slowed version.

What makes these go viral:
- The first second hooks: the overlay is readable instantly and the clip opens on the reaction, not the setup.
- It names a situation people recognize and want to send to a specific friend.
- The clip is iconic enough to recognize with the sound off; when a song is used it is instantly recognizable and its best-known moment lines up with the punchline.
- It works for people outside the niche and loops cleanly.`;

export function generatorPrompt({ niche, count, feedback, avoidTitles, webSearch = false }) {
  const system = `You are a short-form video idea generator for Instagram Reels.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const parts = [`Generate exactly ${count} distinct Reel ideas. Mix clip types within the niche's clip sources: where they allow movies, use them for at least a third, and include streams where a real, well-known moment fits.`];
  if (webSearch) {
    parts.push('You have web search. Use it before writing: look up candidate scenes (quote pages, episode guides, transcripts, clip uploads) to confirm who says what and in which episode, and look up songs that are popular on Reels right now or strongly tied to the scene. Only propose a clip you confirmed with a search result, and put the confirming page in clip.sourceUrl. The on-screen text and caption are your own writing; do not copy them from the web.');
  }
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
  return { system, user: parts.join('\n\n') };
}

function targetLine(niche) {
  const t = niche.viralTarget;
  return `at least ${t.views.toLocaleString('en-US')} views, ${t.likes.toLocaleString('en-US')} likes, or ${t.shares.toLocaleString('en-US')} shares`;
}

const compactIdea = (i) => ({ id: i.id, title: i.title, overlayText: i.overlayText, clip: i.clip, audio: i.audio, caption: i.caption });

export function evaluatorPrompt({ niche, ideas, topK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}\n\nYou estimate how likely each idea is to reach ${targetLine(niche)}. Judge hook strength in the first second, relatability, shareability ("send this to the friend who..."), how recognizable the clip is, how well the audio choice fits (clip sound, song over it, or song only), and originality. For every idea you list, decide "findable": could another agent reasonably find this exact clip section using only a Google search, given the reference as written? A clip.sourceUrl means the generator confirmed the scene with a web search, which counts in its favor. A show or episode alone is not enough: the cues must name who says or does what, so that a searcher lands on these exact 5-20 seconds and not just the episode. Answer false when the cues are generic and would match many moments, when you doubt the scene exists, or when the episode details look guessed or do not match the show. Shortlist only findable ideas; if fewer than the requested number qualify, return fewer. Be calibrated: most Reels never reach that target, so probabilities above 30 should be rare and reserved for ideas with an iconic clip, audio that fits, and a hook that lands in one second.`;
  const user = [
    `Here are ${ideas.length} ideas:\n${JSON.stringify(ideas.map(compactIdea))}`,
    `Pick up to ${Math.min(topK, ideas.length)} of the best findable ideas, ranked best first, and comment on each with a concrete improvement.`,
  ].join('\n\n');
  return { system, user };
}

export function finalPrompt({ niche, candidates, finalK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator making the final cut for a human reviewer.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const user = [
    `These are the shortlisted ideas from all rounds, with your earlier scores and comments:\n${JSON.stringify(candidates.map((c) => ({ ...compactIdea(c), viralProbability: c.evaluation.viralProbability, findabilityNote: c.evaluation.findabilityNote, comment: c.evaluation.comment })))}`,
    `Pick the ${Math.min(finalK, candidates.length)} ideas most likely to reach ${targetLine(niche)}, ranked best first. Prefer variety: do not pick near-duplicates or two versions of the same idea. Keep probabilities calibrated: most Reels never reach that target.`,
  ].join('\n\n');
  return { system, user };
}
