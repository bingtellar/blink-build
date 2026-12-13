# Blink Protocol — Stellar Community Fund (SCF) Tranche 3 Submission

**Live Mainnet App:** https://app.ourblink.cash  
**Live Production API:** https://api.ourblink.cash  
**Live Public Subgraph:** https://api.ourblink.cash/api/analytics/onchain-events  
**Live Pilot SLA Telemetry:** https://api.ourblink.cash/api/analytics/pilot-sla  
**Live Grafana Dashboard:** https://api.ourblink.cash/grafana  
**Network:** Stellar Mainnet (`Public Global Stellar Network ; September 2015`)  
**Submission Date:** December 13, 2026

---

## Executive Summary

Blink Protocol is live on **Stellar Mainnet** with end-to-end non-custodial Soroban escrow vaults, automated **DeFindex** yield accrual, **2-of-3 on-chain multisig governance**, a real-time **0-lag Soroban event indexer**, full **Prometheus/Grafana observability**, and **4-market African fiat rails (`NGN`, `KES`, `GHS`, `UGX`)** powered by Bingtellar.

All five Tranche 3 deliverables are deployed in production and independently verifiable via Stellar Expert and our live public telemetry endpoints:

| Deliverable | Verification Status | Live Mainnet Proof |
| :--- | :---: | :--- |
| **1. Mainnet Smart Contracts & Verification** | **Complete** | Factory + 2 DeFindex vaults deployed & claimed end-to-end on Mainnet with live yield harvest (`+0.0000837 USDC` user / `0.0000044 USDC` protocol fee) |
| **2. Compliance, Dynamic Fees & Multisig** | **Complete** | 2-of-3 Stellar multisig (`2/2/2`) governing Factory Treasury + `admin_update_config` on Mainnet; `6/6` Vitest KYC & fee integration tests passing |
| **3. Production Infrastructure, Monitoring & Alerting** | **Complete** | Dockerized stack, Prometheus + Grafana (`UP`, `HEALTHY`, `100%` SLA), `300/300` HTTPS load test (`LOAD_TEST_REPORT.md`), `SRE_RUNBOOK.md`, multi-channel alerting |
| **4. Soroban Event Indexer & Analytics** | **Complete** | `EscrowEventIndexer` synced at `0` ledger lag; `9` Mainnet events indexed across 6 event types; public API + Admin Dashboard feed |
| **5. Fiat On/Off-Ramp Rails (Bingtellar)** | **Complete** | 4 live markets (`NGN`, `KES`, `GHS`, `UGX`), `100%` Pilot SLA (`7/7` settled, `$35.01` volume), direct Mainnet escrow-to-NGN bank payout (`NGN 7,259.19`) |

---

## Deliverable 1: Mainnet Smart Contracts & Verification

