#!/usr/bin/env node
/**
 * Collect the recent posts of the accounts listed in config/accounts.json.
 *
 * Usage:
 *   node bin/fetch-accounts.js                  # last 24 h, all configured accounts
 *   node bin/fetch-accounts.js --hours=48
 *   node bin/fetch-accounts.js --handles=opentensor,const_reborn
 *   node bin/fetch-accounts.js --json
 *
 * Output: .cache/accounts.json and .cache/accounts/<day>.json.
 * Exit code 2 when the collection failed (the last good file is kept).
 */
'use strict';

const path = require('node:path');
const { fetchAccountsViaGrok } = require('../lib/x_source_grok');
const { budgetDay } = require('../lib/grok_run_budget');
const { DEFAULT_CACHE_DIR, loadAccounts, numberFlag, persistResult } = require('../lib/store');

async function main(args = process.argv.slice(2), { fetcher = fetchAccountsViaGrok, cacheDir = DEFAULT_CACHE_DIR, now = () => new Date(), log = console.log } = {}) {
  const hours = numberFlag(args, 'hours', 24);
  const asJson = args.includes('--json');
  const handlesArg = args.find(a => a.startsWith('--handles='));
  const handles = handlesArg
    ? handlesArg.split('=')[1].split(',').map(h => h.trim().replace(/^@/, '')).filter(Boolean)
    : loadAccounts().map(a => a.handle);

  const started = now();
  const toISO = started.toISOString();
  const fromISO = new Date(started.getTime() - hours * 3600 * 1000).toISOString();
  if (!asJson) log(`🔎 X accounts via Grok: ${handles.map(h => '@' + h).join(', ')} (${hours} h)`);

  const res = await fetcher({ handles, fromISO, toISO });
  if (res.status === 'disabled') {
    log(asJson ? JSON.stringify(res, null, 2) : `⏸ ${res.reasons[0]}`);
    return 0;
  }
  const payload = persistResult(res, { cacheDir, name: 'accounts', day: budgetDay(started) });

  if (asJson) {
    log(JSON.stringify(payload, null, 2));
  } else {
    log(`\n${res.status === 'error' ? '⚠️' : '✅'} status: ${res.status}${res.collection?.reused ? ' (reused today\'s paid result)' : ''}`);
    for (const r of res.reasons || []) log(`   · ${r}`);
    for (const item of res.items || []) log(`   @${item.account} ${item.dateStr} ${item.link}\n      ${item.text.slice(0, 160)}`);
    if (res.failedHandles?.length) log(`   not observed (error): ${res.failedHandles.map(h => '@' + h).join(', ')}`);
    if (res.usage?.total_tokens) log(`   tokens reported by the CLI: ${res.usage.total_tokens}`);
    log(res.status === 'error'
      ? `\n💾 nothing overwritten; failure written to ${path.join(path.relative(process.cwd(), cacheDir), 'accounts_last_failure.json')}`
      : `\n💾 ${path.join(path.relative(process.cwd(), cacheDir), 'accounts.json')}`);
  }
  return res.status === 'error' ? 2 : 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(e => {
    console.error(`❌ ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
