# actual-budget-alerts

Lightweight, config-driven **spending threshold alerts** and **optional server/sync health monitoring** for [Actual Budget](https://actualbudget.org/).

Get automatic notifications on your phone (via **Textbelt SMS**, **ntfy**, **Pushover**, or **Discord/Slack webhooks**) when discretionary budget categories cross **50%**, **75%**, **95%**, or **100%** — or when your Actual Budget server, bank sync, or backup job fails.

---

## Features

* **Budget Threshold Alerts:** Monitor any category group(s) or individual categories at custom percentage tiers (e.g., `50%`, `75%`, `95%`, `100%`).
* **Low / High Account Balance Alerts:** Get alerted immediately if a checking account drops below a minimum fee-waiver threshold (e.g., `< $2,000`) or a balance exceeds a maximum limit — with automatic recovery clearing once topped back up.
* **Smart Per-Month State Tracking:** Remembers the highest alerted tier per category each month in `state.json` — resets automatically on the 1st of every month and never double-alerts if spending jumps across two tiers in a single sync.
* **Channel Routing:** Route server/sync failure alerts to the household admin only (`service` channel), while sending spending alerts to both partners (`budget` channel).
* **Pluggable Notification Backends:**
  * **Textbelt** (SMS — zero monthly fee, automatic low-credit warning)
  * **ntfy** (free push notifications via `ntfy.sh` or self-hosted server)
  * **Pushover** (native mobile push)
  * **Webhooks** (Discord, Slack, or generic JSON)
* **Optional Health Monitoring:** Check HTTP endpoints, Windows Services, and sync/backup log freshness with configurable cooldowns and automatic recovery tracking.
* **Safe Testing:** Includes `--dry-run`, `--test`, and `--seed` modes. Supports encrypted Actual budgets (`e2ePassword`).

---

## Quick Start

### 1. Clone & Install (Node.js 18+)
```bash
git clone https://github.com/mark-k-lee/actual-budget-alerts.git
cd actual-budget-alerts
npm install
```
> **Windows / Node 24+ tip:** If `npm install` fails trying to compile `better-sqlite3` without Visual Studio C++ build tools, run `npm install --ignore-scripts` (`@actual-app/api` uses its built-in SQLite WASM engine).

### 2. Configure
Copy `config.example.json` to `config.json` and fill in your Actual Budget server URL, password, and Sync ID (found in **Actual → Settings → Show Advanced Settings → Sync ID**):

```bash
cp config.example.json config.json
```

### 3. Dry-Run & Verify
```bash
node src/index.js --dry-run
```
Example output:
```text
[2026-12-04T17:18:25.577Z] [INFO] All configured health checks passed.
[2026-12-04T17:18:25.580Z] [INFO] [Budget 2026-12] Clothing: $165 / $200 (83%) | prevTier=0% -> TRIGGER 75%
[2026-12-04T17:18:25.581Z] [DRY-RUN] [textbelt] Would SMS 5551234567: Actual Budget Alert: Clothing $200 : $165 - 83%
```

### 4. Send a Test Notification
```bash
node src/index.js --test
```

*(Optional: If starting mid-month and you don't want retroactive alerts for categories already past 50%, run `node src/index.js --seed` once.)*

---

## CLI Options

| Flag | Description |
| --- | --- |
| `--config <path>` | Use a custom config file path (defaults to `./config.json`). |
| `--dry-run` | Run all checks and print alerts without sending messages or modifying `state.json`. |
| `--test` | Send a single test notification to the `service` (or `default`) notifier. |
| `--seed` | Record currently-crossed thresholds for this month in `state.json` without sending alerts. |
| `--budget-only` | Evaluate only budget category thresholds. |
| `--balances-only` | Evaluate only account balance thresholds. |
| `--health-only` | Evaluate only health checks. |

---

## Notification Providers

Configure one or more providers under `notifiers.service` and `notifiers.budget` (or `notifiers.default` to share one channel):

### Textbelt (SMS)
```json
{
  "type": "textbelt",
  "apiKey": "YOUR_TEXTBELT_KEY",
  "phones": ["5551234567", "5559876543"]
}
```
> Tip: Keep SMS templates short, plain text, and link-free for clean carrier delivery. Textbelt also offers `"apiKey": "textbelt"` for 1 free test text/day.

### ntfy (Free Push)
```json
{
  "type": "ntfy",
  "serverUrl": "https://ntfy.sh",
  "topic": "my-secret-actual-topic",
  "priority": "default",
  "tags": ["moneybag"]
}
```

### Pushover
```json
{
  "type": "pushover",
  "appToken": "YOUR_APP_TOKEN",
  "userKeys": ["USER_KEY_1", "USER_KEY_2"],
  "priority": 0
}
```

### Discord / Slack / Generic Webhook
```json
{
  "type": "webhook",
  "format": "discord",
  "url": "https://discord.com/api/webhooks/..."
}
```
*(Set `"format"` to `"discord"`, `"slack"`, or `"generic"`.)*

---

## Message Template Variables

Customize `budgetAlerts.messageTemplate` (default: `"Actual Budget Alert: {category} {budgeted} : {spent} - {percent}%"`):

* `{category}` — Category name (e.g., `Groceries`)
* `{group}` — Category group name (e.g., `Discretionary`)
* `{budgeted}` — Formatted budgeted amount (e.g., `$1,600`)
* `{spent}` — Formatted amount spent this month (e.g., `$812`)
* `{remaining}` — Formatted remaining balance (e.g., `$788`)
* `{percent}` — Rounded percentage spent (e.g., `51`)
* `{threshold}` — Threshold tier crossed (e.g., `50`)
* `{month}` — Current budget month (`YYYY-MM`)

---

## Scheduling

### Linux / macOS (`cron`)
Run twice daily at 8:30 AM and 8:30 PM:
```cron
30 8,20 * * * cd /path/to/actual-budget-alerts && /usr/bin/node src/index.js >> logs/cron.log 2>&1
```

### Windows Task Scheduler (PowerShell)
```powershell
$action = New-ScheduledTaskAction -Execute (Get-Command node).Source -Argument 'C:\path\to\actual-budget-alerts\src\index.js' -WorkingDirectory 'C:\path\to\actual-budget-alerts'
$t1 = New-ScheduledTaskTrigger -Daily -At '08:30'
$t2 = New-ScheduledTaskTrigger -Daily -At '20:30'
Register-ScheduledTask -TaskName 'ActualBudgetAlerts' -Action $action -Trigger @($t1, $t2)
```

### Docker
```bash
docker build -t actual-budget-alerts .
docker run --rm -v "$(pwd)/config.json:/app/config.json:ro" -v "$(pwd)/state.json:/app/state.json" actual-budget-alerts
```

---

## Setting Up with an AI Coding Assistant (Optional)

<details>
<summary>Copy-paste prompt for Claude Code, Cursor, Antigravity, Copilot, etc.</summary>

```text
Help me set up `actual-budget-alerts` in this repo for my Actual Budget server.
1. Read README.md and config.example.json first.
2. Ask me for my Actual Budget server URL, password, Sync ID, optional e2ePassword, which category groups or accounts and thresholds I want to monitor, and which notification provider I want (ntfy, Textbelt, Pushover, Discord, or Slack).
3. Create config.json (never commit it) and install dependencies (use `npm install --ignore-scripts` on Windows/Node 24+ if needed).
4. Run `node src/index.js --dry-run` and `node src/index.js --test` so I can verify everything works.
5. Help me schedule it for my OS (cron, Windows Task Scheduler, or Docker) and ask whether to run `--seed` first to avoid retroactive mid-month alerts.
```

</details>

---

## License

MIT — see [LICENSE](LICENSE).
