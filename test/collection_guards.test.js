'use strict';

/**
 * Budget and process guards around paid Grok calls. Uses injected runners and
 * fake `grok` executables: no real CLI, no quota.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  fetchAccountsViaGrok, fetchConversationsViaGrok, parseEnvelope, runGrok,
} = require('../lib/x_source_grok');
const { withGrokBudget, budgetDay } = require('../lib/grok_run_budget');

const fromISO = '2026-08-20T00:00:00.000Z';
const toISO = '2026-08-22T00:00:00.000Z';
const now = '2026-08-22T07:00:00.000Z';
const grokConfig = { schemaVersion: 1, enabled: true };
const text = 'opentensor | 2090753190275043378 | 2026-08-21 | public post';
const envelope = (textValue = text) => JSON.stringify({ text: textValue,
  usage: { total_tokens: 350742, input_tokens: 82833, output_tokens: 15109, cache_read_input_tokens: 252800 },
  modelUsage: { 'grok-build': { inputTokens: 82833, outputTokens: 15109, costUSD: 0.5 } },
  total_cost_usd: 0.5, num_turns: 1, sessionId: 'fixture-session',
});
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function options(t, extra = {}) {
  return { handles: ['opentensor'], fromISO, toISO, now, budgetDir: tempDir(t, 'grok-guard-test-'), grokConfig, ...extra };
}

test('a pipeline retry and a forced refresh reuse the paid collection', async t => {
  let calls = 0;
  const opts = options(t, { runner: async args => {
    calls++;
    assert.equal(args[args.indexOf('--max-turns') + 1], '1');
    return envelope();
  } });
  const first = await fetchAccountsViaGrok(opts);
  assert.equal(first.status, 'ok');
  assert.equal(first.items[0].link, 'https://x.com/opentensor/status/2090753190275043378');
  // The caller retries the whole pipeline later, with a slid window.
  const retry = await fetchAccountsViaGrok({ ...opts, force: true, toISO: '2026-08-22T12:00:00Z' });
  assert.equal(calls, 1);
  assert.equal(retry.collection.reused, true);
  assert.deepEqual(retry.window, first.window);
  assert.deepEqual(retry.items, first.items);
  assert.equal(retry.usage.total_tokens, 350742);
  assert.equal(retry.totalCostUsd, 0.5);
});

test('an unparseable paid answer keeps prose and usage, without a reformatting call or retry', async t => {
  let calls = 0;
  const opts = options(t, { runner: async () => { calls++; return envelope('Answer without any id'); } });
  const first = await fetchAccountsViaGrok(opts);
  assert.equal(first.status, 'error');
  assert.equal(first.prose, 'Answer without any id');
  assert.equal(first.usage.total_tokens, 350742);
  await fetchAccountsViaGrok({ ...opts, force: true });
  assert.equal(calls, 1);
});

test('the local JSON fallback handles braces in text and does not spend again', async t => {
  let calls = 0;
  const report = JSON.stringify({ posts: [] }) + JSON.stringify({ posts: [null,
    { account: 'opentensor', id: '2090753190275043378', text: 'data { incomplete' },
  ] });
  const result = await fetchAccountsViaGrok(options(t, { runner: async () => { calls++; return envelope(report); } }));
  assert.equal(result.status, 'ok');
  assert.equal(result.items.length, 1);
  assert.equal(calls, 1);
});

test('an explicit empty report is cached as an uncertain "empty"', async t => {
  let calls = 0;
  const opts = options(t, { runner: async () => { calls++; return envelope('opentensor | NONE'); } });
  assert.equal((await fetchAccountsViaGrok(opts)).status, 'empty');
  assert.equal((await fetchAccountsViaGrok(opts)).status, 'empty');
  assert.equal(calls, 1);
});

test('a conversation failure keeps measured usage and consumes its own reservation', async t => {
  let calls = 0;
  const opts = options(t, { runner: async () => {
    calls++;
    throw Object.assign(new Error('grok: timeout'), {
      usage: { total_tokens: 4000 }, usageStatus: 'partial', totalCostUsd: 0.02,
    });
  } });
  const first = await fetchConversationsViaGrok(opts);
  assert.equal(first.status, 'error');
  assert.equal(first.usage.total_tokens, 4000);
  assert.equal(first.usageStatus, 'partial');
  await fetchConversationsViaGrok({ ...opts, force: true });
  assert.equal(calls, 1);
});

test('the budget strips private-looking keys before persisting', async t => {
  const budgetDir = tempDir(t, 'grok-budget-private-');
  const result = await withGrokBudget({ collector: 'accounts', scope: { handles: ['a'] }, budgetDir, now, grokConfig },
    async () => ({ status: 'ok', items: [], prompt: 'secret prompt', nested: { api_key: 'k', kept: 1 } }));
  assert.equal(result.prompt, undefined);
  assert.deepEqual(result.nested, { kept: 1 });
  const stored = fs.readFileSync(path.join(budgetDir, budgetDay(new Date(now)), 'accounts.result.json'), 'utf8');
  assert.doesNotMatch(stored, /secret prompt|"k"/);
});

test('a tampered stored result is refused, not reused', async t => {
  const budgetDir = tempDir(t, 'grok-budget-tamper-');
  const run = async () => ({ status: 'ok', items: [{ id: '1' }] });
  const opts = { collector: 'accounts', scope: { handles: ['a'] }, budgetDir, now, grokConfig };
  await withGrokBudget(opts, run);
  const file = path.join(budgetDir, budgetDay(new Date(now)), 'accounts.result.json');
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"1"', '"2"'));
  const again = await withGrokBudget(opts, run);
  assert.equal(again.status, 'error');
  assert.match(again.reasons[0], /budget_integrity_error/);
});

test('video mirrors are limited to three per budget day', async t => {
  const budgetDir = tempDir(t, 'grok-budget-video-');
  const statuses = [];
  for (const postId of ['1', '2', '3', '4']) {
    const r = await withGrokBudget({ collector: 'video_mirrors', scope: { postId }, budgetDir, now, grokConfig },
      async () => ({ status: 'ok' }));
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, ['ok', 'ok', 'ok', 'error']);
});

test('CLI usage is numeric and absent usage is unknown, never zero', () => {
  assert.equal(parseEnvelope('{"text":"x"}').usageStatus, 'unknown');
  const parsed = parseEnvelope(JSON.stringify({ text: 'x', usage: {
    total_tokens: 42, input_tokens: -1, output_tokens: 'not a number', token_secret: 'not retained',
  }, total_cost_usd: 0 }));
  assert.deepEqual(parsed.usage, { total_tokens: 42 });
  assert.equal(parsed.totalCostUsd, 0);
  assert.equal(parsed.usageStatus, 'reported');
  assert.throws(() => parseEnvelope('{raw private diagnostic'), /unreadable/);
});

function fakeGrok(t, prefix, body) {
  const dir = tempDir(t, prefix);
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; });
  fs.writeFileSync(path.join(dir, 'grok'), `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  return dir;
}

test('a timeout preserves emitted usage and never exposes raw stderr', { skip: process.platform === 'win32' }, async t => {
  const dir = fakeGrok(t, 'fake-grok-', `process.stdout.write(${JSON.stringify(envelope())});\nprocess.stderr.write('PRIVATE_DIAGNOSTIC');\nsetInterval(()=>{},1000);`);
  // macOS can spend >1 s inspecting a new executable before Node starts.
  const timeoutMs = process.platform === 'darwin' ? 3000 : 800;
  await assert.rejects(runGrok([], { cwd: dir, timeoutMs, grokConfig }), error => {
    assert.match(error.message, /timeout/);
    assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC/);
    assert.equal(error.usage.total_tokens, 350742);
    assert.equal(error.usageStatus, 'partial');
    return true;
  });
});

test('an expired login is diagnosed without leaking stderr or passing an API key', { skip: process.platform === 'win32' }, async t => {
  const oldKey = process.env.XAI_API_KEY;
  t.after(() => { if (oldKey === undefined) delete process.env.XAI_API_KEY; else process.env.XAI_API_KEY = oldKey; });
  const observedFile = path.join(os.tmpdir(), `grok-observed-${process.pid}.json`);
  t.after(() => fs.rmSync(observedFile, { force: true }));
  const dir = fakeGrok(t, 'fake-grok-auth-', `require('fs').writeFileSync(${JSON.stringify(observedFile)}, JSON.stringify({
  args: process.argv.slice(2), apiKeyPresent: 'XAI_API_KEY' in process.env
}));
process.stderr.write('PRIVATE_DIAGNOSTIC Not signed in. Run grok login --device-code');
process.exitCode = 1;`);
  process.env.XAI_API_KEY = 'test-only-do-not-forward';
  await assert.rejects(runGrok(['-p', 'fixture'], { cwd: dir, timeoutMs: 5000, grokConfig }), error => {
    assert.match(error.message, /GROK_AUTH_REQUIRED/);
    assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC|test-only/);
    return true;
  });
  const observed = JSON.parse(fs.readFileSync(observedFile));
  assert.equal(observed.apiKeyPresent, false);
  assert.equal(observed.args[0], '--no-auto-update');
});

test('a timeout kills subprocesses holding stdout open and settles promptly', { skip: process.platform === 'win32' }, async t => {
  const marker = path.join(os.tmpdir(), `grok-child-still-running-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const descendant = `setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'continued');},1400);setInterval(()=>{},1000);`;
  const dir = fakeGrok(t, 'fake-grok-child-', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'inherit'});\nsetInterval(()=>{},1000);`);
  const start = Date.now();
  await assert.rejects(runGrok([], { cwd: dir, timeoutMs: 400, grokConfig }), /timeout/);
  assert.ok(Date.now() - start < 1300, 'the timeout must settle even with inherited pipes');
  await new Promise(resolve => setTimeout(resolve, 1400));
  assert.equal(fs.existsSync(marker), false, 'the descendant must stop with its parent');
});

test('an outdated CLI is named, so the fix is `grok update`', { skip: process.platform === 'win32' }, async t => {
  const dir = fakeGrok(t, 'fake-grok-old-', `process.stdout.write(JSON.stringify({ type: 'error', message: 'API error (status 426 Upgrade Required): Your Grok CLI version (1.0.5) is outdated.' }));
process.exitCode = 1;`);
  await assert.rejects(runGrok(['-p', 'fixture'], { cwd: dir, timeoutMs: 5000, grokConfig }), /GROK_CLI_OUTDATED/);
});
