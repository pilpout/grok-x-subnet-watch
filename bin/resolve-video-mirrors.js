#!/usr/bin/env node
/**
 * Find the YouTube mirror of native X videos, then VERIFY it.
 *
 * This is not a summariser. It never asks Grok what a video says: it asks
 * WHERE the video was republished, checks the answer (duration + channel), and
 * leaves the words to the captions. A transcript is what was said; a summary
 * would be a model's claim about content nobody checked.
 *
 * Reads the video-looking posts from .cache/accounts.json (bin/fetch-accounts.js).
 * At most three posts per budget day, reserved before any Grok call; an error
 * consumes its reservation.
 *
 * Usage:
 *   node bin/resolve-video-mirrors.js                 # dry-run
 *   node bin/resolve-video-mirrors.js --apply
 *   node bin/resolve-video-mirrors.js --apply --max=1
 *   node bin/resolve-video-mirrors.js --apply --retry-failed
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridge = require('../lib/x_video_bridge');
const { runGrok, parseEnvelope, errorTelemetry } = require('../lib/x_source_grok');
const { withGrokBudget, MAX_VIDEO_SLOTS } = require('../lib/grok_run_budget');
const { getGrokAvailability, disabledGrokResult } = require('../lib/grok_availability');
const { DEFAULT_CACHE_DIR, readJson, writeJsonAtomic, loadAccounts, numberFlag } = require('../lib/store');

const GROK_TIMEOUT_MS = 240000;

function consumption(source = {}) {
  return {
    usage: source.usage || null,
    modelUsage: source.modelUsage || null,
    totalCostUsd: source.totalCostUsd ?? null,
    usageStatus: source.usageStatus || 'unknown',
    sessionId: source.sessionId || null,
    numTurns: source.numTurns ?? null,
  };
}

/** The post id, cross-checked against its link when both exist. */
function canonicalPostId(post) {
  const storedId = String(post.id || '');
  const numericId = /^\d{15,25}$/.test(storedId) ? storedId : null;
  const link = String(post.link || '').trim();
  if (!link) {
    if (numericId) return numericId;
    throw new Error('X post id required');
  }
  let url;
  try { url = new URL(link); } catch (_) { throw new Error('invalid X post link'); }
  const match = url.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d{15,25})(?:\/(?:video|photo)\/\d+)?\/?$/);
  if (!['https:', 'http:'].includes(url.protocol)
      || !['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.hostname)
      || url.username || url.password || url.port || !match) {
    throw new Error('invalid X post link');
  }
  if (numericId && numericId !== match[1]) throw new Error('contradictory X post ids');
  return match[1];
}

