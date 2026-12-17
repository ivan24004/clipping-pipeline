import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captionWords, findSection, locatePhrase, quotedLines, subtitleLines } from '../src/maker/match.js';
import { findSong, searchClips } from '../src/maker/sources.js';
import { MAX_TEXT_WIDTH, buildRenderArgs, fitFontSize, layoutText, probe, renderReel } from '../src/maker/render.js';
import { loadIdeas, makeReel } from '../src/maker/make.js';
import { cuesToCaptions, findQuoteClip, parseGiphy, parseTenor, pickGif } from '../src/maker/libraries.js';
import { createUsageTracker } from '../src/agents/llm.js';

// One caption event per line, with a word every 0.5s.
const captions = (lines) => ({
  events: lines.map(([start, text]) => ({
    tStartMs: start * 1000,
    dDurationMs: text.split(' ').length * 500,
    segs: text.split(' ').map((w, i) => ({ utf8: `${i ? ' ' : ''}${w}`, tOffsetMs: i * 500 })),
  })),
});
const scene = captions([[2, 'he did not fall'], [10, 'Inconceivable'], [12, 'you keep using that word'], [15, "I do not think it means what you think it means"], [40, 'unrelated later line']]);
const clip = {
  startCue: 'Vizzini exclaims “Inconceivable!” after the climb.',
  endCue: 'Inigo finishes saying, “I do not think it means what you think it means.”',
  description: 'd', searchQuery: 'princess bride inconceivable',
};

test('captions are matched to the quoted lines in the cues', () => {
  const words = captionWords(scene);
  assert.deepEqual(words[0], { t: 2, end: 2.5, w: 'he' });
  assert.deepEqual(quotedLines(clip.startCue), ['Inconceivable!']);
  // A single short word would match anywhere, so it is not used as a cue.
  assert.deepEqual(quotedLines('Michael screams “No!”'), []);
  assert.deepEqual(quotedLines('He looks around.'), []);

  // Tolerates a missing caption word; refuses a mostly different line.
  assert.equal(locatePhrase(words, 'You keep on using that word').start, 12);
  assert.equal(locatePhrase(words, 'you keep losing every game'), null);
  assert.equal(locatePhrase(words, 'unrelated later line', { from: 41 }), null);

  assert.deepEqual(findSection({ words, clip, duration: 60 }), { start: 9.6, end: 21.1, method: 'both_cues' });
  assert.deepEqual(findSection({ words, clip: { ...clip, endCue: 'He walks off.' }, duration: 60 }), { start: 9.6, end: 22, method: 'start_cue' });
  assert.deepEqual(findSection({ words, clip: { ...clip, startCue: 'They stand on the cliff.' }, duration: 60 }), { start: 9.1, end: 21.1, method: 'end_cue' });
  // An end cue far from the start is not the same scene: fall back to a fixed length.
  assert.equal(findSection({ words, clip: { ...clip, endCue: 'Someone says “unrelated later line”' }, duration: 60 }).method, 'start_cue');
  const silent = { ...clip, startCue: 'He looks around.', endCue: 'He shrugs.' };
  assert.deepEqual(findSection({ words, clip: silent, duration: 18 }), { start: 0, end: 18, method: 'whole_video' });
  assert.equal(findSection({ words, clip: silent, duration: 60 }), null);
  // Sections never run past the video or over 20 seconds.
  assert.deepEqual(findSection({ words, clip, duration: 16 }), { start: 9.6, end: 16, method: 'both_cues' });
});

test('search keeps short videos and song lookup prefers the plain original', async () => {
  const exec = async (cmd, args) => {
    assert.equal(args.at(-1), 'ytsearch5:some query');
    return [{ id: 'a', title: 'Full episode', duration: 1300 }, { id: 'b', title: 'Scene', duration: 40, channel: 'c' }, { id: 'live', title: 'Live' }].map((v) => JSON.stringify(v)).join('\n');
  };
  assert.deepEqual(await searchClips('some query', { exec }), [{ id: 'b', url: 'https://www.youtube.com/watch?v=b', title: 'Scene', channel: 'c', duration: 40 }]);

  const results = [
    { trackName: 'Espresso (On Vacation Version)', artistName: 'Sabrina Carpenter', previewUrl: 'v' },
    { trackName: 'Espresso', artistName: 'Someone Else', previewUrl: 'x' },
    { trackName: 'Espresso', artistName: 'Sabrina Carpenter', previewUrl: 'o' },
  ];
  const fetchImpl = async () => new Response(JSON.stringify({ results }));
  const song = { track: 'Espresso', artist: 'Sabrina Carpenter' };
  assert.equal((await findSong({ ...song, version: 'original' }, { fetchImpl })).previewUrl, 'o');
  assert.equal((await findSong({ ...song, version: 'On Vacation Version' }, { fetchImpl })).previewUrl, 'v');
  assert.equal(await findSong({ track: 'Nope', artist: 'Nobody' }, { fetchImpl }), null);
});

