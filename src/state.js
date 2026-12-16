const fs = require('fs');
const path = require('path');

function loadState(statePath, log) {
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      return {
        activeServiceAlerts: parsed.activeServiceAlerts || {},
        activeBalanceAlerts: parsed.activeBalanceAlerts || {},
        budgetAlerts: parsed.budgetAlerts || {},
        lowQuotaWarnedAt: parsed.lowQuotaWarnedAt ?? null,
      };
    }
  } catch (err) {
    if (log) log('WARN', `Could not read state file (${err.message}); starting fresh.`);
  }
  return {
    activeServiceAlerts: {},
    activeBalanceAlerts: {},
    budgetAlerts: {},
    lowQuotaWarnedAt: null,
  };
}

function saveState(statePath, state, keepMonths = 3) {
  const months = Object.keys(state.budgetAlerts || {}).sort();
  while (months.length > keepMonths) {
    delete state.budgetAlerts[months.shift()];
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

module.exports = { loadState, saveState };
