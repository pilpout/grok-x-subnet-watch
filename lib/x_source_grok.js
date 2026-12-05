'use strict';

/**
 * Collect X (Twitter) posts and conversations through the Grok Build CLI,
 * running headless on a subscription login (no per-token API key).
 *
 * ══ THREE MEASURED CONSTRAINTS, all counter-intuitive ══
 *
 * 1. `--json-schema` is FORBIDDEN together with X search.
 *    Measured twice: the model emits an EMPTY answer, then searches, then emits
 *    the real one, both concatenated in one text field:
 *        { "posts": [] }{"posts":[{...3 real posts...}]}
 *    `JSON.parse` fails on the whole; a tolerant parser that takes the FIRST
 *    object reads "no posts" although the search succeeded. One attempt even
 *    returned the empty object without searching at all.
 *    ⇒ Search in PROSE with a delimited line format, parsed locally. A broken
 *      format never triggers a second paid call.
 *
 * 2. Snowflake decoding does NOT prove authenticity.
 *    An X post id is `(timestamp << 22) | bits`: anyone can forge an id that
 *    decodes to the chosen millisecond in one line. The field is therefore
 *    named `timestampPlausible`, never `authentic`. It is a useful NEGATIVE
 *    test (a model inventing ids without computing snowflakes fails it),
 *    nothing more.
 *
 * 3. The X search tool returns ~10 posts per call, so Grok paginates.
 *    Measured: ~259k tokens for 3 accounts over 1 day, ~872k over 7 days.
 *    ⇒ SHORT windows, one run per day (see grok_run_budget.js). Never call
 *      this from an HTTP route or a dashboard refresh.
 *
 * ⚠ Grok is a DISCOVERY source, not a deterministic collector. Measured
 * against a Nitter snapshot: recall 9/15 = 60% on one week, while it found 80
 * posts Nitter never saw. An empty answer proves NOTHING, hence
 * `status: 'empty'`, which is not `'ok'` with zero posts.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findAliasesInText } = require('./subnet_aliases');
const { withGrokBudget } = require('./grok_run_budget');
const { getGrokAvailability, disabledGrokResult } = require('./grok_availability');

/** X snowflake epoch. */
const SNOWFLAKE_EPOCH_MS = 1288834974657n;

/** A paginated search call can take several minutes (measured: 159-364 s). */
const DEFAULT_SEARCH_TIMEOUT_MS = 600000;

/**
 * Environment passed to the child process: an ALLOWLIST. A sandbox does not
 * prevent READING, and a hostile prompt could echo a secret present in the
 * environment.
 *
 * ⚠ `XAI_API_KEY` is deliberately absent: it is the pay-per-token path, and
 * the CLI may switch to it if it finds one. The subscription path is the
 * `grok login` session stored by the CLI.
 */
const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'USER', 'LOGNAME'];

