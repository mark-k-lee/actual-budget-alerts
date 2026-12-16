function normalizePhone(phone) {
  return String(phone).replace(/\D/g, '');
}

async function sendTextbelt(target, message, { dryRun, log }) {
  const apiKey = (target.apiKey || process.env.TEXTBELT_API_KEY || '').trim();
  const phones = (target.phones || []).map(normalizePhone).filter(Boolean);
  let anySent = false;
  let lastQuota = null;

  for (const phone of phones) {
    if (dryRun) {
      log('DRY-RUN', `[textbelt] Would SMS ${phone}: ${message}`);
      anySent = true;
      continue;
    }
    if (!apiKey) {
      log('WARN', `[textbelt] Missing apiKey — skipped SMS to ${phone}: ${message}`);
      continue;
    }

    const res = await fetch('https://textbelt.com/text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, message, key: apiKey }),
    });
    const data = await res.json();
    if (typeof data.quotaRemaining === 'number') {
      lastQuota = data.quotaRemaining;
    }
    if (data.success) {
      anySent = true;
      log('INFO', `[textbelt] SMS sent to ${phone} (textId=${data.textId}, quotaRemaining=${data.quotaRemaining}): ${message}`);
    } else {
      log('ERROR', `[textbelt] SMS failed to ${phone} (${data.error || 'unknown error'}): ${message}`);
    }
  }

  return { anySent, lastQuota, isFreeKey: apiKey === 'textbelt' };
}

async function sendNtfy(target, message, { dryRun, log }) {
  const baseUrl = (target.serverUrl || 'https://ntfy.sh').replace(/\/+$/, '');
  const topic = (target.topic || '').trim();
  if (!topic) {
    log('WARN', '[ntfy] Missing topic — skipped notification.');
    return { anySent: false };
  }
  const url = `${baseUrl}/${encodeURIComponent(topic)}`;
  if (dryRun) {
    log('DRY-RUN', `[ntfy] Would POST to ${url}: ${message}`);
    return { anySent: true };
  }

  const headers = {
    Title: target.title || 'Actual Budget Alert',
  };
  if (target.priority) headers.Priority = String(target.priority);
  if (target.tags) headers.Tags = Array.isArray(target.tags) ? target.tags.join(',') : String(target.tags);
  if (target.token) headers.Authorization = `Bearer ${target.token}`;

  const res = await fetch(url, { method: 'POST', headers, body: message });
  if (res.ok) {
    log('INFO', `[ntfy] Sent notification to ${topic}: ${message}`);
    return { anySent: true };
  }
  const errText = await res.text().catch(() => '');
  log('ERROR', `[ntfy] Failed (${res.status}): ${errText}`);
  return { anySent: false };
}

async function sendPushover(target, message, { dryRun, log }) {
  const token = (target.appToken || process.env.PUSHOVER_APP_TOKEN || '').trim();
  const users = Array.isArray(target.userKeys)
    ? target.userKeys
    : (target.userKey ? [target.userKey] : []);

  let anySent = false;
  for (const user of users) {
    if (dryRun) {
      log('DRY-RUN', `[pushover] Would notify ${user.slice(0, 6)}...: ${message}`);
      anySent = true;
      continue;
    }
    if (!token || !user) {
      log('WARN', '[pushover] Missing appToken or userKey — skipped notification.');
      continue;
    }

    const res = await fetch('https://api.pushover.net/1/messages.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        user,
        title: target.title || 'Actual Budget Alert',
        message,
        priority: target.priority ?? 0,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.status === 1) {
      anySent = true;
      log('INFO', `[pushover] Sent notification: ${message}`);
    } else {
      log('ERROR', `[pushover] Failed (${res.status}): ${JSON.stringify(data)}`);
    }
  }
  return { anySent };
}

async function sendWebhook(target, message, { dryRun, log }) {
  const url = (target.url || '').trim();
  if (!url) {
    log('WARN', '[webhook] Missing url — skipped notification.');
    return { anySent: false };
  }
  if (dryRun) {
    log('DRY-RUN', `[webhook] Would POST to ${target.format || 'generic'} webhook: ${message}`);
    return { anySent: true };
  }

  let payload;
  if (target.format === 'discord') {
    payload = { content: message };
  } else if (target.format === 'slack') {
    payload = { text: message };
  } else {
    payload = { message, text: message, content: message };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(target.headers || {}) },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    log('INFO', `[webhook] Sent notification: ${message}`);
    return { anySent: true };
  }
  const errText = await res.text().catch(() => '');
  log('ERROR', `[webhook] Failed (${res.status}): ${errText}`);
  return { anySent: false };
}

async function dispatchNotification(targets, message, opts) {
  const list = Array.isArray(targets) ? targets : (targets ? [targets] : []);
  let anySent = false;
  let lastTextbeltQuota = null;
  let isFreeTextbeltKey = false;

  for (const target of list) {
    if (!target || target.enabled === false) continue;
    const type = (target.type || '').toLowerCase();
    let res = { anySent: false };

    if (type === 'textbelt') {
      res = await sendTextbelt(target, message, opts);
      if (typeof res.lastQuota === 'number') lastTextbeltQuota = res.lastQuota;
      if (res.isFreeKey) isFreeTextbeltKey = true;
    } else if (type === 'ntfy') {
      res = await sendNtfy(target, message, opts);
    } else if (type === 'pushover') {
      res = await sendPushover(target, message, opts);
    } else if (type === 'webhook') {
      res = await sendWebhook(target, message, opts);
    } else {
      opts.log('WARN', `Unknown notifier type "${target.type}" — skipped.`);
    }

    if (res.anySent) anySent = true;
  }

  return { anySent, lastTextbeltQuota, isFreeTextbeltKey };
}

module.exports = { dispatchNotification };
