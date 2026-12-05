'use strict';

/**
 * Conversation report parser. Offline: no `grok` call, no quota.
 * The report is written by a model that adds `###`, bullets and bold on its
 * own. A strict parser would return "no topic" on a successful search, i.e. a
 * false absence of news.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseConversationReport,
  buildConversationPrompt,
  resolveConversationNetuids,
  assertNoUrl,
} = require('../lib/x_source_grok');

const SAMPLE = [
  'Here are the topics.',
  '',
  'TOPIC | 1',
  'TITLE | Root stops the forced sale',
  'WHAT | Root no longer sells alpha automatically.',
  'WHY | Liquidity changes hands now.',
  'BULL | Less mechanical selling, argued by @a',
  'BEAR | Nothing replaces revenue, argued by @b',
  'POSTS | 2091288007831863773, 2091247480440815987',
  '',
  '### TOPIC | 2',
  '**TITLE** | Emission gate',
  '- WHAT | The bar cuts the bottom subnets.',
  'POSTS | NONE',
].join('\n');

test('reads blocks and ids', () => {
  const topics = parseConversationReport(SAMPLE);
  assert.equal(topics.length, 2);
  assert.equal(topics[0].title, 'Root stops the forced sale');
  assert.equal(topics[0].bearCase, 'Nothing replaces revenue, argued by @b');
  assert.deepEqual(topics[0].postIds, ['2091288007831863773', '2091247480440815987']);
});

test('tolerates the Markdown prefixes the model adds on its own', () => {
  const topics = parseConversationReport(SAMPLE);
  assert.equal(topics[1].title, 'Emission gate');
  assert.equal(topics[1].whatHappened, 'The bar cuts the bottom subnets.');
});

test('"POSTS | NONE" gives an empty list, not a bogus id', () => {
  assert.deepEqual(parseConversationReport(SAMPLE)[1].postIds, []);
});

test('a block without TITLE is dropped rather than returned half-filled', () => {
  assert.equal(parseConversationReport('TOPIC | 1\nWHAT | something\nPOSTS | NONE').length, 0);
});

test('free text without a TOPIC block creates no topic', () => {
  assert.deepEqual(parseConversationReport('Nothing notable today.'), []);
});

test('a field value may contain pipes', () => {
  assert.equal(parseConversationReport('TOPIC | 1\nTITLE | A | B | C')[0].title, 'A | B | C');
});

test('the conversation prompt contains no URL (web_fetch would cancel the session)', () => {
  assert.doesNotThrow(() => assertNoUrl(buildConversationPrompt(
    '2026-08-22T00:00:00.000Z', '2026-08-23T00:00:00.000Z', 3,
  )));
});

test('resolves explicit netuids and unambiguous aliases', () => {
  assert.deepEqual(resolveConversationNetuids({
    title: 'Dropbox tests LeadPoet',
    whatHappened: '404-GEN (SN17) and LeadPoet are growing.',
    bullCase: 'Lium benefits too.',
  }), [17, 51, 71]);
});

test('an ambiguous alias alone does not create a netuid', () => {
  assert.deepEqual(resolveConversationNetuids({
    title: 'Liquidity and the score worry the market',
  }), []);
});