function childEnv() {
  const env = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/** Timestamp encoded in an X post id. */
function snowflakeDate(id) {
  const digits = String(id || '').trim();
  if (!/^\d{15,25}$/.test(digits)) return null;
  try {
    return new Date(Number((BigInt(digits) >> 22n) + SNOWFLAKE_EPOCH_MS));
  } catch (_) {
    return null;
  }
}

/**
 * Is the id temporally compatible with the requested window?
 * ⚠ Says NOTHING about whether the post exists (constraint 2). Filters out
 * obviously unrelated ids (a number caught in text, a two-year-old post) and
 * catches crude invention.
 */
function timestampPlausible(id, { fromMs, toMs }) {
  const date = snowflakeDate(id);
  if (!date) return false;
  const ms = date.getTime();
  return ms >= fromMs && ms <= toMs;
}

/**
 * No URL may enter a Grok prompt.
 *
 * Measured at the cost of four lost runs: as soon as a prompt contains a URL,
 * the model attempts a `web_fetch`. Its fetch tool has an allowlist of ~87
 * domains, and x.com is not one of them. Headless, nobody can grant the
 * permission, so the session is cancelled on turn 2
 * (`cancellationCategory: PermissionCancelled`). Nothing in the output says
 * "URL blocked": you just read an answer cut mid-sentence.
 *
 * The same prompt WITHOUT a URL and with an explicit "do not open pages"
 * directive ends cleanly (`end_turn`) in one turn. The directive is added to
 * EVERY prompt: the model otherwise goes looking for a web transcript on its own.
 *
 * Bare domains count too: a caption carrying `piped.video/watch?v=…`, with no
 * scheme and no `www.`, is still read as a URL by the model.
 */
const URL_IN_PROMPT_RE = /https?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/i;
const NO_FETCH_DIRECTIVE =
  'Do NOT open any web page and do not use any URL-fetching tool: '
  + 'answer only from the X search. If the search is not enough, '
  + 'say so plainly instead of looking elsewhere.';

function assertNoUrl(prompt) {
  const hit = String(prompt || '').match(URL_IN_PROMPT_RE);
  if (hit) {
    throw new Error(
      `x_source_grok: URL not allowed in a Grok prompt ("${hit[0]}"): `
      + 'it triggers a web_fetch outside the allowlist and the session is cancelled without a clear message.',
    );
  }
}

/** Prompt ready to send: URL-free, and carrying the no-fetch directive. */
function safePrompt(body) {
  assertNoUrl(body);
  return `${NO_FETCH_DIRECTIVE}\n\n${body}`;
}

// Only numeric usage counters are retained; raw stderr can contain credentials.
const USAGE_FIELDS = new Set([
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'reasoning_tokens', 'total_tokens', 'num_model_calls', 'model_calls',
  'inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens',
  'reasoningTokens', 'totalTokens', 'modelCalls', 'costUSD', 'costUsd', 'totalCostUsd',
]);
function numericUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = Object.entries(value).filter(([key, n]) => USAGE_FIELDS.has(key)
    && typeof n === 'number' && Number.isFinite(n) && n >= 0);
  return fields.length ? Object.fromEntries(fields) : null;
}

/** Usage declared by the CLI; a reported cost is not an invoice nor a spending cap. */
function usageTelemetry(payload = {}, incomplete = false) {
  const usage = numericUsage(payload.usage);
  const modelUsage = Object.fromEntries(Object.entries(payload.modelUsage || {})
    .filter(([model]) => /^[a-zA-Z0-9._:/-]{1,160}$/.test(model))
    .map(([model, counters]) => [model, numericUsage(counters)])
    .filter(([, counters]) => counters));
  const cost = payload.total_cost_usd ?? payload.totalCostUsd;
  const totalCostUsd = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null;
  const measured = usage !== null || Object.keys(modelUsage).length > 0 || totalCostUsd !== null;
  return {
    usage,
    modelUsage: Object.keys(modelUsage).length ? modelUsage : null,
    totalCostUsd,
    usageStatus: measured ? (incomplete ? 'partial' : 'reported') : 'unknown',
    numTurns: Number.isInteger(payload.num_turns) ? payload.num_turns : null,
    sessionId: typeof payload.sessionId === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(payload.sessionId)
      ? payload.sessionId : null,
  };
}

