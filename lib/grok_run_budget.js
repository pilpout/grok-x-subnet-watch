'use strict';

/**
 * Daily, crash-safe budget for paid Grok searches.
 *
 * A reservation is written (exclusive create, fsync) BEFORE any model process
 * starts. It is never reset by a retry, a failed pipeline step, a restart or a
 * `--force` flag. A second call on the same day and scope returns the stored
 * result (`collection.reused: true`) instead of paying again.
 *
 * Why: an X search paginates (~10 posts per tool call) and one run can cost
 * hundreds of thousands of tokens from a shared subscription quota. A retry
 * loop around a flaky downstream step must never multiply that cost.
 *
 * - `accounts` and `conversations`: one attempt per scope and budget day.
 * - `video_mirrors`: at most three immutable per-post slots per budget day.
 * - A failed attempt still consumes its reservation; measured partial usage is
 *   kept, never replaced by an invented zero.
 * - Results are integrity-checked (sha256 of reservation and result) on reuse.
 * - Private-looking keys (prompts, headers, tokens, stderr...) are stripped
 *   before anything is persisted.
 *
 * The budget day uses the IANA time zone in GROK_BUDGET_TZ (default UTC).
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { getGrokAvailability, disabledGrokResult } = require('./grok_availability');

const COLLECTORS = new Set(['accounts', 'conversations', 'video_mirrors']);
const DEFAULT_BUDGET_DIR = path.join(__dirname, '..', '.cache', 'grok_budget');
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_VIDEO_SLOTS = 3;
// A sliding requested window is not a new scope: the cached result keeps its
// original, actual window.
const ROLLING_SCOPE_KEYS = new Set([
  'from', 'to', 'fromISO', 'toISO', 'fromMs', 'toMs',
  'windowStart', 'windowEnd', 'window_start', 'window_end', 'force',
  'max', 'maxLookups', 'retryFailed', 'retry_failed',
]);
const PRIVATE_RESULT_KEY = /^(?:prompt|prompts|(?:system|raw|user)[_-]?prompt|prompt[_-]?text|.*secret.*|.*password.*|.*api_?key.*|authorization|cookie|headers|env|stderr|stdout|access_?token|refresh_?token|private_?key)$/i;

function budgetDay(value = new Date(), timeZone = process.env.GROK_BUDGET_TZ || 'UTC') {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid budget date');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  throw new TypeError('Only finite JSON values are supported');
}

function serialized(value) { return JSON.stringify(canonical(value)); }
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function scopeHash(scope) {
  if (!scope || Array.isArray(scope) || Object.getPrototypeOf(scope) !== Object.prototype) {
    throw new TypeError('An explicit scope object is required');
  }
  const stable = Object.fromEntries(
    Object.entries(scope).filter(([key]) => !ROLLING_SCOPE_KEYS.has(key)),
  );
  if (Array.isArray(stable.handles)) {
    if (!stable.handles.every(handle => typeof handle === 'string')) {
      throw new TypeError('Scope handles must be strings');
    }
    stable.handles = [...new Set(stable.handles.map(
      handle => handle.trim().replace(/^@/, '').toLowerCase(),
    ))].sort();
  }
  return hash(serialized(stable));
}

function publicResult(value) {
  if (Array.isArray(value)) return value.map(publicResult);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => !PRIVATE_RESULT_KEY.test(key) && key !== 'collection' && item !== undefined)
      .map(([key, item]) => [key, publicResult(item)]));
  }
  return value;
}

function refused(code, collection) {
  return {
    status: 'error',
    reasons: [`${code}: Grok collection not restarted; check today's budget directory.`],
    usage: null,
    usageStatus: 'unknown',
    collection: { ...collection, blocked: true },
  };
}

async function immutableWrite(file, bytes) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readArtifact(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) throw new Error('Invalid artifact');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function reserveVideoSlot(reservationFile, reservation) {
  // The immutable per-post reservation already exists here, so two callers
  // resolving the same post can never allocate two different slots.
  const directory = path.dirname(reservationFile);
  for (let slot = 1; slot <= MAX_VIDEO_SLOTS; slot += 1) {
    try {
      await immutableWrite(path.join(directory, `video_mirrors.slot-${slot}.json`), serialized({
        schemaVersion: 1, ...reservation, slot, reservationHash: hash(serialized(reservation)),
      }));
      return slot;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // An unreadable or unfinished slot stays consumed; never reclaim it.
    }
  }
  return null;
}

async function reuseResult(reservationFile, finalFile, collection) {
  try {
    const reservation = await readArtifact(reservationFile);
    if (reservation.schemaVersion !== 1 || reservation.day !== collection.day
        || reservation.collector !== collection.collector
        || typeof reservation.startedAt !== 'string'
        || !Number.isFinite(Date.parse(reservation.startedAt))) {
      return refused('budget_reservation_invalid', collection);
    }
    const known = { ...collection, startedAt: reservation.startedAt };
    if (reservation.scopeHash !== collection.scopeHash) return refused('budget_scope_changed', known);
    let final;
    try { final = await readArtifact(finalFile); }
    catch { return refused('budget_final_missing_or_invalid', known); }
    if (final.schemaVersion !== 1 || final.reservationHash !== hash(serialized(reservation))
        || final.resultHash !== hash(serialized(final.result))) {
      return refused('budget_integrity_error', known);
    }
    const result = final.result;
    if (result.collection?.day !== collection.day
        || result.collection?.collector !== collection.collector
        || result.collection?.scopeHash !== collection.scopeHash
        || result.collection?.startedAt !== reservation.startedAt
        || !Number.isFinite(Date.parse(result.collection?.finishedAt))) {
      return refused('budget_integrity_error', known);
    }
    if (collection.collector === 'video_mirrors' && ['ok', 'empty'].includes(result.status)) {
      const slot = result.collection.slot;
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_VIDEO_SLOTS) return refused('budget_integrity_error', known);
      const assigned = await readArtifact(path.join(
        path.dirname(reservationFile), `video_mirrors.slot-${slot}.json`,
      ));
      if (assigned.schemaVersion !== 1 || assigned.slot !== slot
          || assigned.day !== collection.day || assigned.collector !== collection.collector
          || assigned.scopeHash !== collection.scopeHash
          || assigned.reservationHash !== hash(serialized(reservation))) {
        return refused('budget_integrity_error', known);
      }
    }
    if (!['ok', 'empty'].includes(result.status)) {
      // Preserve measured partial usage from the failed call. Never invent zero.
      return {
        ...result, status: 'error',
        reasons: [...(Array.isArray(result.reasons) ? result.reasons : []),
          'budget_consumed: failure already recorded; no new call today.'],
        usage: result.usage ?? null,
        collection: { ...result.collection, reused: false, blocked: true },
      };
    }
    return { ...result, usage: result.usage ?? null, collection: { ...result.collection, reused: true } };
  } catch {
    return refused('budget_reservation_invalid', collection);
  }
}

/**
 * Runs `run()` at most once per collector, scope and budget day.
 * The callback must return public collection data, never credentials or
 * prompts. Exception text is never persisted. Tests may inject `now` (Date,
 * ISO string or clock function) and a temporary `budgetDir`.
 */