- **Factory Contract:** [`CDX6KDLXMQ37PD3ENLRZZLMU26BNTSDGZEIC4VDWKNIDD2XMFJSFUUKX`](https://stellar.expert/explorer/public/contract/CDX6KDLXMQ37PD3ENLRZZLMU26BNTSDGZEIC4VDWKNIDD2XMFJSFUUKX)
- **DeFindex Yield Strategy:** [`CCF3YW4END4OCYONPT6F4OS5EBAG57YATJGUODRCY762ERWMIE4KLGBN`](https://stellar.expert/explorer/public/contract/CCF3YW4END4OCYONPT6F4OS5EBAG57YATJGUODRCY762ERWMIE4KLGBN)
- **Approved Vault WASM Hash:** `6dec608b1a8426852e824ddec05eee1a36e27c618672ffdaafe96c9111f80fd7`
- **Security Audit Report:** [`MAINNET_AUDIT_REPORT.md`](./MAINNET_AUDIT_REPORT.md)

### Verified Mainnet Escrow Lifecycle Transactions

| Lifecycle Event | Vault / Claim | Ledger | Mainnet Tx Proof (Stellar Expert) |
| :--- | :--- | :---: | :--- |
| **Vault 1 Deployed & Funded (5 USDC)** | `trx2c63baaa3077` (`CADTDJDM...5PQ5`) | `65948546` | [`9f2f5856...9716b`](https://stellar.expert/explorer/public/tx/9f2f58561dc270162c98bea283597500d611236a5603097424bb3ad713e9716b) |
| **Vault 1 Claimed (Principal + DeFindex Yield)** | `trx2c63baaa3077` (`+0.0000004 USDC` yield) | `65948573` | [`0f1ad440...50c20`](https://stellar.expert/explorer/public/tx/0f1ad440c9dd1e46acc0aa5624944ad4270e20ae125aa0b02c4f80bbf7850c20) |
| **Vault 2 Deployed & Funded (5 USDC)** | `trx3cff85336e4c` (`CDUZ4SI6...UOBB`) | `65961298` | [`f6adf3c4...15f96`](https://stellar.expert/explorer/public/tx/f6adf3c444ce80b53e1b89b6909eda40c2b4efbc9665a7458e87baa38bf15f96) |
| **Vault 2 Claimed → Instant NGN Bank Payout** | `trx3cff85336e4c` (`+0.0000837 USDC` user yield, `0.0000044 USDC` 5% protocol fee, `NGN 7,259.19` settled via `BTG-61070A42`) | `65966471` | [`6a876565...2faf5`](https://stellar.expert/explorer/public/tx/6a876565a2c7ff18dad91cb90df3dccd28d94a96005713f5dbbf7708ccd2faf5) |

---

## Deliverable 2: Compliance Module, Dynamic Fees & Multisig Governance

### 2-of-3 On-Chain Multisig Governance (`COLD_STORAGE_MULTISIG`)
- **Governance Account:** [`GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP`](https://stellar.expert/explorer/public/account/GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP)
- **On-Chain Thresholds:** `low: 2`, `med: 2`, `high: 2` (Circle Mainnet USDC trustline enabled; operational hot-wallet liquidity isolated on separate single-sig key)
- **Signers (Weight 1 each):**
  1. `GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP` (Primary Governance Key)
  2. `GD3XB7CZSH72RCWJ2BEWZVDPQ7ZD6EYAMP3PH43GHSPNXHYXU35NLNDZ` (Ops Co-Signer)
  3. `GDPO5AZK7KRYZN6MKEXOVRYYSZPYZKIXZ7WC2BALEEP5SXRS5UTFOIX7` (Cold Backup Co-Signer)
- **Active On-Chain Fee Parameters:** `platform_fee_bps: 500` (5% yield share), `min_base_fee: 100000` (`0.01 USDC`), `min_cancellation_fee: 100000` (`0.01 USDC`).

### Verified Mainnet Governance Transactions

| Governance Action | Quorum | Ledger | Explorer Proof |
| :--- | :---: | :---: | :--- |
| Circle USDC Trustline + 2-of-3 Thresholds (`2/2/2`) | Master | — | [`16ae9654...77c5f`](https://stellar.expert/explorer/public/tx/16ae9654fe68e8a986b87828e87450e49ccfa83d6cee0dddb776ce4d3e7f7c5f) |
| `admin_propose_treasury` → Multisig | Prior Treasury | `65965900` | [`f5403b67...2807e`](https://stellar.expert/explorer/public/tx/f5403b67f5831f43eebcc663a2b4101b08220ec4578b0dc7f9ebf7710aa2807e) |
| `admin_accept_treasury` (Ownership Handover) | **2-of-3 Multisig** | `65965901` | [`37ee1010...ec3a0`](https://stellar.expert/explorer/public/tx/37ee101095d50a0120a9dcb301ff793a51aca62d403feba45eb340ddbf1ec3a0) |
| `admin_update_config` (Dynamic Fee Config) | **2-of-3 Multisig** | `65965902` | [`99b0172a...a10ca`](https://stellar.expert/explorer/public/tx/99b0172a15033a2812bca1533d33a571405cdaa6f0dd28de8a96ae0781ca10ca) |

### Off-Chain KYC & Dynamic Fee Integration Tests
- **Verified Result:** `Test Files: 2 passed (2) | Tests: 6 passed (6) | Duration: 1.77s` against isolated production-schema Postgres (`blink_test`).
- **Suites:** `blink-backend/tests/integration/complianceFee.test.ts` & `blink-backend/tests/integration/escrowBoundary.test.ts`.
- **Coverage:** Stroop-exact yield splits (`Sender` / `Recipient` / `Split`), dynamic cancellation fee bounds & platform revenue math, configurable fee persistence, atomic KYC approval with duplicate-approval `409` guard, KYC rejection enforcement, and immutable SOC2 `audit_logs`.

---

## Deliverable 3: Production Infrastructure, Monitoring & Alerting

- **Production Architecture:** Dockerized `blink-backend` (Node 20), `postgres:15-alpine`, `redis:7-alpine`, `caddy:2-alpine` (auto-TLS), `prom/prometheus:v2.55.1`, and `grafana/grafana:11.3.0`.
- **Live Grafana Dashboard:** [`https://api.ourblink.cash/grafana`](https://api.ourblink.cash/grafana) (*Blink Mainnet — Production Health & Soroban SLA* — real-time API status, Postgres health, Active Escrow TVL, Soroban Indexer lag, Fiat Settlement SLA `%`, HTTP p50/p95/p99 latency, and Node.js heap/event-loop lag).
- **Edge Hardening:** Internal Prometheus scrape (`blink-backend:3001/metrics`, 15s interval); external `/metrics` blocked with `403 Forbidden` at Caddy edge; Redis-backed distributed rate limiting.
- **Multi-Channel Alerting (`NotificationService.ts`):** Automated alert fan-out across Admin UI, Telegram Pager, Discord Webhooks, and PagerDuty Events API v2.
- **SRE Artifacts:**
  - Operations & Incident Response Runbook: [`SRE_RUNBOOK.md`](./SRE_RUNBOOK.md)
  - Production HTTPS Load Test Report: [`LOAD_TEST_REPORT.md`](./LOAD_TEST_REPORT.md) (`300/300` HTTP 2xx, `0` errors across `/api/health`, `/api/analytics/onchain-events`, and `/api/yield-metrics`; up to `60 req/s` with verified rate-limit isolation).

---

## Deliverable 4: Soroban Event Indexer & Real-Time Analytics

- **Indexer Engine:** `blink-backend/src/services/EscrowEventIndexer.ts` — polls Mainnet Soroban RPC `getEvents` every 12s across Factory + all deployed Vault contracts with 10k-ledger cursor pagination and automatic backfill recovery.
- **Persistence:** `onchain_escrow_events` and `indexer_cursors` tables in Postgres (`blink-backend/src/schema.ts`).
- **Public Subgraph API:** [`GET https://api.ourblink.cash/api/analytics/onchain-events`](https://api.ourblink.cash/api/analytics/onchain-events)
- **Live Verified State:** `status: "synced"`, **`lagLedgers: 0`**, `9` Mainnet events indexed across 6 distinct event types (`EscrowCreated: 2`, `VaultInitialized: 2`, `EscrowClaimed: 2`, `TreasuryProposed: 1`, `TreasuryAccepted: 1`, `ConfigUpdated: 1`), `$20` indexed contract volume, `0.0000044 USDC` indexed yield protocol fees.
- **Admin UI:** `blink-frontend/src/features/admin/AdminIndexerFeed.tsx` (*Soroban Indexer* tab displaying live ledger lag, filterable event feed, and direct Stellar Expert transaction links).

---

## Deliverable 5: Fiat On/Off-Ramp Rails — Bingtellar Integration

- **Supported Pan-African Markets (Live Config & Quote Routing):**
  - **Nigeria (`NGN`):** Bank Account
  - **Kenya (`KES`):** Mobile Money (M-PESA / Airtel Money) & Bank Account
  - **Ghana (`GHS`):** Mobile Money (MTN / Telecel / AirtelTigo)
  - **Uganda (`UGX`):** Mobile Money (MTN / Airtel Money)
- **Live Public Pilot SLA Endpoint:** [`GET https://api.ourblink.cash/api/analytics/pilot-sla`](https://api.ourblink.cash/api/analytics/pilot-sla)
- **Verified Production Settlement Metrics:**
  - **Settlement Success Rate:** **`100%`** (`7/7` completed transactions, `0` failed payouts — exceeding the `>= 98%` SLA target)
  - **Settled Mainnet Pilot Volume:** **`$35.01 USDC`**
  - **Direct Escrow-to-Bank Proof:** Mainnet Vault `trx3cff85336e4c` (`CDUZ4SI6...UOBB`) claimed on-chain ([`6a876565...2faf5`](https://stellar.expert/explorer/public/tx/6a876565a2c7ff18dad91cb90df3dccd28d94a96005713f5dbbf7708ccd2faf5)) and disbursed **`NGN 7,259.19`** (`BTG-61070A42`) straight to recipient Nigerian bank account, with verified NGN off-ramp speed as fast as `4.26s` (well under the 5-minute SLA target).
