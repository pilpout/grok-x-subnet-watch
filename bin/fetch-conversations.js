#!/usr/bin/env node
/**
 * What is X talking about right now regarding Bittensor / TAO / subnets,
 * with the strongest argument on each side of each debate.
 *
 * Open-perimeter DISCOVERY: neither exhaustive nor deterministic. The output
 * is a pointer to debates, not a source of facts; only post ids are checkable.
 *
 * Usage:
 *   node bin/fetch-conversations.js                 # last 24 h, 3 topics
 *   node bin/fetch-conversations.js --hours=48 --topics=2
 *   node bin/fetch-conversations.js --search-timeout-s=300 --json
 *
 * Output: .cache/conversations.json and .cache/conversations/<day>.json.
 * The raw prose is kept even on success, to debug the parser without paying
 * for the search again. Exit code 2 on failure (last good file kept).
 */
'use strict';

const path = require('node:path');
const { fetchConversationsViaGrok, DEFAULT_SEARCH_TIMEOUT_MS } = require('../lib/x_source_grok');
const { budgetDay } = require('../lib/grok_run_budget');
const { DEFAULT_CACHE_DIR, numberFlag, persistResult } = require('../lib/store');

async function main(args = process.argv.slice(2), { fetcher = fetchConversationsViaGrok, cacheDir = DEFAULT_CACHE_DIR, now = () => new Date(), log = console.log } = {}) {
  const hours = numberFlag(args, 'hours', 24);
  const topics = Math.min(3, Math.floor(numberFlag(args, 'topics', 3)));
  const searchTimeoutMs = Math.min(DEFAULT_SEARCH_TIMEOUT_MS, numberFlag(args, 'search-timeout-s', 300) * 1000);
  const asJson = args.includes('--json');

  const started = now();
  const toISO = started.toISOString();
  const fromISO = new Date(started.getTime() - hours * 3600 * 1000).toISOString();
  if (!asJson) log(`🔎 X conversations via Grok: ${hours} h, ${topics} topic(s)`);

  const res = await fetcher({ fromISO, toISO, topicCount: topics, searchTimeoutMs });
  if (res.status === 'disabled') {
    log(asJson ? JSON.stringify(res, null, 2) : `⏸ ${res.reasons[0]}`);
    return 0;
  }
  const { rawText, prose, ...rest } = res;
  const reasons = [...(res.reasons || [])];
  if (res.status === 'ok' && res.topics.length < topics) {
    reasons.push(`${res.topics.length} topic(s) read out of ${topics} requested: see \`prose\``);
  }
  const payload = persistResult({ ...rest, reasons, prose: prose || rawText || null }, {
    cacheDir, name: 'conversations', day: budgetDay(started),
  });

  if (asJson) {
    log(JSON.stringify(payload, null, 2));
  } else {
    log(`\n${res.status === 'ok' ? '✅' : '⚠️'} status: ${res.status}${res.collection?.reused ? ' (reused today\'s paid result)' : ''}`);
    for (const r of payload.reasons || []) log(`   · ${r}`);
    for (const t of res.topics || []) {
      log(`\n── ${t.rank}. ${t.title}${t.netuids.length ? `  [SN ${t.netuids.join(', ')}]` : ''}`);
      log(`   WHAT  ${t.whatHappened}`);
      log(`   WHY   ${t.whyNow}`);
      log(`   BULL  ${t.bullCase}`);
      log(`   BEAR  ${t.bearCase}`);
      log(`   POSTS ${t.links.length ? t.links.join(' ') : '—'}`);
    }
    log(res.status === 'ok'
      ? `\n💾 ${path.join(path.relative(process.cwd(), cacheDir), 'conversations.json')}`
      : '\n💾 nothing overwritten; last good collection kept');
  }
  return res.status === 'ok' ? 0 : 2;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(e => {
    console.error(`❌ ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
