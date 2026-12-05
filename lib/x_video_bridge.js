'use strict';

/**
 * X → YouTube video bridge: recover the SPOKEN words of a video posted on X.
 *
 * The problem: many Bittensor creators publish their analyses as NATIVE X
 * videos. The post only carries a caption; the argument is spoken. X provides
 * neither transcript nor captions, and in headless Grok:
 *   - `web_fetch` has an allowlist of ~87 domains, x.com excluded;
 *   - `x_thread_fetch` and `x_user_search` were DISABLED on the tested plan
 *     (visible in `toolOverrides` in the CLI's debug log).
 *
 * What works: these creators often **republish the same video on YouTube**.
 * Grok, using X search only, can find the mirror's id, and `yt-dlp` reads its
 * metadata (and captions). You get the words actually spoken, not a summary.
 *
 * ⚠ THIS MODULE DOES NOT TAKE GROK'S WORD FOR IT. An invented YouTube id would
 * make us transcribe ANOTHER video and attribute it to the author. The match
 * is checked against two independent facts:
 *   1. the DURATION, compared with the X video duration Grok reports separately
 *      (real case: 1,606,740 ms on X, 1,607 s on YouTube);
 *   2. the CHANNEL, by canonical channelId when known, else by name vs handle.
 * Without both, the mirror is rejected and the reason is recorded.
 */

const { execFile } = require('child_process');
const { safePrompt } = require('./x_source_grok');

/**
 * Duration tolerance: RELATIVE, not absolute.
 * A fixed 15 s was fine on 1,607 s (0.9%) and absurd on a 24 s clip (62%): an
 * audit produced a 39 s video accepted for a 24 s clip. The tolerance follows
 * the duration, with a 2 s floor (re-encoding) and a 15 s ceiling.
 */
const DURATION_TOLERANCE_MIN_S = 2;
const DURATION_TOLERANCE_MAX_S = 15;
const DURATION_TOLERANCE_RATIO = 0.01;

function durationToleranceFor(seconds) {
  const relative = Math.abs(Number(seconds) || 0) * DURATION_TOLERANCE_RATIO;
  return Math.min(DURATION_TOLERANCE_MAX_S, Math.max(DURATION_TOLERANCE_MIN_S, relative));
}

/** Does a post look like a video post? */
const VIDEO_HINT_RE = /\/video\/\d|\bvideo\b|deep.?dive|watch\b|episode/i;

function looksLikeVideoPost(post) {
  const text = `${post?.text || ''} ${post?.link || ''}`;
  return VIDEO_HINT_RE.test(text);
}

function runYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('yt-dlp', args, { timeout: timeoutMs, maxBuffer: 8 << 20, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`yt-dlp: ${String(stderr || err.message).trim().slice(0, 200)}`));
        resolve(String(stdout));
      });
  });
}

/** YouTube metadata, without downloading the video. */
async function youtubeMetadata(videoId, { timeoutMs = 90000 } = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) {
    throw new Error(`invalid YouTube id: ${videoId}`);
  }
  const out = await runYtDlp([
    '--skip-download', '--no-warnings',
    '--print', '%(title)s\t%(duration)s\t%(channel)s\t%(channel_id)s\t%(upload_date)s',
    `https://www.youtube.com/watch?v=${videoId}`,
  ], timeoutMs);
  const [title, duration, channel, channelId, uploadDate] = out.trim().split('\t');
  return {
    videoId,
    title: title || '',
    durationS: Number(duration) || null,
    channel: channel || '',
    channelId: channelId || '',
    uploadDate: uploadDate || '',
  };
}

function normalizeName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Does the channel name designate this account?
 *
 * ⚠ A SUBSTRING comparison is a trap: "NotOpenTensorFake" contains
 * "opentensor" and passed in an audit. Compare WORDS instead: the handle must
 * equal a contiguous run of words of the channel name. This accepts
 * "TAO Templar" ≈ @TAOTemplar and "The Opentensor Foundation | Bittensor TAO"
 * ≈ @opentensor, but rejects a name where the handle is an inner fragment.
 */
function channelNameMatches(channel, handle) {
  const target = normalizeName(handle);
  if (!target) return false;
  const words = String(channel || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let joined = '';
    for (let j = i; j < words.length; j++) {
      joined += words[j];
      if (joined === target) return true;
      if (joined.length > target.length) break;
    }
  }
  return false;
}