test('render arguments follow the audio mode and text layout', () => {
  assert.deepEqual(layoutText('When someone suggests Monopoly at 11pm'), { fontSize: 68, lines: ['When someone suggests', 'Monopoly at 11pm'] });
  assert.equal(layoutText('word '.repeat(30)).fontSize, 46);

  const base = { videoPath: 'in.mp4', outputPath: 'out.mp4', start: 5, end: 15, source: { width: 1920, height: 1080, hasAudio: true }, textFiles: ['/w/it\'s:0.txt'], fontSize: 68, fontFile: '/f.ttf' };
  const graph = (args) => args[args.indexOf('-filter_complex') + 1];
  const clipOnly = buildRenderArgs({ ...base, mode: 'clip_audio', musicPath: 'song.m4a' });
  assert.deepEqual(clipOnly.slice(0, 7), ['-y', '-ss', '5', '-t', '10', '-i', 'in.mp4']);
  assert.ok(!clipOnly.includes('song.m4a'));
  // 16:9 clip is 608px tall, centered; one 88px text line sits 40px above it. Paths are escaped.
  assert.match(graph(clipOnly), /drawtext=fontfile='\/f.ttf':textfile='\/w\/it\\'s\\:0.txt':expansion=none:fontsize=68.*:y=528\[v\]/);
  assert.match(graph(clipOnly), /\[fgsrc\]scale=1080:608\[fg\]/);
  // A tall clip is narrowed to fit; an unknown shape falls back to a square.
  assert.match(graph(buildRenderArgs({ ...base, mode: 'clip_audio', source: { width: 1080, height: 1920, hasAudio: true } })), /\[fgsrc\]scale=760:1350\[fg\]/);
  assert.match(graph(buildRenderArgs({ ...base, mode: 'clip_audio', source: { hasAudio: true } })), /\[fgsrc\]scale=1080:1080\[fg\]/);
  assert.match(graph(clipOnly), /\[0:a\]aresample=44100,afade=t=out:st=9.50:d=0.5\[a\]$/);

  const musicOnly = graph(buildRenderArgs({ ...base, mode: 'music_only', musicPath: 'song.m4a' }));
  assert.match(musicOnly, /\[1:a\]aresample=44100,afade/);
  assert.ok(!musicOnly.includes('[0:a]'));
  assert.match(graph(buildRenderArgs({ ...base, mode: 'music_over_clip', musicPath: 'song.m4a' })), /\[0:a\]loudnorm=I=-16:.*\[ca\];\[1:a\]loudnorm=I=-25.1:.*\[ma\];\[ca\]\[ma\]amix=inputs=2:duration=first:normalize=0,alimiter/);
  // The idea's music volume is a percentage of the clip's own sound: 50% is 6 dB below it.
  assert.match(graph(buildRenderArgs({ ...base, mode: 'music_over_clip', musicPath: 'song.m4a', musicVolume: 50 })), /\[1:a\]loudnorm=I=-22:/);
  const withSubs = graph(buildRenderArgs({ ...base, mode: 'clip_audio', subtitles: [{ file: 'sub-0.txt', start: 1, end: 2.5 }], subtitleFontSize: 40 }));
  assert.match(withSubs, /textfile='sub-0.txt':expansion=none:fontsize=40:.*:enable='between\(t,1,2.5\)'\[v\]/);
  // A silent source with no song still gets an audio track, and a vertical source keeps the text in the safe area.
  const silent = buildRenderArgs({ ...base, mode: 'clip_audio', source: { width: 1080, height: 1920, hasAudio: false } });
  assert.ok(silent.includes('anullsrc=r=44100:cl=stereo'));
  assert.match(graph(silent), /:y=250\[v\]/);
});

const idea = (audio) => ({ id: 'idea-01', overlayText: 'text', caption: 'cap', clip, audio });
function fakes({ videos, caps = {}, song = { track: 'S', artist: 'A', previewUrl: 'http://p', url: 'http://s' } }) {
  const rendered = [];
  return {
    rendered,
    sources: {
      MAX_VIDEO_SECONDS: 600,
      searchClips: async () => videos,
      fetchCaptions: async (url) => caps[url] || null,
      downloadVideo: async (url) => `/dl/${url}.mp4`,
      findSong: async () => song,
      downloadFile: async () => '/dl/music.m4a',
    },
    probe: async () => ({ width: 1920, height: 1080, duration: 60, hasAudio: true }),
    render: async (args) => {
      rendered.push(args);
      return args.outputPath;
    },
  };
}

test('makeReel picks the candidate whose captions match and records what it used', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maker-'));
  const videos = [{ url: 'wrong', title: 'Wrong', channel: 'c', duration: 60 }, { url: 'right', title: 'Right', channel: 'c', duration: 60 }];
  const music = { track: 'S', artist: 'A', version: 'original' };

  const f = fakes({ videos, caps: { wrong: captions([[1, 'nothing relevant here']]), right: scene } });
  const entry = await makeReel({ idea: idea({ mode: 'music_over_clip', music, musicVolume: 20 }), outDir, ...f });
  assert.equal(entry.status, 'rendered');
  assert.equal(entry.subtitles, f.rendered[0].subtitles.length);
  assert.ok(entry.subtitles > 0);
  assert.equal(f.rendered[0].musicVolume, 20);
  assert.deepEqual(entry.clip, { url: 'right', title: 'Right', channel: 'c', start: 9.6, end: 21.1, method: 'both_cues' });
  assert.deepEqual(entry.music, { track: 'S', artist: 'A', url: 'http://s' });
  assert.equal(entry.output, path.join(outDir, 'idea-01.mp4'));
  assert.deepEqual([f.rendered[0].videoPath, f.rendered[0].musicPath, f.rendered[0].mode], ['/dl/right.mp4', '/dl/music.m4a', 'music_over_clip']);

  // Song not found: the clip's own sound is used and the Reel is flagged.
  const noSong = fakes({ videos, caps: { right: scene }, song: null });
  const flagged = await makeReel({ idea: idea({ mode: 'music_only', music }), outDir, ...noSong });
  assert.equal(flagged.status, 'needs_review');
  assert.match(flagged.notes[0], /Song not found: S by A/);
  assert.equal(noSong.rendered[0].mode, 'clip_audio');

  // No caption match and no short video: nothing is rendered and the candidates are listed.
  fs.mkdirSync(path.join(outDir, 'work', 'idea-01'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'work', 'idea-01', 'stale.mp4'), 'old');
  const none = fakes({ videos });
  const failed = await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, ...none });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.candidates.length, 2);
  assert.equal(none.rendered.length, 0);

  // Files left in the work folder by an earlier run are cleared before a rerun.
  assert.ok(!fs.existsSync(path.join(outDir, 'work', 'idea-01', 'stale.mp4')));

  // Manual override skips the search.
  const manual = fakes({ videos: [] });
  const fixed = await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, override: { url: 'mine', start: 30, end: 38 }, ...manual });
  assert.equal(fixed.status, 'needs_review');
  assert.match(fixed.notes[0], /no captions/);
  assert.deepEqual([fixed.clip.url, fixed.clip.start, fixed.clip.end, fixed.clip.method], ['mine', 30, 38, 'manual']);

  // Opt-in model fallback places the section from the transcript, or leaves the idea failed when it says not found.
  const reply = (body) => ({ complete: async () => ({ text: JSON.stringify(body), usage: { inputTokens: 900, outputTokens: 20 } }) });
  const withModel = fakes({ videos, caps: { wrong: captions([[1, 'nothing relevant here']]) } });
  const tracker = createUsageTracker();
  const placed = await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, llm: reply({ found: true, startSeconds: 20, endSeconds: 29 }), tracker, ...withModel });
  assert.equal(placed.status, 'needs_review');
  assert.deepEqual([placed.clip.start, placed.clip.end, placed.clip.method], [20, 29, 'model']);
  assert.equal(tracker.summary().calls, 1);
  const notFound = await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, llm: reply({ found: false, startSeconds: 0, endSeconds: 0 }), ...fakes({ videos, caps: { wrong: captions([[1, 'nothing relevant here']]) } }) });
  assert.equal(notFound.status, 'failed');
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('idea ids must be safe file names and unique', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ideas-'));
  const file = path.join(dir, 'ideas.json');
  const write = (ids) => fs.writeFileSync(file, JSON.stringify({ ideas: ids.map((id) => ({ id })) }));
  write(['idea-01', 'idea_02']);
  assert.equal(loadIdeas(file).length, 2);
  write(['../../escape']);
  assert.throws(() => loadIdeas(file), /may only contain/);
  write(['a', 'a']);
  assert.throws(() => loadIdeas(file), /Duplicate idea id "a"/);
  write([]);
  assert.throws(() => loadIdeas(file), /has no ideas/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('renderReel runs ffmpeg in the work folder without breaking relative paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));
  const calls = [];
  const exec = async (cmd, args, opts) => {
    // Text is measured first (output to '-'); only the encode is recorded.
    if (args.at(-1) === '-') return 'Parsed_bbox_1 x1:20 x2:1999 y1:20 y2:80 w:1980 h:61';
    calls.push({ cmd, args, opts });
    fs.writeFileSync(args.at(-1), 'video');
  };
  const base = { overlayText: 'Hi there', workDir: path.join(dir, 'work'), start: 0, end: 5, mode: 'clip_audio', source: { hasAudio: true }, exec };
  const out = path.join(dir, 'a.mp4');
  const fontFile = path.join(dir, "it's", 'x.ttf');
  fs.mkdirSync(path.dirname(fontFile));
  fs.writeFileSync(fontFile, 'font');
  await renderReel({ ...base, outputPath: out, videoPath: 'rel/source.mp4', ffmpeg: './bin/ffmpeg', fontFile });
  assert.equal(calls[0].cmd, path.resolve('bin/ffmpeg'));
  assert.equal(calls[0].opts.cwd, path.join(dir, 'work'));
  assert.ok(calls[0].args.includes(path.resolve('rel/source.mp4')));
  assert.ok(calls[0].args.join(' ').includes("fontfile='font.ttf'"));
  assert.equal(fs.readFileSync(path.join(dir, 'work', 'font.ttf'), 'utf8'), 'font');
  assert.equal(fs.readFileSync(out, 'utf8'), 'video');
  // Text measured wider than 90% of the frame is shrunk to fit the 5% side margins.
  assert.ok(calls[0].args.join(' ').includes(`fontsize=${Math.floor((68 * MAX_TEXT_WIDTH) / 1980)}:`));
  await renderReel({ ...base, outputPath: out, videoPath: '/abs/source.mp4', ffmpeg: 'ffmpeg', fontFile: null });
  assert.equal(calls[1].cmd, 'ffmpeg');
  await renderReel({ ...base, outputPath: out, videoPath: '/abs/source.mp4', fontFile: path.join(dir, 'missing.ttf') });
  assert.ok(calls[2].args.join(' ').includes('drawtext=font=Sans'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('subtitles come from the timed captions and text is kept inside the side margins', () => {
  const caps = captions([[2, 'he did not fall'], [10, '[Music] Inconceivable'], [12, 'you keep using that word']]);
  const lines = subtitleLines(caps, 9.6, 15);
  assert.deepEqual(lines.map((l) => l.text), ['Inconceivable', 'you keep using that word']);
  assert.ok(lines.every((l) => l.start >= 0 && l.end <= 5.4 && l.end > l.start));
  assert.ok(lines[0].end <= lines[1].start);
  assert.deepEqual(subtitleLines(null, 0, 5), []);
  // A word that is mid-way through when the section starts still gets a subtitle.
  assert.deepEqual(subtitleLines(caps, 10.7, 15).map((l) => [l.start, l.text]), [[0, 'Inconceivable'], [1.3, 'you keep using that word']]);
  // Segments without their own timings are spread over the event instead of collapsing onto its start.
  const styled = { events: [{ tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'first wrapped line of the caption' }, { utf8: '\n' }, { utf8: 'second wrapped line of it' }] }] };
  // An offset on the first segment is kept, so its words are not shown before they are spoken.
  const late = { events: [{ tStartMs: 0, dDurationMs: 6000, segs: [{ utf8: 'late line', tOffsetMs: 4000 }] }] };
  assert.deepEqual(subtitleLines(late, 0, 3), []);
  assert.equal(subtitleLines(late, 0, 6)[0].start, 4);
  assert.equal(subtitleLines(styled, 0, 5).map((l) => l.text).join(' '), 'first wrapped line of the caption second wrapped line of it');
  assert.equal(MAX_TEXT_WIDTH, 972);
  assert.equal(fitFontSize(68, 'w:900 h:60'), 68);
  assert.equal(fitFontSize(68, 'w:1944 h:60'), 34);
  assert.equal(fitFontSize(68, ''), 68);
});

test('GIF libraries: results are parsed and the pick must name the show', () => {
  const gif = (h1, tags, dims = [640, 360], duration = 3) => ({ h1_title: h1, tags, itemurl: `https://tenor.com/view/${h1}`, media_formats: { mp4: { url: `https://media.tenor.com/${h1}.mp4`, dims, duration } } });
  const html = `<script id="store-cache" type="text/x-cache">${JSON.stringify({ universal: { search: { q: { results: [gif('crying-baby', ['crying']), gif('tiny-homer', ['Homer Simpson', 'bushes'], [200, 150]), gif('homer-wave', ['The Simpsons']), gif('homer-hedge', ['The Simpsons', 'Homer Simpson', 'Bushes'])] } } } })}</script>`;
  const results = parseTenor(html);
  assert.equal(results.length, 4);
  const clipInfo = { source: 'The Simpsons', searchQuery: 'Homer Simpson backs into bushes' };
  // The unrelated and the too-small results are skipped; more matching words beat an earlier position.
  assert.equal(pickGif(results, clipInfo).url, 'https://media.tenor.com/homer-hedge.mp4');
  assert.equal(pickGif(results.slice(0, 2), clipInfo), null);
  assert.equal(pickGif(results, { source: 'The Simpsons Movie', searchQuery: 'Homer Simpson bushes' }), null);
  assert.equal(pickGif(results, { source: 'Up', searchQuery: 'Homer Simpson bushes' }), null);
  assert.ok(pickGif([{ url: 'u', text: 'Pokémon Detective Pikachu', width: 640, duration: 3 }], { source: 'Pokémon Detective Pikachu', searchQuery: 'Pikachu coffee' }));
  assert.deepEqual(parseTenor('<html></html>'), []);

  const giphy = String.raw`{\"slug\":\"the-simpsons-homer-abc123\",\"images\":{\"original_mp4\":{\"height\":\"348\",\"width\":\"480\",\"mp4_size\":\"1\",\"mp4\":\"https://media.giphy.com/media/abc123/giphy.mp4\"}}}`;
  assert.deepEqual(parseGiphy(giphy), [{ url: 'https://media.giphy.com/media/abc123/giphy.mp4', page: 'https://giphy.com/gifs/the-simpsons-homer-abc123', title: 'the simpsons homer', text: 'the-simpsons-homer-abc123', width: 480, duration: null, channel: 'Giphy' }]);
});

test('clip.cafe: the clip must be from the right title and contain the quoted line', async () => {
  assert.deepEqual(cuesToCaptions('WEBVTT\n\n00:01.000 --> 00:02.000\nELROND I led Isildur\n\n00:03.000 --> 00:04.000\nVOICE OF THE RING WHISPERS\n\n00:05.000 --> 00:06.000\nNO\n').events.map((e) => e.segs[0].utf8), ['I led Isildur', 'NO']);
  assert.equal(cuesToCaptions('1\n00:00:01,000 --> 00:00:02,000\n<i>You &amp; me</i>\n').events[0].segs[0].utf8, 'You & me');
  assert.deepEqual(cuesToCaptions('WEBVTT\n\n00:00:01.500 --> 00:00:03.500\nThe limit does\nnot exist\n'), { events: [{ tStartMs: 1500, dDurationMs: 2000, segs: [{ utf8: 'The limit does not exist' }] }] });
  const page = (file) => `"name": "Clip", "contentUrl": "https://clip.cafe/videos/${file}.mp4" "contentUrl": "https://clip.cafe/vtt/${file}-en.vtt"`;
  const pages = {
    'https://clip.cafe/?': '<a href="other-film-2010/the-limit/"></a><a href="mean-girls-2024/remake/"></a><a href="mean-girls-2004/wrong-line/"></a><a href="mean-girls-2004/the-limit/"></a>',
    'https://clip.cafe/mean-girls-2004/wrong-line/': page('wrong'),
    'https://clip.cafe/mean-girls-2004/the-limit/': page('limit'),
    'https://clip.cafe/vtt/wrong-en.vtt': 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nGet in loser\n',
    'https://clip.cafe/vtt/limit-en.vtt': 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nThe limit does not exist\n',
    'https://clip.cafe/videos/limit.mp4': 'video',
  };
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const key = Object.keys(pages).find((k) => (k.endsWith('?') ? url.startsWith(k) : url === k));
    return key ? { ok: true, text: async () => pages[key], arrayBuffer: async () => Buffer.from(pages[key]) } : { ok: false, status: 404 };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cafe-'));
  const quoteIdea = { clip: { source: 'Mean Girls', startCue: 'Cady thinks.', endCue: 'Cady announces, “The limit does not exist!”' }, audio: { mode: 'clip_audio', music: null } };
  const found = await findQuoteClip(quoteIdea, dir, { fetchImpl });
  assert.equal(found.candidate.url, 'https://clip.cafe/mean-girls-2004/the-limit/');
  assert.equal(found.candidate.channel, 'clip.cafe');
  assert.equal(fs.readFileSync(found.videoPath, 'utf8'), 'video');
  assert.equal(found.captions.events[0].segs[0].utf8, 'The limit does not exist');
  assert.ok(!asked.some((u) => u.includes('2024') || u.includes('other-film')));
  // A line that differs by one word is a different line.
  assert.equal(await findQuoteClip({ ...quoteIdea, clip: { ...quoteIdea.clip, endCue: 'Cady says, “The limit does not matter”' } }, dir, { fetchImpl }), null);
  // A two-word line is too common to search for.
  assert.equal(await findQuoteClip({ ...quoteIdea, clip: { ...quoteIdea.clip, endCue: 'Ross says, “I\'m fine.”' } }, dir, { fetchImpl }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('makeReel uses a library clip before searching YouTube', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maker-'));
  const music = { track: 'S', artist: 'A', version: 'original' };
  const f = fakes({ videos: [] });
  f.sources.findLibraryClip = async () => ({ candidate: { url: 'https://tenor.com/view/x', title: 'X', channel: 'Tenor', duration: 12 }, videoPath: '/lib/source.mp4', captions: null, section: { start: 0, end: 12, method: 'gif' } });
  const entry = await makeReel({ idea: idea({ mode: 'music_only', music }), outDir, ...f });
  assert.equal(entry.status, 'needs_review');
  assert.match(entry.notes[0], /Tenor GIF/);
  assert.equal(f.rendered[0].videoPath, '/lib/source.mp4');
  assert.deepEqual([entry.clip.channel, entry.clip.method], ['Tenor', 'gif']);

  // A quote clip short enough is used whole and needs no review; a library that fails falls back to the search.
  const q = fakes({ videos: [] });
  q.probe = async () => ({ width: 1920, height: 1080, duration: 4, hasAudio: true });
  q.sources.findLibraryClip = async () => ({ candidate: { url: 'https://clip.cafe/a/b/', title: 'B', channel: 'clip.cafe', duration: null }, videoPath: '/lib/q.mp4', captions: captions([[1, 'Inconceivable']]), section: null });
  const quote = await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, ...q });
  assert.deepEqual([quote.status, quote.clip.method, quote.clip.start, quote.clip.end, quote.subtitles], ['rendered', 'quote_clip', 0, 4, 1]);
  const broken = fakes({ videos: [{ url: 'right', title: 'Right', channel: 'c', duration: 60 }], caps: { right: scene } });
  broken.sources.findLibraryClip = async () => { throw new Error('site down'); };
  assert.equal((await makeReel({ idea: idea({ mode: 'clip_audio', music: null }), outDir, ...broken })).clip.url, 'right');
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('probe reports a sideways-stored video in the shape it is shown', async () => {
  const exec = async () => JSON.stringify({ format: { duration: '5' }, streams: [{ codec_type: 'video', width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] }] });
  const info = await probe('phone.mp4', { exec });
  assert.deepEqual([info.width, info.height], [1080, 1920]);
});