async function withGrokBudget(options, run) {
  const availability = getGrokAvailability({ config: options?.grokConfig, configPath: options?.grokConfigPath });
  if (!availability.enabled) return disabledGrokResult(availability);
  let collection;
  let reservationFile;
  let finalFile;
  let clock;
  try {
    const { collector, scope, budgetDir, now } = options || {};
    if (!COLLECTORS.has(collector) || typeof run !== 'function') throw new TypeError('Invalid collector');
    clock = () => {
      const value = typeof now === 'function' ? now() : now ?? new Date();
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid clock');
      return date;
    };
    const started = clock();
    collection = {
      day: budgetDay(started), startedAt: started.toISOString(), finishedAt: null,
      reused: false, collector, scopeHash: scopeHash(scope),
    };
    const root = budgetDir ?? process.env.GROK_BUDGET_DIR ?? DEFAULT_BUDGET_DIR;
    if (typeof root !== 'string' || !root.trim()) throw new TypeError('Invalid budget directory');
    const directory = path.join(path.resolve(root), collection.day);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const fileKey = collector === 'video_mirrors' ? `${collector}.${collection.scopeHash}` : collector;
    reservationFile = path.join(directory, `${fileKey}.reservation.json`);
    finalFile = path.join(directory, `${fileKey}.result.json`);
  } catch {
    return refused('budget_configuration_error', collection || { reused: false });
  }
  const reservation = {
    schemaVersion: 1, day: collection.day, collector: collection.collector,
    scopeHash: collection.scopeHash, startedAt: collection.startedAt,
  };
  try {
    // An orphan final file is evidence of an earlier attempt, not free quota.
    try {
      await fs.lstat(finalFile);
      return await reuseResult(reservationFile, finalFile, collection);
    } catch (error) {
      if (error.code !== 'ENOENT') return refused('budget_storage_error', collection);
    }
    await immutableWrite(reservationFile, serialized(reservation));
  } catch (error) {
    if (error.code === 'EEXIST') return reuseResult(reservationFile, finalFile, collection);
    return refused('budget_storage_error', collection);
  }

  let result;
  if (collection.collector === 'video_mirrors') {
    try {
      collection.slot = await reserveVideoSlot(reservationFile, reservation);
      if (collection.slot === null) {
        result = refused('budget_daily_limit_reached', collection);
        result.reasons = [`budget_daily_limit_reached: local limit of ${MAX_VIDEO_SLOTS} video resolutions for this budget day.`];
        collection.blocked = true;
      }
    } catch {
      result = refused('budget_storage_error', collection);
      collection.blocked = true;
    }
  }
  try {
    if (!result) {
      const returned = await run();
      if (!returned || !['ok', 'empty', 'error'].includes(returned.status)) {
        throw new TypeError('Invalid collection result');
      }
      result = publicResult(returned);
    }
    result.usage = result.usage ?? null;
    result.usageStatus = result.usageStatus ?? (result.usage === null ? 'unknown' : 'reported');
    // Check JSON before constructing the final artifact; cyclic or non-finite
    // public data must fail closed while retaining the consumed reservation.
    serialized(result);
  } catch {
    result = {
      status: 'error', reasons: ['collection_failed: call failed or public result invalid.'],
      usage: null, usageStatus: 'unknown',
    };
  }
  let finishedAt;
  try { finishedAt = clock().toISOString(); }
  catch { finishedAt = new Date().toISOString(); }
  result.collection = { ...collection, finishedAt };
  const final = {
    schemaVersion: 1, reservationHash: hash(serialized(reservation)),
    resultHash: hash(serialized(result)), result,
  };
  try {
    const bytes = serialized(final);
    if (Buffer.byteLength(bytes, 'utf8') > MAX_ARTIFACT_BYTES) throw new Error('Artifact too large');
    await immutableWrite(finalFile, bytes);
    return result;
  } catch {
    const measured = Object.fromEntries([
      'usage', 'usageStatus', 'modelUsage', 'totalCostUsd', 'sessionId', 'numTurns',
    ].filter(key => result[key] !== undefined).map(key => [key, result[key]]));
    return {
      ...refused('budget_final_write_failed', result.collection),
      ...measured,
    };
  }
}

module.exports = { withGrokBudget, budgetDay, scopeHash, MAX_VIDEO_SLOTS };