async function resolveOne(post, options = {}) {
  const availability = getGrokAvailability({ config: options.grokConfig, configPath: options.grokConfigPath });
  if (!availability.enabled) return disabledGrokResult(availability);
  const postId = canonicalPostId(post);
  const prompt = bridge.buildMirrorPrompt({ handle: post.account, dateStr: post.dateStr, caption: post.text || '' });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmirror-'));

  try {
    const budgeted = await withGrokBudget({
      collector: 'video_mirrors', scope: { postId },
      budgetDir: options.budgetDir, now: options.now,
      grokConfig: options.grokConfig, grokConfigPath: options.grokConfigPath,
    }, async () => {
      const resolvedAt = new Date().toISOString();
      const complete = mirror => ({
        status: ['verified', 'rejected', 'no-mirror'].includes(mirror.status) ? 'ok' : 'error',
        mirror,
        ...consumption(mirror),
      });
      let envelope;
      try {
        const raw = await (options.runner || runGrok)([
          '--cwd', workDir, '--no-subagents', '--max-turns', '1',
          '--output-format', 'json', '-p', prompt,
        ], { cwd: workDir, timeoutMs: GROK_TIMEOUT_MS, grokConfig: options.grokConfig, grokConfigPath: options.grokConfigPath });
        envelope = parseEnvelope(raw);
      } catch (error) {
        return complete({ status: 'error', reason: 'Grok call failed; daily reservation kept.', resolvedAt, ...errorTelemetry(error) });
      }
      const telemetry = consumption(envelope);
      if (!bridge.isWellFormedMirrorAnswer(envelope.text)) {
        return complete({ status: 'error', reason: 'Grok answer not in the requested format.', resolvedAt, ...telemetry });
      }
      const { xDurationS, videoId } = bridge.parseMirrorAnswer(envelope.text);
      if (!videoId) {
        return complete({ status: 'no-mirror', reason: 'Grok found no YouTube mirror', xDurationS, resolvedAt, ...telemetry });
      }

      let meta;
      let verdict;
      try {
        meta = await (options.youtubeMetadata || bridge.youtubeMetadata)(videoId);
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('invalid metadata');
        verdict = bridge.verifyMatch({ meta, xDurationS, handle: post.account, expectedChannelId: options.expectedChannelId || null });
      } catch (_) {
        return complete({ status: 'unverifiable', videoId, xDurationS, reason: 'YouTube metadata unavailable or not checkable.', resolvedAt, ...telemetry });
      }

      // ⚠ An UNVERIFIED mirror is not stored as a mirror: transcribing it would
      // attribute ANOTHER video's words to the author.
      return complete({
        status: verdict.ok ? 'verified' : 'rejected',
        videoId,
        xDurationS,
        youtube: { title: meta.title, durationS: meta.durationS, channel: meta.channel, channelId: meta.channelId },
        reasons: verdict.reasons,
        resolvedAt,
        ...telemetry,
      });
    });
    return budgeted.mirror ? { ...budgeted.mirror, collection: budgeted.collection } : budgeted;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

async function main(args = process.argv.slice(2), options = {}) {
  const log = options.log || console.log;
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
  const availability = getGrokAvailability({ config: options.grokConfig, configPath: options.grokConfigPath });
  if (!availability.enabled) { log(`⏸ Grok paused (${availability.reason}); no call.`); return 0; }

  const apply = args.includes('--apply');
  const retryFailed = args.includes('--retry-failed');
  const maxLookups = Math.min(MAX_VIDEO_SLOTS, Math.floor(numberFlag(args, 'max', MAX_VIDEO_SLOTS)));
  const mirrorsFile = path.join(cacheDir, 'video_mirrors.json');
  const accounts = new Map((options.accounts || loadAccounts()).map(a => [a.handle.toLowerCase(), a]));
  const items = readJson(path.join(cacheDir, 'accounts.json'), {}).items || [];
  const store = readJson(mirrorsFile, { updatedAt: null, mirrors: {} });

  const candidates = items.filter(item => {
    if (!accounts.has(String(item.account || '').toLowerCase())) return false;
    if (!bridge.looksLikeVideoPost(item)) return false;
    const known = store.mirrors[item.id];
    // A rejection can be reopened on request: the mirror may be published later.
    return !known || (retryFailed && known.status !== 'verified');
  });

  log(`Unresolved video posts: ${candidates.length} (at most ${maxLookups} now, ${MAX_VIDEO_SLOTS} reservations per day)`);
  if (candidates.length === 0) return 0;

  for (const post of candidates.slice(0, maxLookups)) {
    log(`\n🎬 @${post.account} ${post.dateStr} · ${post.link}`);
    if (!apply) { log('   (dry-run: no request sent)'); continue; }
    const account = accounts.get(post.account.toLowerCase());
    const result = await resolveOne(post, { ...options, expectedChannelId: account?.youtubeChannelId });
    const mark = { verified: '✅', rejected: '🔴', 'no-mirror': '·', unverifiable: '⚠' }[result.status] || '·';
    log(`   ${mark} ${result.status}${result.videoId ? ` — https://www.youtube.com/watch?v=${result.videoId}` : ''}`);
    for (const r of result.reasons || []) log(`      · ${r}`);
    if (result.reason) log(`      · ${result.reason}`);
    if (!result.resolvedAt) continue; // No call made: do not invent a resolution.
    store.mirrors[post.id] = { account: post.account, dateStr: post.dateStr, link: post.link, ...result };
  }

  if (!apply) { log('\n🔎 DRY-RUN: add --apply to query Grok.'); return 0; }
  store.updatedAt = new Date().toISOString();
  writeJsonAtomic(mirrorsFile, store);
  const verified = Object.values(store.mirrors).filter(m => m.status === 'verified').length;
  log(`\n💾 ${path.relative(process.cwd(), mirrorsFile)}: ${verified} verified mirror(s) out of ${Object.keys(store.mirrors).length} post(s) processed.`);
  return 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(e => {
    console.error(`❌ ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { resolveOne, main, canonicalPostId };
