'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridge = require('../lib/x_video_bridge');
const { assertNoUrl } = require('../lib/x_source_grok');
const { resolveOne, canonicalPostId } = require('../bin/resolve-video-mirrors');

const grokConfig = { schemaVersion: 1, enabled: true };
const post = {
  account: 'TAOTemplar', id: '2090753190275043378', dateStr: '2026-08-21',
  link: 'https://x.com/TAOTemplar/status/2090753190275043378',
  text: 'Why Bitcast is the most undervalued subnet (DEEP DIVE) https://t.co/abc',
};

test('duration tolerance is relative, with a floor and a ceiling', () => {
  assert.equal(bridge.durationToleranceFor(24), 2);
  assert.equal(bridge.durationToleranceFor(600), 6);
  assert.equal(bridge.durationToleranceFor(5000), 15);
});

test('channel names match on whole words, not substrings', () => {
  assert.equal(bridge.channelNameMatches('TAO Templar', 'TAOTemplar'), true);
  assert.equal(bridge.channelNameMatches('The Opentensor Foundation | Bittensor TAO', 'opentensor'), true);
  assert.equal(bridge.channelNameMatches('NotOpenTensorFake', 'opentensor'), false);
});

test('a mirror needs BOTH duration and channel to agree', () => {
  const meta = { durationS: 1607, channel: 'TAO Templar', channelId: 'UCx' };
  assert.equal(bridge.verifyMatch({ meta, xDurationS: 1606.74, handle: 'TAOTemplar' }).ok, true);
  assert.equal(bridge.verifyMatch({ meta, xDurationS: 24, handle: 'TAOTemplar' }).ok, false, 'wrong duration');
  assert.equal(bridge.verifyMatch({ meta, xDurationS: 1607, handle: 'opentensor' }).ok, false, 'wrong channel');
  assert.equal(bridge.verifyMatch({ meta, xDurationS: null, handle: 'TAOTemplar' }).ok, false, 'unknown X duration');
  assert.equal(bridge.verifyMatch({ meta, xDurationS: 1607, handle: 'TAOTemplar', expectedChannelId: 'UCother' }).ok, false,
    'a configured channelId wins over a matching name');
});

test('captions are made URL-free before entering a prompt', () => {
  const prompt = bridge.buildMirrorPrompt({ handle: 'TAOTemplar', dateStr: '2026-08-21', caption: 'watch piped.video/watch?v=x and https://t.co/a' });
  assert.doesNotThrow(() => assertNoUrl(prompt.split('\n\n').slice(1).join('\n\n')));
  assert.match(prompt, /\[link\]/);
});

test('the mirror answer is parsed and its shape checked', () => {
  assert.deepEqual(bridge.parseMirrorAnswer('DURATION_S=1607\nYOUTUBE_ID=dQw4w9WgXcQ'), { xDurationS: 1607, videoId: 'dQw4w9WgXcQ' });
  assert.deepEqual(bridge.parseMirrorAnswer('DURATION_S=UNKNOWN\nYOUTUBE_ID=NONE'), { xDurationS: null, videoId: null });
  assert.equal(bridge.isWellFormedMirrorAnswer('I think it is on YouTube'), false);
});

test('post ids are cross-checked against their link', () => {
  assert.equal(canonicalPostId(post), post.id);
  assert.throws(() => canonicalPostId({ ...post, id: '2090065450650554684' }), /contradictory/);
  assert.throws(() => canonicalPostId({ ...post, link: 'https://evil.example/TAOTemplar/status/2090753190275043378' }), /invalid/);
});

test('a verified mirror end-to-end, with injected Grok and YouTube', async t => {
  const budgetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-test-'));
  t.after(() => fs.rmSync(budgetDir, { recursive: true, force: true }));
  const runner = async () => JSON.stringify({ text: 'DURATION_S=1607\nYOUTUBE_ID=dQw4w9WgXcQ' });
  const youtubeMetadata = async videoId => ({ videoId, title: 'Bitcast', durationS: 1607, channel: 'TAO Templar', channelId: 'UC92' });
  const ok = await resolveOne(post, { budgetDir, grokConfig, runner, youtubeMetadata, now: '2026-08-22T07:00:00Z' });
  assert.equal(ok.status, 'verified');
  const imitation = await resolveOne({ ...post, id: '2090753190275043379', link: 'https://x.com/TAOTemplar/status/2090753190275043379' },
    { budgetDir, grokConfig, runner, youtubeMetadata, expectedChannelId: 'UC_real', now: '2026-08-22T07:00:00Z' });
  assert.equal(imitation.status, 'rejected', 'a look-alike channel is refused when the channelId is known');
});
