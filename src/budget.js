const fs = require('fs');
const api = require('@actual-app/api');

function formatCurrency(amount, { currencySymbol = '$', decimals = 0 } = {}) {
  const factor = Math.pow(10, decimals);
  const rounded = (Math.round(amount * factor) / factor) || 0;
  const abs = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${rounded < 0 ? '-' : ''}${currencySymbol}${abs}`;
}

function formatSmartThreshold(amount, currencySymbol = '$') {
  const isWhole = Math.abs(amount - Math.round(amount)) < 0.005;
  return formatCurrency(amount, { currencySymbol, decimals: isWhole ? 0 : 2 });
}

function renderTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, key) => (vars[key] !== undefined ? String(vars[key]) : `{${key}}`));
}

async function evaluateActualAlerts(config, state, { cacheDir, log, includeBudget = true, includeBalances = true }) {
  const budgetCfg = config.budgetAlerts || {};
  const balanceCfg = config.balanceAlerts || {};
  const runBudget = includeBudget && budgetCfg.enabled !== false;
  const runBalances = includeBalances && balanceCfg.enabled !== false && (balanceCfg.accounts || []).length > 0;

  if (!runBudget && !runBalances) {
    return {
      budget: { curYM: null, statuses: [], triggered: [], currencyOpts: { currencySymbol: '$', decimals: 0 } },
      balances: { statuses: [], activeBreaches: [] },
    };
  }

  const actualCfg = config.actual || {};
  if (!actualCfg.serverURL || !actualCfg.password || !actualCfg.syncId) {
    throw new Error('Missing actual.serverURL, actual.password, or actual.syncId in config.json');
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  await api.init({
    dataDir: cacheDir,
    serverURL: actualCfg.serverURL,
    password: actualCfg.password,
  });

  try {
    const downloadOpts = actualCfg.e2ePassword ? { password: actualCfg.e2ePassword } : undefined;
    await api.downloadBudget(actualCfg.syncId, downloadOpts);

    // --- Part A: Budget Thresholds ---
    const budgetResult = {
      curYM: null,
      statuses: [],
      triggered: [],
      currencyOpts: {
        currencySymbol: budgetCfg.currencySymbol ?? '$',
        decimals: budgetCfg.decimals ?? 0,
      },
    };

    if (runBudget) {
      const thresholds = (budgetCfg.thresholds || [50, 75, 95, 100]).slice().sort((a, b) => a - b);
      const groupSet = new Set((budgetCfg.categoryGroups || []).map(s => s.toLowerCase()));
      const includeCatSet = new Set((budgetCfg.categories || []).map(s => s.toLowerCase()));
      const excludeCatSet = new Set((budgetCfg.excludeCategories || []).map(s => s.toLowerCase()));
      const messageTemplate =
        budgetCfg.messageTemplate || 'Actual Budget Alert: {category} {budgeted} : {spent} - {percent}%';

      const now = new Date();
      const curYM = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      budgetResult.curYM = curYM;

      const budgetMonth = await api.getBudgetMonth(curYM);
      const monthState = state.budgetAlerts[curYM] || {};

      for (const group of budgetMonth?.categoryGroups || []) {
        if (group.is_income) continue;
        const groupMatches = groupSet.size > 0 && groupSet.has(group.name.toLowerCase());

        for (const cat of group.categories || []) {
          const lowerName = cat.name.toLowerCase();
          if (excludeCatSet.has(lowerName)) continue;

          const catMatches =
            (groupSet.size === 0 && includeCatSet.size === 0) ||
            groupMatches ||
            includeCatSet.has(lowerName);
          if (!catMatches) continue;

          const budgeted = (cat.budgeted || 0) / 100;
          const spent = -(cat.spent || 0) / 100; // Actual stores expense spending as negative cents
          const remaining = budgeted - spent;
          const rawPct = budgeted > 0 ? (spent / budgeted) * 100 : 0;
          const displayPct = Math.round(rawPct);
          const prevThreshold = monthState[cat.id] || 0;

          const crossed = thresholds.filter(t => rawPct >= t && t > prevThreshold);
          const highestNew = crossed.length > 0 ? crossed[crossed.length - 1] : null;

          budgetResult.statuses.push({
            id: cat.id,
            group: group.name,
            name: cat.name,
            budgeted,
            spent,
            remaining,
            rawPct,
            displayPct,
            prevThreshold,
            highestNew,
          });

          if (highestNew !== null && budgeted > 0) {
            const message = renderTemplate(messageTemplate, {
              category: cat.name,
              group: group.name,
              budgeted: formatCurrency(budgeted, budgetResult.currencyOpts),
              spent: formatCurrency(spent, budgetResult.currencyOpts),
              remaining: formatCurrency(remaining, budgetResult.currencyOpts),
              percent: displayPct,
              threshold: highestNew,
              month: curYM,
            });
            budgetResult.triggered.push({
              catId: cat.id,
              catName: cat.name,
              threshold: highestNew,
              message,
            });
          }
        }
      }
    }

    // --- Part B: Account Balance Alerts ---
    const balancesResult = { statuses: [], activeBreaches: [] };

    if (runBalances) {
      const currencySymbol = balanceCfg.currencySymbol ?? budgetCfg.currencySymbol ?? '$';
      const accounts = await api.getAccounts();
      const byId = new Map(accounts.map(a => [a.id, a]));
      const byLowerName = new Map(accounts.map(a => [a.name.toLowerCase(), a]));

      for (const rule of balanceCfg.accounts || []) {
        if (rule.enabled === false) continue;
        const acct = (rule.accountId && byId.get(rule.accountId)) || (rule.name && byLowerName.get(rule.name.toLowerCase()));
        if (!acct) {
          if (log) log('WARN', `[Balance] Account not found: "${rule.name || rule.accountId}"`);
          continue;
        }
        const balance = (await api.getAccountBalance(acct.id)) / 100;
        const channel = rule.channel || balanceCfg.channel || 'service';
        const balanceStr = formatCurrency(balance, { currencySymbol, decimals: 2 });

        const statusEntry = {
          id: acct.id,
          name: acct.name,
          balance,
          balanceStr,
          minBalance: rule.minBalance ?? null,
          maxBalance: rule.maxBalance ?? null,
          breached: false,
        };

        if (typeof rule.minBalance === 'number' && balance < rule.minBalance) {
          statusEntry.breached = true;
          const thresholdStr = formatSmartThreshold(rule.minBalance, currencySymbol);
          const tpl = rule.messageTemplate || balanceCfg.minMessageTemplate || 'Actual Budget Alert: {account} balance is {balance} (below {threshold}).';
          balancesResult.activeBreaches.push({
            key: `bal:min:${acct.id}`,
            accountId: acct.id,
            accountName: acct.name,
            channel,
            message: renderTemplate(tpl, {
              account: acct.name,
              balance: balanceStr,
              threshold: thresholdStr,
            }),
          });
        }

        if (typeof rule.maxBalance === 'number' && balance > rule.maxBalance) {
          statusEntry.breached = true;
          const thresholdStr = formatSmartThreshold(rule.maxBalance, currencySymbol);
          const tpl = rule.messageTemplate || balanceCfg.maxMessageTemplate || 'Actual Budget Alert: {account} balance is {balance} (above {threshold}).';
          balancesResult.activeBreaches.push({
            key: `bal:max:${acct.id}`,
            accountId: acct.id,
            accountName: acct.name,
            channel,
            message: renderTemplate(tpl, {
              account: acct.name,
              balance: balanceStr,
              threshold: thresholdStr,
            }),
          });
        }

        balancesResult.statuses.push(statusEntry);
      }
    }

    return { budget: budgetResult, balances: balancesResult };
  } finally {
    try {
      await api.shutdown();
    } catch (_) {
      // Ignore harmless idle keepalive socket close on shutdown
    }
  }
}

module.exports = { evaluateActualAlerts, formatCurrency };
