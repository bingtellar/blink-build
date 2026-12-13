# Blink Protocol — Stellar Community Fund (SCF) Tranche 3 Submission

**Project:** Blink (`https://app.ourblink.cash`)
**API Endpoint:** `https://api.ourblink.cash`
**Network:** Stellar Mainnet (`Public Global Stellar Network ; September 2015`)
**Submission Date:** December 13, 2026

---

## Deliverable 1: Mainnet Smart Contracts & Verification ($10,000)

* **Factory Contract:** [`CDX6KDLXMQ37PD3ENLRZZLMU26BNTSDGZEIC4VDWKNIDD2XMFJSFUUKX`](https://stellar.expert/explorer/public/contract/CDX6KDLXMQ37PD3ENLRZZLMU26BNTSDGZEIC4VDWKNIDD2XMFJSFUUKX)
* **DeFindex Yield Strategy:** [`CCF3YW4END4OCYONPT6F4OS5EBAG57YATJGUODRCY762ERWMIE4KLGBN`](https://stellar.expert/explorer/public/contract/CCF3YW4END4OCYONPT6F4OS5EBAG57YATJGUODRCY762ERWMIE4KLGBN)
* **Approved Vault WASM Hash:** `6dec608b1a8426852e824ddec05eee1a36e27c618672ffdaafe96c9111f80fd7`
* **Security Audit Report:** [`MAINNET_AUDIT_REPORT.md`](./MAINNET_AUDIT_REPORT.md)

### Verified Mainnet Lifecycle Transactions

| Lifecycle Stage | Claim / Vault | Mainnet Tx Hash & Explorer Link |
| :--- | :--- | :--- |
| **Escrow Deployed & Vault Initialized** | `trx2c63baaa3077` (`CADTDJDM...5PQ5`, 5 USDC) | [`9f2f5856...9716b`](https://stellar.expert/explorer/public/tx/9f2f58561dc270162c98bea283597500d611236a5603097424bb3ad713e9716b) |
| **Escrow Claimed (Yield + Principal)** | `trx2c63baaa3077` (`CADTDJDM...5PQ5`) | [`0f1ad440...50c20`](https://stellar.expert/explorer/public/tx/0f1ad440c9dd1e46acc0aa5624944ad4270e20ae125aa0b02c4f80bbf7850c20) |
| **Active Yield-Compounding Vault** | `trx3cff85336e4c` (`CDUZ4SI6...UOBB`) | [`CDUZ4SI6...UOBB`](https://stellar.expert/explorer/public/contract/CDUZ4SI6JFB2J3MNBSXJR4NFMRF7HVLDZUP7WXQWCEEB5JNDCZW3UOBB) |
| **Escrow Claim → NGN Bank Settlement** | `trx3cff85336e4c` | _Pending Sprint 1 execution_ |
| **Escrow Cancel (Dynamic Cancel Fee)** | Canary `$2` Escrow | _Pending Sprint 1 execution_ |

---

## Deliverable 2: Compliance Module, Dynamic Fees & Multisig Governance ($3,000)

### 2-of-3 On-Chain Multisig Governance (`COLD_STORAGE_MULTISIG`)
* **Governance Multisig Account:** [`GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP`](https://stellar.expert/explorer/public/account/GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP)
* **Thresholds:** `low: 2`, `med: 2`, `high: 2` (Circle Mainnet USDC trustline active)
* **Signers (Weight 1 each):**
  1. `GDQY2QUQMROMDL33JCQVTHKFF3P46HMM45Y5E5UAC5SFHSCUU4B2JPCP` (Primary Governance Key)
  2. `GD3XB7CZSH72RCWJ2BEWZVDPQ7ZD6EYAMP3PH43GHSPNXHYXU35NLNDZ` (Ops Co-Signer)
  3. `GDPO5AZK7KRYZN6MKEXOVRYYSZPYZKIXZ7WC2BALEEP5SXRS5UTFOIX7` (Cold Backup Co-Signer)
* **Active Factory Fee Parameters:** `platform_fee_bps: 500` (5% yield share), `min_base_fee: 100000` (0.01 USDC), `min_cancellation_fee: 100000` (0.01 USDC).

### Mainnet Governance Execution Proofs

| Operation | Signing Quorum | Explorer Proof |
| :--- | :--- | :--- |
| Circle USDC Trustline + 2-of-3 Thresholds | Master Key | [`16ae9654...77c5f`](https://stellar.expert/explorer/public/tx/16ae9654fe68e8a986b87828e87450e49ccfa83d6cee0dddb776ce4d3e7f7c5f) |
| `admin_propose_treasury` → Multisig | Prior Treasury | [`f5403b67...2807e`](https://stellar.expert/explorer/public/tx/f5403b67f5831f43eebcc663a2b4101b08220ec4578b0dc7f9ebf7710aa2807e) |
| `admin_accept_treasury` | **2-of-3 Multisig** | [`37ee1010...ec3a0`](https://stellar.expert/explorer/public/tx/37ee101095d50a0120a9dcb301ff793a51aca62d403feba45eb340ddbf1ec3a0) |
| `admin_update_config` (Dynamic Fee Update) | **2-of-3 Multisig** | [`99b0172a...a10ca`](https://stellar.expert/explorer/public/tx/99b0172a15033a2812bca1533d33a571405cdaa6f0dd28de8a96ae0781ca10ca) |

### Off-Chain KYC & Fee Integration Tests
* **Test Suites:** `blink-backend/tests/integration/complianceFee.test.ts` & `blink-backend/tests/integration/escrowBoundary.test.ts`
* **Coverage:** Stroop-exact yield split math (`Sender` / `Recipient` / `Split`), dynamic cancellation fee revenue bounds, configurable escrow fee persistence, atomic KYC approval with duplicate-approval `409` guard, KYC rejection workflow, and immutable SOC2 `audit_logs`.

---

## Deliverable 3: Production Infrastructure, Monitoring & Alerting ($5,000)

* **Production Stack:** Dockerized `blink-backend` (Node 20), `postgres:15-alpine`, `redis:7-alpine`, `caddy:2-alpine`, `prom/prometheus:v2.55.1`, and `grafana/grafana:11.3.0`.
* **Live Grafana Health Dashboard:** `https://api.ourblink.cash/grafana` (`Blink Mainnet — Production Health & Soroban SLA`)
* **Metrics Security:** Internal scrape (`blink-backend:3001/metrics`, 15s interval, `health: up`); external `/metrics` enforced `403 Forbidden` at Caddy edge.
* **Alerting Pipeline (`NotificationService.ts`):** Multi-channel fan-out across Postgres Admin UI, Telegram Pager, Discord Webhooks, and PagerDuty Events API v2.
* **Documentation & Benchmarks:**
  * Operations & Incident Runbook: [`SRE_RUNBOOK.md`](./SRE_RUNBOOK.md)
  * Production HTTPS Load Test & Rate-Limiter Isolation Report: [`LOAD_TEST_REPORT.md`](./LOAD_TEST_REPORT.md) (`300/300` 2xx, `0` errors across `/api/health`, `/api/analytics/onchain-events`, and `/api/yield-metrics`; up to `60 req/s`).

---

## Deliverable 4: Soroban Event Indexer & Real-Time Analytics ($5,000)

* **Worker:** `blink-backend/src/services/EscrowEventIndexer.ts` — polls Soroban RPC `getEvents` every 12s across Factory + all deployed Vault contracts (batched in groups of 5 with 10k-ledger cursor pagination and automatic backfill recovery).
* **Postgres Schema:** `onchain_escrow_events` & `indexer_cursors` in `blink-backend/src/schema.ts`.
* **Public Subgraph API:** [`GET https://api.ourblink.cash/api/analytics/onchain-events`](https://api.ourblink.cash/api/analytics/onchain-events)
* **Admin Dashboard Feed:** `blink-frontend/src/features/admin/AdminIndexerFeed.tsx` ("Soroban Indexer" tab with live ledger lag, event filters, and Stellar Expert transaction links).
* **Indexed Event Types:** `EscrowCreated`, `VaultInitialized`, `EscrowClaimed`, `EscrowCancelled`, `EscrowReclaimed`, `AdminCancelled`, `AdminClawback`, `ConfigUpdated`, `TreasuryProposed`, `TreasuryAccepted`.

---

## Deliverable 5: Fiat On/Off-Ramp Rails — Bingtellar Integration (Required)

* **Live API Markets Verified (`200 OK` on-ramp & off-ramp):** Nigeria (`NGN` — Bank Account), Kenya (`KES` — Mobile Money), Ghana (`GHS` — Mobile Money), Uganda (`UGX` — Mobile Money).
* **Verified NGN Off-Ramp Settlement:** Settled in `4.26s` (well under the 5-minute SLA target).
* **Remaining Sprint 1 Items:** Wire `UGX` rail config in `FiatController.ts` + frontend, execute live Escrow Claim (`trx3cff85336e4c`) → NGN bank, execute live NGN On-Ramp → USDC, and expose live Pilot SLA counter (`tx count`, `success rate %`, `avg settlement time`).
