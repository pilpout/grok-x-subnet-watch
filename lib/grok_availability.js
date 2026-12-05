'use strict';

/**
 * Explicit, versioned opt-in switch for every Grok call.
 *
 * Neither a `--force` flag nor an environment variable can enable Grok: the
 * only way is `config/grok_availability.json`. This makes "pause all Grok
 * usage" (subscription cancelled, quota exhausted) a one-line, reviewable change.
 * A missing or malformed file fails closed.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function getGrokAvailability({ root = ROOT, configPath, config } = {}) {
  const file = configPath || path.join(root, 'config', 'grok_availability.json');
  let value = config;
  try {
    if (value === undefined) value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || value.schemaVersion !== 1 || typeof value.enabled !== 'boolean') {
      throw new Error('Invalid availability configuration');
    }
  } catch (_) {
    return { enabled: false, status: 'disabled', reason: 'availability_config_invalid', changedAt: null, configPath: file };
  }
  return {
    enabled: value.enabled,
    status: value.enabled ? 'enabled' : 'disabled',
    reason: typeof value.reason === 'string' ? value.reason : (value.enabled ? null : 'manually_disabled'),
    changedAt: typeof value.changedAt === 'string' ? value.changedAt : null,
    configPath: file,
  };
}

function disabledGrokResult(availability, extra = {}) {
  return {
    ...extra,
    status: 'disabled', reason: availability.reason,
    reasons: [`Grok paused (${availability.reason}); no call made.`],
    availability, invocations: 0, usage: null, usageStatus: 'not_run', collection: null,
  };
}

module.exports = { getGrokAvailability, disabledGrokResult };