/**
 * IS the proposed YouTube video the X video?
 * Two independent facts must agree. One is not enough: a close duration can be
 * a coincidence on short videos, and a matching channel says nothing about
 * WHICH video of that channel it is.
 */
function verifyMatch({ meta, xDurationS, handle, expectedChannelId = null }) {
  const reasons = [];
  let durationOk = false;
  let channelOk = false;

  if (Number.isFinite(xDurationS) && Number.isFinite(meta.durationS)) {
    const delta = Math.abs(meta.durationS - xDurationS);
    const tolerance = durationToleranceFor(xDurationS);
    durationOk = delta <= tolerance;
    reasons.push(`duration ${meta.durationS}s vs ${Math.round(xDurationS)}s on X `
      + `(gap ${Math.round(delta)}s, tolerance ${tolerance.toFixed(1)}s)`);
  } else {
    reasons.push('X video duration unknown: cannot compare');
  }

  // A canonical channelId, when configured, wins over the name:
  // a name can be imitated, a channelId cannot.
  if (expectedChannelId) {
    channelOk = meta.channelId === expectedChannelId;
    reasons.push(`channelId ${meta.channelId} vs expected ${expectedChannelId} → ${channelOk ? 'match' : 'MISMATCH'}`);
  } else {
    channelOk = channelNameMatches(meta.channel, handle);
    reasons.push(`channel "${meta.channel}" vs @${handle} → ${channelOk ? 'match' : 'MISMATCH'} `
      + '(name comparison: weaker than a configured channelId)');
  }

  return { ok: durationOk && channelOk, durationOk, channelOk, reasons };
}

/**
 * Neutralise URLs in a caption before injecting it into a prompt.
 * Captions often carry a link, and safePrompt rightly refuses any prompt that
 * contains one. The link is REPLACED, not deleted: its presence is information.
 */
function neutralizeUrls(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/\bwww\.[a-z0-9-]+\.[a-z]{2,}\S*/gi, '[link]')
    // Bare domain followed by a path, e.g. `piped.video/watch?v=…`.
    .replace(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/gi, '[link]');
}

/** Ask Grok for the YouTube mirror of an X video, staying inside X search. */
function buildMirrorPrompt({ handle, dateStr, caption }) {
  return safePrompt([
    `The X account @${handle} published on ${dateStr} a video whose caption is:`,
    `"${neutralizeUrls(caption).slice(0, 300)}"`,
    '',
    'Two questions, using X search only:',
    '1. What is the DURATION of this X video, in seconds?',
    '2. Was the same content republished on YouTube? If so, give the 11-character',
    '   id of the video (the one after "watch?v=").',
    '',
    'Answer in EXACTLY two lines, nothing else:',
    'DURATION_S=<number or UNKNOWN>',
    'YOUTUBE_ID=<id or NONE>',
    '',
    'Do not invent an id: if you do not find it in the search, write NONE.',
  ].join('\n'));
}

/** Read the two expected lines. Tolerant of surrounding prose. */
function parseMirrorAnswer(text) {
  const source = String(text || '');
  const duration = source.match(/DURATION_S\s*=\s*(\d+)/i);
  const video = source.match(/YOUTUBE_ID\s*=\s*([A-Za-z0-9_-]{11})\b/);
  return {
    xDurationS: duration ? Number(duration[1]) : null,
    videoId: video ? video[1] : null,
  };
}

/** Is the answer in the requested shape at all? */
function isWellFormedMirrorAnswer(text) {
  const source = String(text || '');
  return /DURATION_S\s*=\s*(?:\d+|UNKNOWN)\b/i.test(source)
    && /YOUTUBE_ID\s*=\s*(?:[A-Za-z0-9_-]{11}|NONE)\b/i.test(source);
}

module.exports = {
  DURATION_TOLERANCE_MIN_S,
  DURATION_TOLERANCE_MAX_S,
  durationToleranceFor,
  channelNameMatches,
  looksLikeVideoPost,
  youtubeMetadata,
  normalizeName,
  verifyMatch,
  neutralizeUrls,
  buildMirrorPrompt,
  parseMirrorAnswer,
  isWellFormedMirrorAnswer,
};
