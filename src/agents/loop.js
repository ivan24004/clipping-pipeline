import fs from 'node:fs';
import path from 'node:path';
import { generateIdeas, ideaKey } from './generator.js';
import { evaluateRound, pickFinal } from './evaluator.js';

export const DEFAULT_LOOP = { rounds: 5, ideasPerRound: 100, topK: 20, finalK: 10, batchSize: 25, webSearch: false };

const AUDIO_LABEL = { clip_audio: "clip's own audio, no music", music_over_clip: 'song over the clip audio', music_only: 'song only, clip muted' };

function clipLine(clip) {
  const ep = clip.season != null && clip.episode != null ? ` S${clip.season}E${clip.episode}` : '';
  const title = clip.episodeTitle ? ` "${clip.episodeTitle}"` : '';
  const at = clip.section.approxTimestamp ? ` (${clip.section.approxTimestamp})` : '';
  return `${clip.source}${ep}${title} (${clip.type})${at}: ${clip.section.description}`;
}

function audioLine(audio) {
  const song = audio.music ? `: ${audio.music.track} by ${audio.music.artist} (${audio.music.version})` : '';
  const wanted = audio.musicIdea ? ` (music idea: ${audio.musicIdea})` : '';
  return `${AUDIO_LABEL[audio.mode]}${song}${wanted}`;
}

export function renderReport({ niche, final, usage, options }) {
  const lines = [
    `# ${niche.name}: top ${final.length} Reel ideas`,
    '',
    `${options.rounds} rounds x ${options.ideasPerRound} ideas, top ${options.topK} commented per round.`,
    `Tokens used: ${usage.totalTokens.toLocaleString('en-US')}${usage.costUsd != null ? ` (about $${usage.costUsd})` : ''}${usage.searches ? `; web searches: ${usage.searches}` : ''}.`,
    '',
    `Scores are LLM estimates, not measured predictions. ${options.webSearch ? 'Each clip links to a page the evaluator\'s web search returned, but the page was not checked against the quoted lines.' : 'Clips were named from the model\'s memory without a web search.'} Verify each clip and check usage rights before editing. The structured clip reference for each idea is in final.json.`,
    '',
  ];
  final.forEach((idea, i) => {
    lines.push(
      `## ${i + 1}. ${idea.title || idea.overlayText} (${idea.id})`,
      '',
      `- **On-screen text:** ${idea.overlayText}`,
      `- **Scene idea:** ${idea.scene.description}`,
      `- **Clip found:** ${clipLine(idea.clip)}`,
      `- **Section:** from "${idea.clip.section.startCue}" to "${idea.clip.section.endCue}"`,
      ...(idea.clip.sourceUrl ? [`- **Found at:** ${idea.clip.sourceUrl}`] : []),
      `- **How to find it:** ${idea.match.note}`,
      `- **Audio:** ${audioLine(idea.audio)}`,
      `- **Caption:** ${idea.caption}`,
      `- **Estimated chance of hitting target:** ${idea.final.viralProbability}%`,
      `- **Why:** ${idea.final.rationale}`,
      `- **Risks:** ${idea.final.risks}`,
      `- **Round comment:** ${idea.evaluation.comment}`,
      '',
    );
  });
  return lines.join('\n');
}

// generate N -> evaluator comments on top K -> feed back, repeated; then the evaluator picks the final K.
export async function runIdeaLoop({ llm, tracker, niche, options = {}, outDir = null, log = () => {} }) {
  const opts = { ...DEFAULT_LOOP, ...options };
  const write = (name, data) => {
    if (!outDir) return;
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  };

  const seenKeys = new Set();
  const avoidTitles = [];
  const shortlist = [];
  const rounds = [];
  let feedback = null;

  for (let round = 1; round <= opts.rounds; round += 1) {
    const ideas = await generateIdeas({
      llm, tracker, niche, round, count: opts.ideasPerRound, batchSize: opts.batchSize, feedback, seenKeys, avoidTitles,
    });
    for (const idea of ideas) {
      seenKeys.add(ideaKey(idea));
      avoidTitles.push(idea.title || idea.overlayText);
    }
    const { top, unmatched, guidance } = await evaluateRound({ llm, tracker, niche, ideas, topK: opts.topK, webSearch: opts.webSearch });
    shortlist.push(...top);
    feedback = {
      guidance,
      top: top.map((t) => ({ id: t.id, overlayText: t.overlayText, scene: t.scene, clip: t.clip, audio: t.audio, viralProbability: t.evaluation.viralProbability, comment: t.evaluation.comment })),
    };
    const record = { round, ideas, top, unmatched, guidance };
    rounds.push(record);
    write(`round-${round}.json`, record);
    log(`Round ${round}/${opts.rounds}: ${ideas.length} ideas, ${top.length} shortlisted with a real scene (${unmatched.length} not found), best ${top.length ? `${Math.max(...top.map((t) => t.evaluation.viralProbability))}%` : 'n/a'} (${tracker.summary().totalTokens} tokens so far)`);
  }

  if (!shortlist.length) throw new Error('The evaluator found no real scene for any idea in any round; nothing to show.');
  const final = await pickFinal({ llm, tracker, niche, candidates: shortlist, finalK: opts.finalK });
  const usage = tracker.summary();
  const report = renderReport({ niche, final, usage, options: opts });
  write('final.json', { niche: niche.id, options: opts, usage, final });
  write('report.md', report);
  return { rounds, final, usage, report, outDir };
}
