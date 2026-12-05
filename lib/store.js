'use strict';

/** Small file helpers shared by the command-line scripts. */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_CACHE_DIR = path.join(ROOT, '.cache');

/** tmp + rename in the SAME directory: a rename is only atomic within one filesystem. */
function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
}

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return fallback; }
}

function loadAccounts(file = path.join(ROOT, 'config', 'accounts.json')) {
  const value = readJson(file, null);
  const accounts = Array.isArray(value?.accounts) ? value.accounts : [];
  return accounts.filter(a => a && typeof a.handle === 'string' && /^@?[A-Za-z0-9_]{1,15}$/.test(a.handle))
    .map(a => ({ ...a, handle: a.handle.replace(/^@/, '') }));
}

/** Parse `--name=value` flags into a number, with a default. */
function numberFlag(args, name, fallback) {
  const arg = args.find(x => x.startsWith(`--${name}=`));
  const value = arg ? Number(arg.split('=')[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Persist a collection result.
 * ⚠ A FAILURE never overwrites the last good observation: it is written to a
 * separate `*_last_failure.json`. Collection runs once a day, so a failure
 * would otherwise replace yesterday's data with an empty page. A visibly aging
 * "last known state" is a better signal than nothing.
 */
function persistResult(res, { cacheDir = DEFAULT_CACHE_DIR, name, day }) {
  const payload = { savedAt: new Date().toISOString(), ...res };
  if (res.status === 'ok' || res.status === 'empty') {
    writeJsonAtomic(path.join(cacheDir, `${name}.json`), payload);
    writeJsonAtomic(path.join(cacheDir, name, `${day}.json`), payload);
  } else {
    writeJsonAtomic(path.join(cacheDir, `${name}_last_failure.json`), payload);
  }
  return payload;
}

module.exports = { ROOT, DEFAULT_CACHE_DIR, writeJsonAtomic, readJson, loadAccounts, numberFlag, persistResult };
