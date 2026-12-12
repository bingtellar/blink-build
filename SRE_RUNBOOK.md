# Blink Mainnet — SRE Operations & Incident Response Runbook

## 1. Production Architecture & SLA
* **Target Availability SLA:** 99.5% uptime (≤ 3.6h max downtime/month).
* **Container Stack (`/var/www/blink/docker-compose.yml`):**
  * `blink-proxy` (`caddy:2-alpine`): TLS termination, SPA delivery (`app.ourblink.cash`), API proxy (`api.ourblink.cash`), Grafana proxy (`api.ourblink.cash/grafana`), external `/metrics` deny rule.
  * `blink-backend` (`node:20-alpine`): Express API, BullMQ workers (`EscrowWorker`, `CronWorker`), `EscrowEventIndexer`, `yieldMonitor`, `SorobanSweeper`, `InvariantMonitor`.
  * `blink-postgres` (`postgres:15-alpine`): Ledger, escrows, KYC audit logs, `onchain_escrow_events`, `indexer_cursors`.
  * `blink-redis` (`redis:7-alpine`): BullMQ queues and namespace-isolated rate limiters.
  * `blink-prometheus` (`prom/prometheus`) & `blink-grafana` (`grafana/grafana`): 15s metric scraping and live health dashboards.

## 2. Monitoring & Alerting Channels
* **Grafana Dashboard:** `https://api.ourblink.cash/grafana` (`Blink Mainnet — Production Health & Soroban SLA`)
* **Prometheus Alert Rules (`infra/monitoring/alerts.yml`):**
  * `BlinkBackendDown` (Critical — 1m)
  * `BlinkPostgresDown` (Critical — 1m)
  * `BlinkHigh5xxErrorRate` (Critical — >2% for 3m)
  * `BlinkHighP95Latency` (Warning — >1.5s for 5m)
  * `BlinkSorobanIndexerLag` (Warning — >120 ledgers for 3m)
* **Escalation Pipeline (`NotificationService.ts`):**
  * **Discord (`DISCORD_WEBHOOK_URL`):** Real-time operational feed (KYC, fiat, escrow, system alerts).
  * **PagerDuty Events v2 (`PAGERDUTY_ROUTING_KEY`):** Critical/system paging with deduplication keys.
  * **Telegram (`TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`):** Redundant ops fallback pager.

## 3. Incident Response Procedures

### A. API Unresponsive / 5xx Spike
1. Inspect logs: `ssh blink-vps "docker logs --tail=150 blink-backend"`
2. Verify dependencies: `ssh blink-vps "docker ps"` (confirm `blink-postgres` and `blink-redis` are `healthy`).
3. Restart safely: `ssh blink-vps "cd /var/www/blink && docker compose restart blink-backend"`
4. Verify `/api/health` returns `200 OK` and `mainnet`.

### B. Soroban Indexer Lag (>120 Ledgers)
1. Check indexer state: `curl -s https://api.ourblink.cash/api/analytics/onchain-events | jq .indexer`
2. Trigger authenticated 24h backfill: `POST https://api.ourblink.cash/api/admin/indexer/resync` with `{ "lookbackLedgers": 17000 }`.

### C. Emergency Smart Contract Pause (Break-Glass)
1. Factory pause (`admin_pause_factory(true)`) requires 2-of-3 multisig quorum on `COLD_STORAGE_MULTISIG`.
2. Individual vault pause (`admin_toggle_pause(true)`) is signed by the Arbitrator authority (`GDQY2QUQ...JPCP`).
3. Log every break-glass action in `audit_logs` and notify users via Discord/status page.

### D. Database Backup & Recovery
* Nightly logical backup: `docker exec blink-postgres pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > /var/backups/blink_$(date +%F).sql.gz`
* Restore test verified against local staging Postgres container before any major schema migration.
