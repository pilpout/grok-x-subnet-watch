'use strict';

/**
 * Pure functions of the X collector. Offline: no CLI call, no network.
 * Each test pins a trap that cost a real failed run.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const grok = require('../lib/x_source_grok');

// Real public post ids, checked on 2026-08-21.
const OPENTENSOR_POST = '2090753190275043378';   // 2026-08-21T10:49:39.534Z
const CONST_POST = '2090065450650554684';        // 2026-08-19T13:16:49.630Z

test('an X post id decodes its own timestamp', () => {
  assert.equal(grok.snowflakeDate(OPENTENSOR_POST).toISOString(), '2026-08-21T10:49:39.534Z');
  assert.equal(grok.snowflakeDate(CONST_POST).toISOString(), '2026-08-19T13:16:49.630Z');
});

test('a forged id passes the time guard: it does NOT prove existence', () => {
  // This is why the field is `timestampPlausible` and not `authentic`.
  const target = Date.parse('2026-08-21T10:49:42.430Z');
  const forged = ((BigInt(target) - grok.SNOWFLAKE_EPOCH_MS) << 22n | 1234567n).toString();
  assert.equal(grok.snowflakeDate(forged).toISOString(), '2026-08-21T10:49:42.430Z');
  assert.equal(
    grok.timestampPlausible(forged, { fromMs: Date.parse('2026-08-20'), toMs: Date.parse('2026-08-22') }),
    true,
    'a well-built fake passes: an accepted limit, not a bug',
  );
});

test('the time guard drops out-of-window ids and non-ids', () => {
  const win = { fromMs: Date.parse('2026-08-20'), toMs: Date.parse('2026-08-22') };
  assert.equal(grok.timestampPlausible(OPENTENSOR_POST, win), true);
  assert.equal(grok.timestampPlausible(CONST_POST, win), false, 'Aug 19 is outside the window');
  assert.equal(grok.timestampPlausible('hello', win), false);
  assert.equal(grok.timestampPlausible('42', win), false, 'a number caught in text');
  assert.equal(grok.timestampPlausible('', win), false);
});

test('two concatenated JSON objects: keep the richest, never the first', () => {
  // The real `--json-schema` + X search trap: an empty answer, a search, then
  // the real answer, glued together.
  const trap = '{ "posts": [] }{"posts":[{"id":"1"},{"id":"2"},{"id":"3"}]}';
  assert.throws(() => JSON.parse(trap), 'raw output is not valid JSON');
  assert.equal(grok.richestJsonObject(trap, 'posts').posts.length, 3);
});

test('richestJsonObject returns null when nothing is usable', () => {
  assert.equal(grok.richestJsonObject('text without json', 'posts'), null);
  assert.equal(grok.richestJsonObject('{"other": 1}', 'posts'), null);
});

test('the delimited report is read without any extra model call', () => {
  const report = [
    'Here are the posts found:',
    `opentensor | ${OPENTENSOR_POST} | 2026-08-21T10:49:39Z | Novelty Search :: Subnet 75`,
    `- @const_reborn | ${CONST_POST} | 2026-08-19T13:16:49Z | Robotic simulation | incentives`,
    'Pritensor | NONE',
    'a prose line without a pipe',
  ].join('\n');

  const posts = grok.parseDelimitedReport(report);
  assert.equal(posts.length, 2, '"NONE" and prose are ignored');
  assert.equal(posts[0].account, 'opentensor');
  assert.equal(posts[1].account, 'const_reborn', 'the @ and the bullet are tolerated');
  assert.equal(posts[1].text, 'Robotic simulation | incentives', 'a pipe INSIDE the text survives');
});

test('the report rejects an impossible handle rather than inventing one', () => {
  const report = `this is not a handle at all | ${OPENTENSOR_POST} | 2026-08-21 | text`;
  assert.deepEqual(grok.parseDelimitedReport(report), []);
});

test('the search prompt explicitly forbids inventing ids', () => {
  const prompt = grok.buildSearchPrompt(['opentensor'], '2026-08-20T00:00:00Z', '2026-08-21T00:00:00Z');
  assert.match(prompt, /@opentensor/);
  assert.match(prompt, /Do NOT invent ANY id/);
  assert.match(prompt, /HANDLE \| ID \| DATE_ISO \| TEXT/);
});

test('the search prompt passes its OWN URL guard', () => {
  // Regression: a "<domain>/<handle>/status/<ID>" template in the prompt was
  // read as a URL and blocked the whole collection.
  const prompt = grok.buildSearchPrompt(['opentensor'], '2026-08-21', '2026-08-22');
  assert.doesNotThrow(() => grok.assertNoUrl(prompt));
  assert.match(prompt, /status/, 'the instruction stays understandable without naming a domain');
});

test('URLs, including bare domains with a path, are refused in prompts', () => {
  assert.throws(() => grok.safePrompt('see https://example.com'), /URL not allowed/);
  assert.throws(() => grok.safePrompt('see www.example.com'), /URL not allowed/);
  assert.throws(() => grok.safePrompt('mirror at piped.video/watch?v=abc'), /URL not allowed/);
  assert.ok(grok.safePrompt('plain text').startsWith(grok.NO_FETCH_DIRECTIVE));
});

test('XAI_API_KEY is outside the child environment allowlist', () => {
  // The pay-per-token path: the CLI may switch to it if it finds one.
  assert.ok(!grok.CHILD_ENV_ALLOWLIST.includes('XAI_API_KEY'));
  assert.ok(!grok.CHILD_ENV_ALLOWLIST.some(k => /^XAI_|API_KEY|TOKEN|SECRET/.test(k)));
});

test('batches split accounts and aggregate usage without inventing zeros', () => {
  assert.deepEqual(grok.chunkHandles(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
  const total = grok.aggregateTelemetry([
    { usage: { total_tokens: 10 }, usageStatus: 'reported', totalCostUsd: 0.1 },
    { usage: null, usageStatus: 'unknown' },
  ]);
  assert.equal(total.usage.total_tokens, 10);
  assert.equal(total.usageStatus, 'partial');
});

test('no requested account: explicit error, not an empty list', async () => {
  const r = await grok.fetchAccountsViaGrok({ handles: [], grokConfig: { schemaVersion: 1, enabled: true } });
  assert.equal(r.status, 'error');
  assert.deepEqual(r.items, []);
});

test('a paused Grok makes no call at all', async () => {
  const r = await grok.fetchAccountsViaGrok({ handles: ['opentensor'], grokConfig: { schemaVersion: 1, enabled: false } });
  assert.equal(r.status, 'disabled');
  assert.equal(r.invocations, 0);
});
