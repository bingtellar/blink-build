# Blink Mainnet — Production Load Test & Rate-Limit Verification Report

**Target Environment:** `https://api.ourblink.cash` (Caddy 2 TLS → Dockerized `blink-backend` + `blink-postgres` + `blink-redis`)
**Tool:** `autocannon` (concurrent HTTPS connections over public internet)

## Run 1 — Baseline Load Capacity (`2026-12-12T23:58:19Z`)

| Scenario | Endpoint | Concurrency | Requests | Avg Throughput | p50 | p97.5 | p99 | 2xx / Errors |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Health Probe | `/api/health` | 20 | 120 | **60 req/s** | 169 ms | 594 ms | 600 ms | 120/120 (0 err) |
| Soroban Event Subgraph (Postgres) | `/api/analytics/onchain-events?limit=25` | 20 | 120 | **40 req/s** | 172 ms | 1075 ms | 1093 ms | 120/120 (0 err) |
| DeFindex Yield Oracle | `/api/yield-metrics` | 15 | 60 | **20 req/s** | 170 ms | 536 ms | 1549 ms | 60/60 (0 err) |

## Run 2 — Burst Rate-Limiter & Namespace Isolation Verification (`2026-12-13T00:00:52Z`)
* Sustained second burst from the same client IP within the 15-minute window triggered `HTTP 429` enforcement on global-limited routes (`/api/health`, `/api/yield-metrics`), confirming abuse protection is active on Mainnet.
* Simultaneously, the namespace-isolated Redis `pollingLimiter` kept `/api/analytics/onchain-events?limit=25` serving **120/120 (`200 OK`, 0 errors)** at **20 req/s** (`p50: 191 ms`), proving real-time dashboard polling is isolated from general API traffic.

## Telemetry & Security Confirmation
* External `/metrics` is blocked (`403 Forbidden`) at the Caddy edge while Prometheus scrapes `blink-backend:3001/metrics` internally every 15s (`health: up`).
* Live latency histograms, HTTP status rates, and Soroban indexer lag are visualized in Grafana at `https://api.ourblink.cash/grafana`.
