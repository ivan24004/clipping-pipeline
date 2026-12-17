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
- Scene: the generator describes the kind of scene the text needs (what happens, the emotion, the reaction it lands on) and may hint at movies, shows or streams where it likely exists. It does not need an exact episode or quote; the evaluator then looks for real footage that matches.
- Audio: decide per idea, do not default to one mode. "clip_audio" keeps only the clip's own sound (no music) and suits scenes whose dialogue or sound is the joke. "music_over_clip" layers a song over the clip's sound. "music_only" mutes the clip and plays only the song and suits reaction shots and scenes that read with the sound off, where a recognizable song adds the punchline. The generator gives a music idea (mood, era, genre, or a suggested existing song); the evaluator picks the real song, which must be an existing one, either the original or a named existing remix / sped-up / slowed version.

What makes these go viral:
- The first second hooks: the overlay is readable instantly and the clip opens on the reaction, not the setup.
- It names a situation people recognize and want to send to a specific friend.
- The clip is iconic enough to recognize with the sound off; when a song is used it is instantly recognizable and its best-known moment lines up with the punchline.
- It works for people outside the niche and loops cleanly.`;

export function generatorPrompt({ niche, count, feedback, avoidTitles }) {
  const system = `You are a short-form video idea generator for Instagram Reels.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const parts = [`Generate exactly ${count} distinct Reel ideas. For each, write the on-screen text and caption, describe the scene it needs, and choose the audio. Describe scenes that plausibly exist in well-known footage: a scene nobody can find is worthless. Mix clip types within the niche's clip sources.`];
  if (feedback) {
    parts.push(
      `Evaluator guidance from the previous round:\n${feedback.guidance || '(none)'}`,
      `Best ideas from the previous round, with the real scene and song the evaluator found for each and its comments:\n${JSON.stringify(feedback.top)}`,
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

const compactIdea = (i) => ({ id: i.id, title: i.title, overlayText: i.overlayText, scene: i.scene, ...(i.clip && { clip: i.clip }), audio: i.audio, caption: i.caption });

export function evaluatorPrompt({ niche, ideas, topK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}\n\nYou estimate how likely each idea is to reach ${targetLine(niche)}. Judge hook strength in the first second, relatability, shareability ("send this to the friend who..."), how likely it is that iconic, recognizable footage of the described scene exists, how well the audio choice fits (clip sound, song over it, or song only), and originality. Be calibrated: most Reels never reach that target, so probabilities above 30 should be rare and reserved for ideas with an iconic scene, audio that fits, and a hook that lands in one second.`;
  const user = [
    `Here are ${ideas.length} ideas:\n${JSON.stringify(ideas.map(compactIdea))}`,
    `Pick the ${Math.min(topK, ideas.length)} best ideas, ranked best first, and comment on each with a concrete improvement. Real footage is searched for afterwards, so prefer ideas whose scene you expect can be found.`,
  ].join('\n\n');
  return { system, user };
}

// Asks the evaluator to turn one idea's broad scene and music idea into real footage and a real song.
export function matchPrompt({ niche, idea, webSearch = false }) {
  const how = webSearch
    ? 'You have web search and must use it. First think of the best-known real scenes that fit, then search (transcripts, quote pages, episode guides, clip uploads) to confirm the one you pick: which movie or episode, who says or does what. Run a separate search for the song when the idea wants music. Report only what a search result confirms, and set clip.sourceUrl to the confirming page, copied exactly from your search results.'
    : 'You have no web search, so rely only on scenes you are confident really exist, and set clip.sourceUrl to null.';
  const system = `You find real footage and real songs for Instagram Reel ideas.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}\n\nYou are given one idea with a broad scene description and a music idea. Decide whether a real scene from an existing movie, TV show, or stream matches it, and name it precisely enough that another agent can locate the exact 5-20 seconds with only a Google search: source, season/episode/episode title for TV (or streamer, event and date for streams), the named character and quoted line (or specific action) the section starts on, the one it ends on, and what literally happens on screen. Prefer widely recognized footage over obscure titles. ${how} Use null for a number or timestamp you are not sure of. Set found to false when no real scene fits or you cannot confirm one; do not invent a scene. When the idea's audio mode uses music, also name one existing song (title and artist) that fits its music idea; otherwise music is null.`;
  return { system, user: `Idea:\n${JSON.stringify(compactIdea(idea))}` };
}

export function finalPrompt({ niche, candidates, finalK }) {
  const system = `You are a ruthless Instagram Reels virality evaluator making the final cut for a human reviewer.\n${nicheBlock(niche)}\n\n${FORMAT_RULES}`;
  const user = [
    `These are the shortlisted ideas from all rounds, with your earlier scores and comments:\n${JSON.stringify(candidates.map((c) => ({ ...compactIdea(c), viralProbability: c.evaluation.viralProbability, findNote: c.match.note, comment: c.evaluation.comment })))}`,
    `Pick the ${Math.min(finalK, candidates.length)} ideas most likely to reach ${targetLine(niche)}, ranked best first. Prefer variety: do not pick near-duplicates or two versions of the same idea. Keep probabilities calibrated: most Reels never reach that target.`,
  ].join('\n\n');
  return { system, user };
}
