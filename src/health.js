const fs = require('fs');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

function checkWindowsService(serviceName) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('sc.exe', ['query', serviceName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!/STATE\s*:\s*\d+\s+RUNNING/i.test(out)) {
      return { key: `svc:${serviceName}`, msg: `${serviceName} service is not running` };
    }
    return null;
  } catch (_) {
    return { key: `svc:${serviceName}`, msg: `${serviceName} service check failed` };
  }
}

function checkHttpEndpoint(check) {
  const name = check.name || check.url;
  const timeout = check.timeoutMs || 5000;
  const client = check.url.startsWith('https://') ? https : http;

  return new Promise((resolve) => {
    const req = client.get(check.url, { timeout }, (res) => {
      res.resume();
      if (res.statusCode >= 500) {
        resolve({ key: `http:${name}`, msg: `${name} returned HTTP ${res.statusCode}` });
      } else {
        resolve(null);
      }
    });
    req.on('error', () => {
      resolve({ key: `http:${name}`, msg: `${name} is unreachable` });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ key: `http:${name}`, msg: `${name} timed out` });
    });
  });
}

function parseIsoTimestamp(line) {
  const m = line.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/);
  return m ? Date.parse(m[1]) : null;
}

function getNestedValue(obj, dotPath) {
  return dotPath.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function checkBlockLog(check, nowMs) {
  const key = `log:${check.name}`;
  if (!fs.existsSync(check.path)) {
    return [{ key, msg: `${check.name} log missing` }];
  }
  const lines = fs.readFileSync(check.path, 'utf8').split(/\r?\n/).filter(Boolean);
  let startIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(check.startPattern)) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) {
    return [{ key, msg: `${check.name} has no recorded runs` }];
  }
  const block = lines.slice(startIdx);
  const startTs = parseIsoTimestamp(block[0]);
  const maxAgeMs = (check.maxAgeHours || 16) * 3600 * 1000;
  if (!startTs || nowMs - startTs > maxAgeMs) {
    const hrs = startTs ? Math.round((nowMs - startTs) / 3600000) : '?';
    return [{ key, msg: `${check.name} overdue (${hrs}h ago)` }];
  }

  for (const rule of check.failIfContains || []) {
    if (block.some(l => l.includes(rule.pattern))) {
      return [{ key, msg: rule.message || `${check.name} failed` }];
    }
  }

  if (check.successPattern && !block.some(l => l.includes(check.successPattern))) {
    return [{ key, msg: check.incompleteMessage || `${check.name} did not complete` }];
  }

  return [];
}

function checkJsonLastLog(check, nowMs) {
  const key = `log:${check.name}`;
  if (!fs.existsSync(check.path)) {
    return [{ key, msg: `${check.name} log missing` }];
  }
  const lines = fs.readFileSync(check.path, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    return [{ key, msg: `${check.name} log empty` }];
  }
  let entry;
  try {
    entry = JSON.parse(lines[lines.length - 1]);
  } catch (_) {
    return [{ key, msg: `${check.name} log unreadable` }];
  }

  const tsVal = getNestedValue(entry, check.timestampField || 'timestamp');
  const ts = tsVal ? Date.parse(tsVal) : null;
  const maxAgeMs = (check.maxAgeHours || 16) * 3600 * 1000;
  if (!ts || nowMs - ts > maxAgeMs) {
    const hrs = ts ? Math.round((nowMs - ts) / 3600000) : '?';
    return [{ key, msg: `${check.name} overdue (${hrs}h ago)` }];
  }

  if (check.successField !== undefined) {
    const actualVal = getNestedValue(entry, check.successField);
    if (actualVal !== check.successValue) {
      return [{ key, msg: check.failureMessage || `${check.name} failed` }];
    }
  }

  for (const field of check.mustBeZeroFields || []) {
    const val = getNestedValue(entry, field);
    const num = Array.isArray(val) ? val.length : Number(val || 0);
    if (num > 0) {
      return [{ key, msg: check.failureMessage || `${check.name} reported errors` }];
    }
  }

  return [];
}

function checkRollingPatternsLog(check, nowMs) {
  const baseKey = `log:${check.name}`;
  if (!fs.existsSync(check.path)) {
    return [{ key: baseKey, msg: `${check.name} log missing` }];
  }
  const lines = fs.readFileSync(check.path, 'utf8').split(/\r?\n/).filter(Boolean);
  const maxAgeMs = (check.maxAgeHours || 28) * 3600 * 1000;
  const recentLines = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const ts = parseIsoTimestamp(lines[i]);
    if (ts && nowMs - ts > maxAgeMs) break;
    recentLines.push(lines[i]);
  }

  const issues = [];
  for (const req of check.requiredPatterns || []) {
    const patterns = Array.isArray(req.allOf) ? req.allOf : [req.pattern];
    const found = recentLines.some(l => patterns.every(p => l.includes(p)));
    if (!found) {
      issues.push({
        key: `${baseKey}:${req.key || req.pattern}`,
        msg: req.missingMessage || `${check.name} missing expected entry`,
      });
    }
  }
  return issues;
}

async function runHealthChecks(healthCfg) {
  if (!healthCfg || healthCfg.enabled === false) {
    return [];
  }

  const nowMs = Date.now();
  const issues = [];

  for (const svc of healthCfg.windowsServices || []) {
    const res = checkWindowsService(svc);
    if (res) issues.push(res);
  }

  for (const httpCheck of healthCfg.httpChecks || []) {
    const res = await checkHttpEndpoint(httpCheck);
    if (res) issues.push(res);
  }

  for (const logCheck of healthCfg.logChecks || []) {
    if (logCheck.enabled === false) continue;
    if (logCheck.type === 'block') {
      issues.push(...checkBlockLog(logCheck, nowMs));
    } else if (logCheck.type === 'json-last') {
      issues.push(...checkJsonLastLog(logCheck, nowMs));
    } else if (logCheck.type === 'rolling-patterns') {
      issues.push(...checkRollingPatternsLog(logCheck, nowMs));
    }
  }

  return issues;
}

module.exports = { runHealthChecks };
