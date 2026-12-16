#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { loadState, saveState } = require('./state');
const { dispatchNotification } = require('./notifiers');
const { runHealthChecks } = require('./health');
const { evaluateActualAlerts, formatCurrency } = require('./budget');

const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    configPath: path.join(ROOT_DIR, 'config.json'),
    dryRun: false,
    test: false,
    seed: false,
    budgetOnly: false,
    healthOnly: false,
    balancesOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) {
      opts.configPath = path.resolve(argv[++i]);
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--test' || a === '--test-sms') {
      opts.test = true;
    } else if (a === '--seed' || a === '--seed-budget') {
      opts.seed = true;
    } else if (a === '--budget-only') {
      opts.budgetOnly = true;
    } else if (a === '--health-only') {
      opts.healthOnly = true;
    } else if (a === '--balances-only') {
      opts.balancesOnly = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
actual-budget-alerts — Spending threshold, low-balance & health alerts for Actual Budget

Usage:
  node src/index.js [options]

Options:
  --config <path>   Path to config JSON file (default: ./config.json)
  --dry-run         Evaluate all checks and log alerts without sending or updating state
  --test            Send a test alert to the configured service/default notifier
  --seed            Mark already-crossed budget thresholds for this month without sending alerts
  --budget-only     Only evaluate budget category thresholds
  --balances-only   Only evaluate account balance thresholds
  --health-only     Only evaluate server/service/log health checks
  -h, --help        Show this help message
`);
}

function createLogger(logFilePath) {
  if (logFilePath) {
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  }
  return function log(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;
    console.log(line);
    if (logFilePath) {
      fs.appendFileSync(logFilePath, line + '\n', 'utf8');
    }
  };
}

function resolveChannelTargets(config, channelName) {
  const channels = config.notifiers || {};
  if (Array.isArray(channels)) return channels;
  if (channels[channelName]) return channels[channelName];
  if (channels.default) return channels.default;
  return [];
}

async function maybeWarnLowTextbeltQuota(lastQuota, isFreeKey, config, state, { dryRun, log }) {
  if (dryRun || isFreeKey || typeof lastQuota !== 'number') return;
  const warnAt = config.lowQuotaWarningThreshold ?? 10;
  if (lastQuota > warnAt) {
    state.lowQuotaWarnedAt = null;
    return;
  }
  if (state.lowQuotaWarnedAt === null || (lastQuota < state.lowQuotaWarnedAt && lastQuota <= 3)) {
    const msg = `Actual Budget Alert: Textbelt SMS credits low (${lastQuota} texts remaining).`;
    const targets = resolveChannelTargets(config, 'service');
    await dispatchNotification(targets, msg, { dryRun, log });
    state.lowQuotaWarnedAt = lastQuota;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireLock(lockPath, log, { maxWaitMs = 30_000, staleMs = 5 * 60 * 1000 } = {}) {
  const start = Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          log('WARN', `Removing stale alerts lockfile (${lockPath}).`);
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (_) {
        continue;
      }
      if (Date.now() - start >= maxWaitMs) {
        log('WARN', `Timed out waiting for alerts lockfile (${lockPath}); skipping overlapping run.`);
        return false;
      }
      await sleep(500);
    }
  }
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (_) {}
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(opts.configPath)) {
    throw new Error(`Missing config file: ${opts.configPath} (copy config.example.json to config.json)`);
  }

  const rawConfig = fs.readFileSync(opts.configPath, 'utf8').replace(/^\uFEFF/, '');
  const config = JSON.parse(rawConfig);
  const configDir = path.dirname(opts.configPath);
  const statePath = path.resolve(configDir, config.statePath || 'state.json');
  const lockPath = `${statePath}.lock`;
  const cacheDir = path.resolve(configDir, config.cacheDir || 'cache');
  const logFile = config.logFile ? path.resolve(configDir, config.logFile) : path.join(ROOT_DIR, 'logs', 'alerts.log');
  const log = createLogger(logFile);

  if (opts.test) {
    const targets = resolveChannelTargets(config, 'service');
    const msg = config.testMessage || 'Actual Budget Alert: Test notification. Alerts are configured.';
    await dispatchNotification(targets, msg, { dryRun: opts.dryRun, log });
    return;
  }

  const locked = await acquireLock(lockPath, log);
  if (!locked) return;

  try {
    const state = loadState(statePath, log);
    await runAlerts({ opts, config, state, statePath, cacheDir, log });
  } finally {
    releaseLock(lockPath);
  }
}

async function runAlerts({ opts, config, state, statePath, cacheDir, log }) {

  log('INFO', `Running Actual Budget alerts${opts.dryRun ? ' (DRY RUN)' : ''}${opts.seed ? ' (SEED MODE)' : ''}...`);

  let lastQuota = null;
  let isFreeKey = false;
  let actualServerDown = false;
  const nowMs = Date.now();

  // 1. Optional Health Checks
  const runHealth = !opts.budgetOnly && !opts.balancesOnly && config.healthChecks && config.healthChecks.enabled !== false;
  if (runHealth) {
    const cooldownHours = config.healthChecks.cooldownHours ?? 24;
    const cooldownMs = cooldownHours * 3600 * 1000;

    const currentIssues = await runHealthChecks(config.healthChecks);
    const currentKeys = new Set(currentIssues.map(i => i.key));

    if (
      currentKeys.has('svc:ActualBudgetServer') ||
      [...currentKeys].some(k => k.toLowerCase().includes('http:actual'))
    ) {
      actualServerDown = true;
    }

    for (const key of Object.keys(state.activeServiceAlerts)) {
      if (!currentKeys.has(key)) {
        log('INFO', `Recovered from previous alert: ${key}`);
        delete state.activeServiceAlerts[key];
      }
    }

    const issuesToNotify = currentIssues.filter(issue => {
      const lastSent = state.activeServiceAlerts[issue.key];
      return !lastSent || nowMs - lastSent >= cooldownMs;
    });

    if (currentIssues.length === 0) {
      log('INFO', 'All configured health checks passed.');
    } else {
      log('WARN', `Detected ${currentIssues.length} health issue(s): ${currentIssues.map(i => i.msg).join('; ')}`);
    }

    if (issuesToNotify.length > 0 && !opts.seed) {
      const prefix = config.healthChecks.messagePrefix || 'Actual Budget Alert:';
      const msg = `${prefix} ${issuesToNotify.map(i => i.msg).join('; ')}.`;
      const targets = resolveChannelTargets(config, 'service');
      const res = await dispatchNotification(targets, msg, { dryRun: opts.dryRun, log });
      if (typeof res.lastTextbeltQuota === 'number') lastQuota = res.lastTextbeltQuota;
      if (res.isFreeTextbeltKey) isFreeKey = true;

      if (res.anySent && !opts.dryRun) {
        for (const issue of issuesToNotify) {
          state.activeServiceAlerts[issue.key] = nowMs;
        }
      }
    }
  }

  // 2. Budget Threshold & Account Balance Alerts (single Actual API session)
  const includeBudget = !opts.healthOnly && !opts.balancesOnly;
  const includeBalances = !opts.healthOnly && !opts.budgetOnly;

  if (includeBudget || includeBalances) {
    if (actualServerDown) {
      log('WARN', 'Skipping Actual budget & balance checks because Actual Budget server appears down.');
    } else {
      const { budget, balances } = await evaluateActualAlerts(config, state, {
        cacheDir,
        log,
        includeBudget,
        includeBalances,
      });

      // 2A. Budget Thresholds
      if (budget.curYM) {
        if (!state.budgetAlerts[budget.curYM]) state.budgetAlerts[budget.curYM] = {};

        for (const s of budget.statuses) {
          log(
            'INFO',
            `[Budget ${budget.curYM}] ${s.name}: ${formatCurrency(s.spent, budget.currencyOpts)} / ${formatCurrency(s.budgeted, budget.currencyOpts)} (${s.displayPct}%) | prevTier=${s.prevThreshold}%${s.highestNew ? ` -> TRIGGER ${s.highestNew}%` : ''}`
          );
        }

        if (opts.seed) {
          for (const t of budget.triggered) {
            state.budgetAlerts[budget.curYM][t.catId] = t.threshold;
          }
          log('INFO', `Seeded ${budget.triggered.length} already-crossed threshold(s) for ${budget.curYM} without sending alerts.`);
        } else {
          const targets = resolveChannelTargets(config, 'budget');
          for (const t of budget.triggered) {
            const res = await dispatchNotification(targets, t.message, { dryRun: opts.dryRun, log });
            if (typeof res.lastTextbeltQuota === 'number') lastQuota = res.lastTextbeltQuota;
            if (res.isFreeTextbeltKey) isFreeKey = true;

            if (res.anySent && !opts.dryRun) {
              state.budgetAlerts[budget.curYM][t.catId] = t.threshold;
            }
          }
        }
      }

      // 2B. Account Balance Alerts
      if (balances.statuses.length > 0) {
        const balCooldownMs = (config.balanceAlerts?.cooldownHours ?? 24) * 3600 * 1000;
        const activeBalKeys = new Set(balances.activeBreaches.map(b => b.key));

        for (const s of balances.statuses) {
          const limits = [];
          if (s.minBalance !== null) limits.push(`min=${s.minBalance}`);
          if (s.maxBalance !== null) limits.push(`max=${s.maxBalance}`);
          log('INFO', `[Balance] ${s.name}: ${s.balanceStr} (${limits.join(', ')}) -> ${s.breached ? 'BREACH' : 'OK'}`);
        }

        for (const key of Object.keys(state.activeBalanceAlerts)) {
          if (!activeBalKeys.has(key)) {
            log('INFO', `Account balance recovered: ${key}`);
            delete state.activeBalanceAlerts[key];
          }
        }

        if (!opts.seed) {
          for (const breach of balances.activeBreaches) {
            const lastSent = state.activeBalanceAlerts[breach.key];
            if (lastSent && nowMs - lastSent < balCooldownMs) continue;

            const targets = resolveChannelTargets(config, breach.channel);
            const res = await dispatchNotification(targets, breach.message, { dryRun: opts.dryRun, log });
            if (typeof res.lastTextbeltQuota === 'number') lastQuota = res.lastTextbeltQuota;
            if (res.isFreeTextbeltKey) isFreeKey = true;

            if (res.anySent && !opts.dryRun) {
              state.activeBalanceAlerts[breach.key] = nowMs;
            }
          }
        }
      }
    }
  }

  await maybeWarnLowTextbeltQuota(lastQuota, isFreeKey, config, state, { dryRun: opts.dryRun, log });

  if (!opts.dryRun) {
    saveState(statePath, state);
  }
  log('INFO', 'Actual Budget alerts run finished.');
}

main().catch((err) => {
  console.error(`[${new Date().toISOString()}] [ERROR] ${err.stack || err.message || err}`);
  process.exit(1);
});
