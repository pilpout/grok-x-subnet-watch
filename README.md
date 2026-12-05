# grok-x-subnet-watch

Use the **Grok Build CLI, headless, as an X (Twitter) data source** for the
Bittensor subnet ecosystem. It runs on a subscription login (no per-token API
key) and has zero npm dependencies.

It answers three different questions:

| Script | Question | Guarantee |
|---|---|---|
| `bin/fetch-accounts.js` | What did the accounts I follow publish? | Closed perimeter, checkable post by post |
| `bin/fetch-conversations.js` | What is X debating about TAO and subnets right now, with both sides? | Open perimeter: discovery, neither exhaustive nor deterministic |
| `bin/resolve-video-mirrors.js` | Where was this native X video republished on YouTube? | Verified by duration and channel, never taken on trust |

This is extracted from a personal Bittensor analysis dashboard, where the
collectors have run every morning on a small ARM VM since August 2026.
Example run (Grok CLI 1.0.104): one account over 48 h returned 6 posts in 57 s
for ~70k tokens.

## Why it exists

Free Nitter mirrors died in August 2026 (whitelisted or 403), and the official
X API is paid. Grok Build has native X search and a headless mode (`grok -p`),
so one Grok subscription can cover both the LLM and the X collection.

Running it unattended for months taught a few lessons that are now encoded,
and tested, in this repo.

## What we learned running Grok headless

1. **`--json-schema` breaks when the X search tool is used.** The model emits
   an empty object, searches, then emits the real answer, concatenated:
   `{ "posts": [] }{"posts":[...]}`. `JSON.parse` fails, and a tolerant parser
   that keeps the first object reads "no posts". So the prompts ask for a
   **delimited line format** (`HANDLE | ID | DATE_ISO | TEXT`), parsed locally.
   A broken format never triggers a second paid call.
2. **Never put a URL in a prompt.** Any URL (even a bare `domain.tld/path`)
   makes the model call `web_fetch`, whose allowlist does not include x.com.
   Headless, nobody grants the permission and the session is cancelled with no
   readable error: you just get an answer cut mid-sentence. `safePrompt()`
   rejects URLs and adds a "do not open any page" directive to every prompt.
3. **Some X tools can be disabled on your plan.** The CLI's debug log showed
   `x_user_search` and `x_thread_fetch` disabled on the tested tier, which
   explains imperfect per-account recall. Keyword and semantic search remain.
4. **Recall is real but partial.** Against a Nitter snapshot of 3 accounts
   over 7 days: Grok found 89 posts, Nitter 15, overlap 9 (recall 60% on the
   Nitter set, ~6× more posts overall). Hence `status: "empty"` is not `"ok"`
   with zero posts: an empty answer proves nothing.
5. **A snowflake check is not authenticity.** X ids encode their timestamp,
   so ids are checked against the requested window (`timestampPlausible`), but
   a forged id passes that check by construction. It catches crude invention,
   nothing more, and the field name says so.
6. **Keep the CLI updated.** The server rejects old CLI versions with HTTP 426,
   and the CLI then exits with a bare code 1. This is reported as
   `GROK_CLI_OUTDATED` so the fix (`grok update`) is obvious.
7. **Cost is the real limit.** The X search tool returns ~10 posts per call, so
   Grok paginates: ~260k tokens for 3 accounts over 1 day, ~870k over 7 days.
   One big call for 7 accounts went past 600 s; batches of 2 accounts, 2 at a
   time, bound the wall-clock time and isolate a failing batch.

## Safety and cost guards

- **Daily budget** (`lib/grok_run_budget.js`): a reservation is written with an
  exclusive create *before* any Grok process starts. Retries, restarts and
  `--force` reuse the stored result instead of paying again. Failures consume
  their reservation and keep their measured usage. Stored results are
  integrity-checked (sha256), and prompt- or secret-looking keys are stripped.
- **Explicit opt-in** (`config/grok_availability.json`): Grok runs only when
  `enabled` is `true`. No flag or environment variable can override it, so
  pausing all Grok usage is a one-line, reviewable change.
- **Subscription only**: the child process gets an environment allowlist.
  `XAI_API_KEY` is never forwarded, so the CLI cannot silently switch to
  pay-per-token billing. An expired login is reported as `GROK_AUTH_REQUIRED`
  without leaking stderr.
- **Isolation**: every call runs in an empty temporary directory, with
  `--no-subagents --max-turns 1`, and the whole process group is killed on
  timeout.
- **A failure never overwrites the last good data**: it goes to
  `.cache/<name>_last_failure.json` and the script exits with code 2.
- **Video mirrors are verified**: a YouTube id proposed by Grok is accepted only
  if its duration matches the X video (relative tolerance) **and** the channel
  matches (canonical `youtubeChannelId` when configured, else whole-word name
  match). An unverified mirror is never stored as a mirror.
- **Netuids are resolved by code, not by the model**: explicit `SN71` /
  `subnet 71` forms, plus an alias map where ordinary words (`liquidity`,
  `score`…) are flagged ambiguous and ignored on their own.

## Requirements

- Node.js 20 or later.
- The Grok Build CLI, signed in with your subscription. See the official xAI
  documentation for installation. On a server, sign in with
  `grok login --device-code`. Do not set `XAI_API_KEY` unless you want
  pay-per-token billing (this tool never forwards it anyway).
- `yt-dlp`, only for `bin/resolve-video-mirrors.js`.

## Usage

```bash
npm test                                   # 49 offline tests, no Grok call

node bin/fetch-accounts.js                 # accounts in config/accounts.json, last 24 h
node bin/fetch-accounts.js --handles=opentensor --hours=48

node bin/fetch-conversations.js            # 3 topics, last 24 h
node bin/fetch-conversations.js --topics=2 --json

node bin/resolve-video-mirrors.js          # dry run on video posts from the accounts file
node bin/resolve-video-mirrors.js --apply --max=1
```

Results go to `.cache/` (git-ignored). Run each collector at most once a day,
for example from a systemd timer or cron. Never call them from an HTTP route
or a dashboard refresh.

### Configuration

- `config/accounts.json`: the public X accounts to monitor, with an optional
  `youtubeChannelId` per account.
- `config/grok_availability.json`: the opt-in switch.
- `GROK_BUDGET_DIR`: where budget reservations live (default `.cache/grok_budget`).
- `GROK_BUDGET_TZ`: IANA time zone of the budget day (default `UTC`).

### Output shape (conversations)

```json
{
  "status": "ok",
  "topics": [{
    "rank": 1,
    "title": "…",
    "whatHappened": "…", "whyNow": "…", "bullCase": "…", "bearCase": "…",
    "netuids": [64],
    "postIds": ["2091288007831863773"],
    "links": ["https://x.com/i/status/2091288007831863773"]
  }],
  "usage": { "total_tokens": 350742 },
  "usageStatus": "reported",
  "collection": { "day": "2026-08-23", "reused": false },
  "prose": "raw model answer, kept to debug the parser"
}
```

## Limits

- **Not a source of facts.** Conversation "arguments" are reported by a model
  and may be rephrased, misattributed or invented. Only post ids are checkable,
  and only weakly. Treat the output as pointers to read, not as data to trade on.
- **Not exhaustive and not deterministic.** Two runs can return different
  topics and posts. If you need completeness on a set of accounts, combine
  sources and count coverage per source.
- **The subnet alias map is a dated snapshot.** Netuids are recycled when a
  subnet is deregistered; check on-chain identity before trusting a label.
- Tool availability, limits and CLI flags depend on your Grok plan and CLI
  version and may change.
- Nothing here is financial advice.

## License

MIT