function parseEnvelope(raw) {
  let payload;
  try { payload = JSON.parse(raw); } catch (_) { throw new Error('unreadable Grok JSON output'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('invalid Grok envelope');
  }
  const telemetry = usageTelemetry(payload);
  if (payload.is_error === true || payload.type === 'error') {
    throw Object.assign(new Error('Grok reported a failure'), telemetry);
  }
  return { text: typeof payload.text === 'string' ? payload.text : '', ...telemetry };
}

function partialTelemetry(raw) {
  // JSON mode usually emits only at completion. Missing output is UNKNOWN,
  // never zero. Preserve a complete envelope received before a timeout/exit.
  try { return usageTelemetry(JSON.parse(raw), true); }
  catch (_) { return usageTelemetry(); }
}

function runGrok(args, { timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS, cwd, grokConfig, grokConfigPath } = {}) {
  const availability = getGrokAvailability({ config: grokConfig, configPath: grokConfigPath });
  if (!availability.enabled) {
    return Promise.reject(Object.assign(new Error('Grok paused; no process started.'), {
      code: 'GROK_DISABLED', ...disabledGrokResult(availability),
    }));
  }
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32';
    const child = spawn('grok', ['--no-auto-update', ...args], { cwd, env: childEnv(), detached: processGroup, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let authRequired = false;
    let upgradeRequired = false;
    let stderrTail = '';
    let settled = false;
    let failure = null;
    let killTimer = null;
    const fail = message => {
      if (failure) return;
      failure = message;
      try {
        // Kill descendants too: an inherited output pipe must not hold the
        // timeout promise open or let a search subprocess keep running.
        if (processGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (_) { child.kill('SIGKILL'); }
      killTimer = setTimeout(() => done(failure), 500);
    };
    const timer = setTimeout(() => fail(`grok: timeout after ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    // An outdated CLI is refused server-side (HTTP 426) and exits with a bare
    // code 1: recognise it so the fix (`grok update`) is named, not guessed.
    const OUTDATED_RE = /status 426|upgrade required|cli version .{0,40}outdated/i;
    child.stdout.on('data', c => {
      if (stdout.length + c.length > 4 * 1024 * 1024) fail('grok: output too large');
      else stdout += c;
      if (OUTDATED_RE.test(stdout.slice(-4096))) upgradeRequired = true;
    });
    // Recognize a login failure without persisting credentials or raw diagnostics.
    child.stderr.on('data', chunk => {
      stderrTail = (stderrTail + String(chunk)).slice(-2048);
      if (/not signed in|not authenticated|grok login --device-(?:code|auth)/i.test(stderrTail)) authRequired = true;
      if (OUTDATED_RE.test(stderrTail)) upgradeRequired = true;
    });
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (error) { child.stdout.destroy(); child.stderr.destroy(); }
      if (error) reject(Object.assign(new Error(error), partialTelemetry(stdout)));
      else resolve(stdout);
    };
    child.on('error', () => done('grok not found or not executable'));
    child.on('close', code => done(failure || (upgradeRequired && code !== 0
      ? 'GROK_CLI_OUTDATED: the server refused this CLI version; run `grok update`'
      : authRequired
        ? 'GROK_AUTH_REQUIRED: sign in again with `grok login --device-code` (subscription only)'
        : code !== 0 ? `grok exited with code ${code}` : null)));
  });
}

/**
 * Decode possibly CONCATENATED JSON objects and return the richest one.
 * Safety net for constraint 1: an empty object first must never be read as
 * "no posts".
 */
function richestJsonObject(text, key) {
  const out = [];
  let i = 0;
  const source = String(text || '');
  while (i < source.length) {
    const start = source.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let end = -1;
    let quoted = false;
    let escaped = false;
    for (let j = start; j < source.length; j++) {
      const ch = source[j];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) break;
    try {
      const obj = JSON.parse(source.slice(start, end + 1));
      if (obj && Array.isArray(obj[key])) out.push(obj);
    } catch (_) { /* not JSON: move on */ }
    i = end + 1;
  }
  if (out.length === 0) return null;
  return out.reduce((best, cur) => (cur[key].length > best[key].length ? cur : best));
}

/**
 * Read the `HANDLE | ID | DATE | TEXT` report requested by the prompt.
 *
 * This is the MAIN path and it costs nothing. A first version sent the prose
 * to a SECOND model call to structure it, although a structured format had
 * just been requested. That second call timed out (120 s) after a 342 s,
 * 374k-token search: the whole collection was lost at the last step, to parse
 * text that `split('|')` reads perfectly well. Every fallback is now local.
 *
 * Tolerant by design: a line may be prefixed (bullet, number), the handle may
 * or may not carry its `@`, and the text itself may contain pipes, hence the
 * split limited to 4 fields.
 */
function parseDelimitedReport(text) {
  const posts = [];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    if (!line.includes('|')) continue;

    const parts = line.split('|').map(p => p.trim());
    if (parts.length < 3) continue;

    const account = parts[0].replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(account)) continue;
    if (/^none$/i.test(parts[1] || '')) continue;

    const id = (parts[1] || '').match(/\d{15,25}/)?.[0];
    if (!id) continue;

    posts.push({
      account,
      id,
      date: parts[2] || '',
      text: parts.slice(3).join(' | ').trim(),
    });
  }
  return posts;
}

function buildSearchPrompt(handles, fromISO, toISO) {
  return [
    `Search X (Twitter) for posts published by these accounts between ${fromISO} and ${toISO}:`,
    ...handles.map(h => `@${h}`),
    '',
    'For EACH post found, write one line in exactly this format:',
    'HANDLE | ID | DATE_ISO | TEXT',
    // ⚠ Do NOT write an example URL here, not even as a template: assertNoUrl
    // rejects it, rightly so, because the model would read it as an address to
    // open. A template like "<domain>/<handle>/status/<ID>" once blocked the
    // whole collection. The instruction works without naming a domain.
    'where ID is the number that follows /status/ in the post address.',
    '',
    'Include reposts and replies. Do NOT invent ANY id: only cite posts the search',
    'actually returned. If an account published nothing in the window, write "HANDLE | NONE".',
  ].join('\n');
}

/**
 * Account batching.
 *
 * Measured: ONE request for 7 accounts over 2 days went past 600 s, while a
 * single account over 3 days answered in 93 s. One slow call lost all seven
 * accounts. Several small calls, two at a time, bound the wall-clock time and
 * isolate a failing batch.
 *
 * Cost: each call paginates for its own accounts, so the token sum can exceed
 * a single call's; it is measured per batch and totalled.
 */
const DEFAULT_ACCOUNT_BATCH_SIZE = 2;
const DEFAULT_ACCOUNT_CONCURRENCY = 2;
/** Ceiling for all batches together; a scheduler's own timeout must stay above it. */
const DEFAULT_ACCOUNTS_DEADLINE_MS = 900000;

function chunkHandles(handles, size) {
  const n = Math.max(1, Math.floor(size) || 1);
  const out = [];
  for (let i = 0; i < handles.length; i += n) out.push(handles.slice(i, i + n));
  return out;
}

function sumUsage(list) {
  const total = {};
  for (const usage of list) {
    if (!usage) continue;
    for (const [key, value] of Object.entries(usage)) {
      if (USAGE_FIELDS.has(key) && typeof value === 'number' && Number.isFinite(value)) {
        total[key] = (total[key] || 0) + value;
      }
    }
  }
  return Object.keys(total).length ? total : null;
}

/** Aggregated telemetry: never an invented zero for an unmeasured batch. */
function aggregateTelemetry(batches) {
  const measured = batches.filter(b => b.usageStatus === 'reported' || b.usageStatus === 'partial');
  const modelUsage = {};
  for (const b of batches) {
    for (const [model, counters] of Object.entries(b.modelUsage || {})) {
      modelUsage[model] = sumUsage([modelUsage[model], counters]);
    }
  }
  const costs = batches.map(b => b.totalCostUsd).filter(c => typeof c === 'number');
  return {
    usage: sumUsage(batches.map(b => b.usage)),
    modelUsage: Object.keys(modelUsage).length ? modelUsage : null,
    totalCostUsd: costs.length ? costs.reduce((a, c) => a + c, 0) : null,
    usageStatus: measured.length === 0 ? 'unknown'
      : (measured.length === batches.length && measured.every(b => b.usageStatus === 'reported') ? 'reported' : 'partial'),
    numTurns: null,
    sessionId: null,
  };
}

/**
 * Collect the posts of the requested accounts, in batches.
 *
 * Status: `error` only if NO batch succeeded; otherwise `ok` (at least one
 * post) or `empty`. Accounts of a failed or unlaunched batch are listed in
 * `failedHandles`: callers must treat them as "not observed because of an
 * error", never as "published nothing".
 */
async function collectAccounts({
  handles,
  fromISO,
  toISO = new Date().toISOString(),
  searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  batchSize = DEFAULT_ACCOUNT_BATCH_SIZE,
  concurrency = DEFAULT_ACCOUNT_CONCURRENCY,
  deadlineMs = DEFAULT_ACCOUNTS_DEADLINE_MS,
  runner = runGrok,
  clock = () => Date.now(),
  grokConfig, grokConfigPath,
} = {}) {
  if (!Array.isArray(handles) || handles.length === 0) {
    return { status: 'error', items: [], reasons: ['no account requested'], usage: null };
  }
  const batches = chunkHandles(handles, batchSize);
  if (batches.length === 1) {
    const single = await collectAccountBatch({ handles, fromISO, toISO, searchTimeoutMs, runner, grokConfig, grokConfigPath });
    return { ...single, failedHandles: single.status === 'error' ? [...handles] : [] };
  }

  const startedAt = clock();
  const results = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const index = next++;
      const group = batches[index];
      const remaining = deadlineMs - (clock() - startedAt);
      if (remaining < 30000) {
        results[index] = { handles: group, status: 'error', items: [], durationMs: 0, usageStatus: 'unknown',
          reasons: ['not launched: global batch deadline reached'] };
        continue;
      }
      const t0 = clock();
      const r = await collectAccountBatch({
        handles: group, fromISO, toISO, runner, grokConfig, grokConfigPath,
        searchTimeoutMs: Math.min(searchTimeoutMs, remaining),
      });
      results[index] = { ...r, handles: group, durationMs: clock() - t0 };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, batches.length)) }, worker));

  const seen = new Set();
  const items = [];
  const reasons = [];
  const failedHandles = [];
  results.forEach((r, i) => {
    const label = `batch ${i + 1}/${results.length} (${r.handles.map(h => '@' + h).join(', ')})`;
    reasons.push(`${label}: ${r.status}${r.reasons?.length ? ' — ' + r.reasons.join(' | ') : ''}`);
    if (r.status === 'error') { failedHandles.push(...r.handles); return; }
    for (const item of r.items || []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  });
  const okBatches = results.filter(r => r.status !== 'error').length;
  return {
    status: okBatches === 0 ? 'error' : (items.length > 0 ? 'ok' : 'empty'),
    items,
    reasons,
    failedHandles,
    ...aggregateTelemetry(results),
    accountsQueried: handles.length,
    batches: results.map(r => ({
      handles: r.handles, status: r.status, items: (r.items || []).length, durationMs: r.durationMs,
      usage: r.usage || null, totalCostUsd: r.totalCostUsd ?? null, usageStatus: r.usageStatus || 'unknown',
      reasons: r.reasons || [],
    })),
  };
}

/** One Grok call for one batch of accounts. */
async function collectAccountBatch({
  handles,
  fromISO,
  toISO = new Date().toISOString(),
  searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  runner = runGrok,
  grokConfig, grokConfigPath,
} = {}) {
  const reasons = [];
  if (!Array.isArray(handles) || handles.length === 0) {
    return { status: 'error', items: [], reasons: ['no account requested'], usage: null };
  }

  const fromMs = Date.parse(fromISO);
  const toMs = Date.parse(toISO);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { status: 'error', items: [], reasons: ['invalid time window'], usage: null };
  }

  // Empty working directory: no repository or secret in the agent's context.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-x-'));
  try {
    // ── 1. Search, in PROSE (a schema would break the output, see header) ──
    let search;
    try {
      const raw = await runner([
        '--cwd', workDir, '--no-subagents', '--max-turns', '1', '--output-format', 'json',
        '-p', safePrompt(buildSearchPrompt(handles, fromISO, toISO)),
      ], { timeoutMs: searchTimeoutMs, cwd: workDir, grokConfig, grokConfigPath });
      search = parseEnvelope(raw);
    } catch (e) {
      return { status: 'error', items: [], reasons: [`search: ${e.message}`], ...errorTelemetry(e) };
    }

    if (!search.text.trim()) {
      return { status: 'error', items: [], reasons: ['search: empty answer from the CLI'], ...searchTelemetry(search) };
    }

    // ── 2. Read the report. The column format was REQUESTED by the prompt:
    //       reading it ourselves is free, immediate and deterministic. ──
    const posts = parseDelimitedReport(search.text);
    if (posts.length > 0) reasons.push(`report read directly (${posts.length} line(s)), no extra call`);

    // Local JSON recovery only. Never pay to reformat a paid search.
    const structured = posts.length > 0 ? { posts } : richestJsonObject(search.text, 'posts');
    const emptyHandles = new Set(search.text.split('\n').map(line => line.match(
      /^\s*(?:[-*•]|\d+[.)])?\s*@?([A-Za-z0-9_]{1,15})\s*\|\s*NONE\s*$/i,
    )?.[1]?.toLowerCase()).filter(Boolean));
    const explicitEmpty = handles.every(handle => emptyHandles.has(handle.replace(/^@/, '').toLowerCase()));
    if (!structured && !explicitEmpty) {
      return {
        status: 'error', items: [],
        reasons: [...reasons, 'format not followed: report kept, no new Grok call'],
        ...searchTelemetry(search), prose: search.text,
      };
    }

    // ── 3. Time-window guard and de-duplication ──
    const wanted = new Map(handles.map(h => [h.toLowerCase().replace(/^@/, ''), h]));
    const seen = new Set();
    const items = [];
    let rejectedWindow = 0;
    let rejectedHandle = 0;

    for (const post of (structured?.posts || [])) {
      if (!post || typeof post !== 'object' || Array.isArray(post)
          || typeof post.id !== 'string' || typeof post.account !== 'string'
          || typeof post.text !== 'string') continue;
      const id = String(post.id || '').trim();
      const handleKey = String(post.account || '').trim().replace(/^@/, '').toLowerCase();
      if (!wanted.has(handleKey)) { rejectedHandle += 1; continue; }
      if (seen.has(id)) continue;
      if (!timestampPlausible(id, { fromMs, toMs })) { rejectedWindow += 1; continue; }
      seen.add(id);

      const date = snowflakeDate(id);
      items.push({
        account: wanted.get(handleKey),
        id,
        date: date.toISOString(),
        dateStr: date.toISOString().slice(0, 10),
        text: String(post.text || '').trim(),
        link: `https://x.com/${wanted.get(handleKey)}/status/${id}`,
        // Deliberate name: see constraint 2 in the header.
        timestampPlausible: true,
      });
    }

    if (rejectedWindow) reasons.push(`${rejectedWindow} id(s) outside the window or undecodable, dropped`);
    if (rejectedHandle) reasons.push(`${rejectedHandle} post(s) attributed to an unrequested account, dropped`);

    // ⚠ Zero posts is NOT a success. Grok misses a share of what it should see:
    // an empty answer can mean "published nothing" as well as "found nothing".
    // Callers must be able to tell the two apart.
    return {
      status: items.length > 0 ? 'ok' : 'empty',
      items,
      reasons,
      ...searchTelemetry(search),
      accountsQueried: handles.length,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CONVERSATIONS: what is X talking about right now (GLOBAL search)
//
// ⚠ Not the same question as fetchAccountsViaGrok, and neither replaces the other:
//   - fetchAccountsViaGrok: "what did MY accounts publish?" → monitoring of a
//     closed perimeter, checkable post by post.
//   - fetchConversationsViaGrok: "what is X discussing, including accounts I do
//     not follow?" → discovery on an open perimeter, so NEITHER exhaustive NOR
//     deterministic. Two runs return different topics.
//
// This output is a POINTER to debates, not a source of facts. The "arguments"
// are reported by the model and may be rephrased, misattributed or invented.
// Only the post ids are checkable, hence `postIds`, checked by snowflake.
// ─────────────────────────────────────────────────────────────────────────────

/** Report fields → output keys. */
const CONVERSATION_FIELDS = new Map([
  ['TITLE', 'title'],
  ['WHAT', 'whatHappened'],
  ['WHY', 'whyNow'],
  ['BULL', 'bullCase'],
  ['BEAR', 'bearCase'],
]);

function buildConversationPrompt(fromISO, toISO, topicCount) {
  return [
    `Search X (Twitter) for the most active conversations between ${fromISO} and ${toISO}`,
    'about Bittensor, the TAO token and its subnets.',
    'Prioritise new, checkable events that could change supply of or demand for a subnet ALPHA token over 7 or 30 days: real launches, paying usage, revenue, tokenomics, incidents or network rule changes.',
    'In WHAT, give the netuid, the date of the fact (distinct from when it was reposted), what is announced versus already shipped, and who confirms it. If unknown, say so.',
    'In WHY, explain the concrete link with the token: who should buy, pay, lock or sell ALPHA and why. Do not invent that link; good product news is not enough.',
    'In BEAR, look for denials, conflicts of interest, reposts of the same origin and what would invalidate the thesis. Do not count several reposts as independent confirmations.',
    'Do not turn popularity, likes, views or impressions into financial volume. Quote flow figures only when sourced, with period and unit. No promise or probability of profit.',
    '',
    `Keep the ${topicCount} most interesting topics. For EACH, write exactly this block:`,
    '',
    'TOPIC | <number>',
    'TITLE | <short title, one line>',
    'WHAT | <what happened, factual>',
    'WHY | <why this topic is rising NOW>',
    'BULL | <the strongest argument of the favourable side, and who makes it>',
    'BEAR | <the strongest argument of the sceptical side, and who makes it>',
    'POSTS | <numeric ids of the posts carrying this debate, comma-separated>',
    '',
    'One field per line, never a line break inside a field.',
    'Ids are the numbers that follow /status/ in a post address.',
    'Do NOT invent ANY id: only cite posts the search actually returned.',
    'A topic without an identifiable post is acceptable: write "POSTS | NONE".',
    'Really look for both sides; if everyone agrees, say so in BEAR instead of',
    'fabricating an objection.',
  ].join('\n');
}

/**
 * Read the conversation report in `KEY | value` blocks.
 * Tolerant of the formatting prefixes (`###`, bullets, Markdown bold) the model
 * adds on its own.
 */
function parseConversationReport(text) {
  const topics = [];
  let current = null;

  const flush = () => {
    if (current && current.title) topics.push(current);
    current = null;
  };

  for (const rawLine of String(text || '').split('\n')) {
    // ⚠ ORDER matters: strip bold BEFORE bullets. Otherwise the bullet rule
    // eats the first star of `**TITLE**`, leaving the key `*TITLE`, which
    // matches nothing, and the whole block is silently ignored.
    const line = rawLine
      .replace(/^\s*#{1,6}\s*/, '')
      .replace(/\*\*/g, '')
      .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '')
      .trim();
    if (!line.includes('|')) continue;

    const sep = line.indexOf('|');
    const key = line.slice(0, sep).trim().toUpperCase();
    const value = line.slice(sep + 1).trim();

    if (key === 'TOPIC') { flush(); current = { title: '', postIds: [] }; continue; }
    if (!current) continue;

    if (key === 'POSTS') {
      if (!/^none$/i.test(value)) {
        current.postIds = (value.match(/\d{15,25}/g) || []);
      }
      continue;
    }

    const field = CONVERSATION_FIELDS.get(key);
    if (field) current[field] = value;
  }
  flush();
  return topics;
}

/**
 * Resolve the netuids a conversation mentions, deterministically, without
 * asking the model for a new decision field. Explicit `SN71` / `subnet 71`
 * forms come first; ambiguous aliases are ignored unless a number backs them.
 * This is the boundary between Grok's prose and automated consumers.
 */
function resolveConversationNetuids(topic) {
  const text = [
    topic?.title,
    topic?.whatHappened,
    topic?.whyNow,
    topic?.bullCase,
    topic?.bearCase,
  ].filter(Boolean).join(' ');
  const found = new Set();
  for (const match of text.matchAll(/\b(?:SN|subnet)\s*#?\s*(\d{1,4})\b/gi)) {
    const netuid = Number(match[1]);
    if (Number.isInteger(netuid) && netuid > 0 && netuid <= 4096) found.add(netuid);
  }
  for (const hit of findAliasesInText(text)) {
    if (!hit.ambiguous) found.add(Number(hit.netuid));
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * @returns {Promise<{status:'ok'|'error', topics:Array, reasons:string[], usage:object|null}>}
 */
async function collectConversations({
  fromISO,
  toISO = new Date().toISOString(),
  topicCount = 3,
  searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  runner = runGrok,
  grokConfig, grokConfigPath,
} = {}) {
  const reasons = [];
  const fromMs = Date.parse(fromISO);
  const toMs = Date.parse(toISO);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { status: 'error', topics: [], reasons: ['invalid time window'], usage: null };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-xconv-'));
  try {
    let search;
    try {
      const raw = await runner([
        '--cwd', workDir, '--no-subagents', '--max-turns', '1', '--output-format', 'json',
        '-p', safePrompt(buildConversationPrompt(fromISO, toISO, topicCount)),
      ], { timeoutMs: searchTimeoutMs, cwd: workDir, grokConfig, grokConfigPath });
      search = parseEnvelope(raw);
    } catch (e) {
      return { status: 'error', topics: [], reasons: [`search: ${e.message}`], ...errorTelemetry(e) };
    }

    if (!search.text.trim()) {
      return { status: 'error', topics: [], reasons: ['search: empty answer from the CLI'], ...searchTelemetry(search) };
    }

    const parsed = parseConversationReport(search.text);
    if (parsed.length === 0) {
      // Format not followed: keep the prose rather than return "nothing".
      // No second structuring call: it already cost a full collection once.
      return {
        status: 'error',
        topics: [],
        reasons: ['format not followed: no readable TOPIC block'],
        ...searchTelemetry(search),
        prose: search.text,
      };
    }

    // Ids are the ONLY checkable element of a block. An id outside the window
    // is dropped but the topic is kept: the debate can be real even if the
    // model mis-copied a reference.
    const topics = parsed.map((t, i) => {
      const kept = [];
      let rejected = 0;
      for (const id of t.postIds) {
        if (timestampPlausible(id, { fromMs, toMs })) kept.push(id);
        else rejected += 1;
      }
      if (rejected) reasons.push(`topic ${i + 1}: ${rejected} id(s) outside the window, dropped`);
      return {
        rank: i + 1,
        title: t.title || '',
        whatHappened: t.whatHappened || '',
        whyNow: t.whyNow || '',
        bullCase: t.bullCase || '',
        bearCase: t.bearCase || '',
        netuids: resolveConversationNetuids(t),
        postIds: kept,
        links: kept.map(id => `https://x.com/i/status/${id}`),
      };
    });

    reasons.push(`${topics.length} topic(s) read directly, no extra call`);
    // `rawText` is kept even on success: callers can check what the parser left
    // out without paying for the search again.
    return { status: 'ok', topics, reasons, ...searchTelemetry(search), rawText: search.text };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

function searchTelemetry(search) {
  const { text, ...telemetry } = search;
  return telemetry;
}
function errorTelemetry(error) {
  return {
    usage: error.usage || null,
    modelUsage: error.modelUsage || null,
    totalCostUsd: error.totalCostUsd ?? null,
    usageStatus: error.usageStatus || 'unknown',
    sessionId: error.sessionId || null,
    numTurns: error.numTurns ?? null,
  };
}

async function guardedCollection(options, collector, emptyKey, scope, collect) {
  const { fromISO, toISO = new Date().toISOString(), budgetDir, now } = options;
  if (!Number.isFinite(Date.parse(fromISO)) || !Number.isFinite(Date.parse(toISO))
      || Date.parse(fromISO) >= Date.parse(toISO)) {
    return { status: 'error', [emptyKey]: [], reasons: ['invalid time window'], ...usageTelemetry() };
  }
  const searchTimeoutMs = options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  if (!Number.isFinite(searchTimeoutMs) || searchTimeoutMs <= 0 || searchTimeoutMs > DEFAULT_SEARCH_TIMEOUT_MS) {
    return { status: 'error', [emptyKey]: [], reasons: ['Grok timeout out of range (1 to 600000 ms)'], ...usageTelemetry() };
  }
  const result = await withGrokBudget({ collector, scope, budgetDir, now,
    grokConfig: options.grokConfig, grokConfigPath: options.grokConfigPath }, async () => ({
    ...await collect({ ...options, toISO }), window: { fromISO, toISO },
  }));
  return { [emptyKey]: [], ...result };
}

async function fetchAccountsViaGrok(options = {}) {
  const availability = getGrokAvailability({ config: options.grokConfig, configPath: options.grokConfigPath });
  if (!availability.enabled) return disabledGrokResult(availability, { items: [] });
  const handles = options.handles;
  if (!Array.isArray(handles) || handles.length === 0
      || handles.some(handle => typeof handle !== 'string' || !/^@?[A-Za-z0-9_]{1,15}$/.test(handle))) {
    return { status: 'error', items: [], reasons: ['no account requested or invalid handle'], ...usageTelemetry() };
  }
  return guardedCollection({ ...options, handles: handles.map(h => h.replace(/^@/, '')) }, 'accounts', 'items', {
    handles: [...new Set(handles.map(h => h.replace(/^@/, '').toLowerCase()))].sort(),
  }, collectAccounts);
}

async function fetchConversationsViaGrok(options = {}) {
  const availability = getGrokAvailability({ config: options.grokConfig, configPath: options.grokConfigPath });
  if (!availability.enabled) return disabledGrokResult(availability, { topics: [] });
  const topicCount = options.topicCount ?? 3;
  if (!Number.isInteger(topicCount) || topicCount < 1 || topicCount > 3) {
    return { status: 'error', topics: [], reasons: ['topic count out of range (1 to 3)'], ...usageTelemetry() };
  }
  return guardedCollection({ ...options, topicCount }, 'conversations', 'topics', { topicCount }, collectConversations);
}

module.exports = {
  runGrok,
  parseEnvelope,
  errorTelemetry,
  SNOWFLAKE_EPOCH_MS,
  CHILD_ENV_ALLOWLIST,
  DEFAULT_SEARCH_TIMEOUT_MS,
  snowflakeDate,
  timestampPlausible,
  richestJsonObject,
  parseDelimitedReport,
  buildSearchPrompt,
  assertNoUrl,
  safePrompt,
  NO_FETCH_DIRECTIVE,
  fetchAccountsViaGrok,
  chunkHandles,
  aggregateTelemetry,
  DEFAULT_ACCOUNT_BATCH_SIZE,
  DEFAULT_ACCOUNT_CONCURRENCY,
  DEFAULT_ACCOUNTS_DEADLINE_MS,
  buildConversationPrompt,
  parseConversationReport,
  resolveConversationNetuids,
  fetchConversationsViaGrok,
};
