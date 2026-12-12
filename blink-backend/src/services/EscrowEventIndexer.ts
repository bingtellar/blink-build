// This worker handles Soroban RPC's 5-contract-per-filter cap, backfills the last ~24 hours on cold start 
// (automatically capturing CDUZ4SI6...UOBB), checkpoints its ledger cursor in Postgres, and self - 
// creates the tables if a migration hasn't been pushed ye



import { rpc, xdr, scValToNative } from "@stellar/stellar-sdk";
import { eq, isNotNull, sql } from "drizzle-orm";
import { db } from "../db";
import { escrows, onchainEscrowEvents, indexerCursors } from "../schema";
import { IS_MAINNET, createSorobanServer } from "../config/stellar";
import { logger } from "../logger";

const INDEXER_NAME = "blink_escrow_indexer";
const POLL_INTERVAL_MS = 12_000;
const INITIAL_LOOKBACK_LEDGERS = 17_000; // ~24h on Stellar Mainnet
const MAX_CONTRACTS_PER_FILTER = 5;

const TOPIC_TO_CANONICAL: Record<string, string> = {
  factory_initialized: "FactoryInitialized",
  factory_paused: "FactoryPaused",
  treasury_proposed: "TreasuryProposed",
  treasury_accepted: "TreasuryAccepted",
  factory_config_updated: "ConfigUpdated",
  escrow_deployed: "EscrowCreated",
  vault_initialized: "VaultInitialized",
  milestone_approved: "MilestoneApproved",
  dispute_resolved: "DisputeResolved",
  admin_cancelled: "AdminCancelled",
  admin_clawback: "AdminClawback",
  vault_paused: "VaultPaused",
  vault_upgraded: "VaultUpgraded",
  escrow_claimed: "EscrowClaimed",
  escrow_cancelled: "EscrowCancelled",
  escrow_reclaimed: "EscrowReclaimed",
  vault_ready: "VaultReady",
};

const toJsonSafe = (val: any): any => {
  if (typeof val === "bigint") return val.toString();
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return Buffer.from(val).toString("hex");
  }
  if (Array.isArray(val)) return val.map(toJsonSafe);
  if (val && typeof val === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = toJsonSafe(v);
    }
    return out;
  }
  return val;
};

const decodeScVal = (item: any): any => {
  if (item === null || item === undefined) return null;
  try {
    if (typeof item === "string") {
      return toJsonSafe(scValToNative(xdr.ScVal.fromXDR(item, "base64")));
    }
    return toJsonSafe(scValToNative(item));
  } catch {
    return typeof item === "string" ? item : null;
  }
};

const stroopsToUsdc = (raw: any): string | null => {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const num = Number(BigInt(String(raw))) / 10_000_000;
    return Number.isFinite(num) ? num.toFixed(7) : null;
  } catch {
    return null;
  }
};

const extractContractId = (raw: any): string => {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw.contractId === "function") return raw.contractId();
  return String(raw);
};

export class EscrowEventIndexer {
  private static isRunning = false;
  private static isStarted = false;
  private static timer: NodeJS.Timeout | null = null;
  private static latestRpcLedger = 0;

  private static getFactoryId(): string {
    return (
      process.env.BLINK_FACTORY_CONTRACT_ID ||
      process.env.FACTORY_CONTRACT_ID ||
      ""
    ).trim();
  }

  public static async ensureTables(): Promise<void> {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS onchain_escrow_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        event_id VARCHAR(128) NOT NULL UNIQUE,
        tx_hash VARCHAR(128) NOT NULL,
        ledger INTEGER NOT NULL,
        ledger_closed_at TIMESTAMP NOT NULL,
        contract_id VARCHAR(64) NOT NULL,
        contract_type VARCHAR(24) NOT NULL,
        event_name VARCHAR(64) NOT NULL,
        raw_topic VARCHAR(64) NOT NULL,
        actor_address VARCHAR(64),
        amount_usdc VARCHAR(32),
        fee_usdc VARCHAR(32),
        claim_id VARCHAR(64),
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS onchain_events_ledger_idx ON onchain_escrow_events (ledger);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS onchain_events_name_idx ON onchain_escrow_events (event_name);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS onchain_events_contract_idx ON onchain_escrow_events (contract_id);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS onchain_events_tx_idx ON onchain_escrow_events (tx_hash);`);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS indexer_cursors (
        indexer_name VARCHAR(64) PRIMARY KEY,
        last_ledger INTEGER NOT NULL,
        events_indexed INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
  }

  public static async start(): Promise<void> {
    if (this.isStarted) return;
    this.isStarted = true;

    try {
      await this.ensureTables();
      logger.info(
        `📡 [EscrowIndexer] Started (${IS_MAINNET ? "MAINNET" : "TESTNET"}) | Factory: ${this.getFactoryId() || "UNSET"}`
      );
      await this.pollOnce();
      this.timer = setInterval(() => {
        this.pollOnce().catch((err) =>
          logger.error({ err: err?.message || err }, "[EscrowIndexer] Poll tick failed")
        );
      }, POLL_INTERVAL_MS);
    } catch (err: any) {
      logger.error({ err: err?.message || err }, "❌ [EscrowIndexer] Initialization failed");
      this.isStarted = false;
    }
  }

  public static stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isStarted = false;
  }

  public static getLatestRpcLedger(): number {
    return this.latestRpcLedger;
  }

  public static async forceBackfill(lookbackLedgers = INITIAL_LOOKBACK_LEDGERS): Promise<{ scannedFrom: number; latestLedger: number; inserted: number }> {
    const server = createSorobanServer();
    const latest = await server.getLatestLedger();
    this.latestRpcLedger = latest.sequence;
    const targetStart = Math.max(1, latest.sequence - lookbackLedgers);

    await db
      .insert(indexerCursors)
      .values({ indexerName: INDEXER_NAME, lastLedger: targetStart - 1, eventsIndexed: 0 })
      .onConflictDoUpdate({
        target: indexerCursors.indexerName,
        set: { lastLedger: targetStart - 1, lastError: null, updatedAt: new Date() },
      });

    const inserted = await this.pollOnce();
    return { scannedFrom: targetStart, latestLedger: latest.sequence, inserted };
  }

  public static async pollOnce(): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;

    const server = createSorobanServer();
    const factoryId = this.getFactoryId();
    let insertedTotal = 0;

    try {
      const latest = await server.getLatestLedger();
      this.latestRpcLedger = latest.sequence;

      const cursorRows = await db
        .select()
        .from(indexerCursors)
        .where(eq(indexerCursors.indexerName, INDEXER_NAME))
        .limit(1);

      let startLedger =
        cursorRows.length > 0
          ? cursorRows[0].lastLedger + 1
          : Math.max(1, latest.sequence - INITIAL_LOOKBACK_LEDGERS);

      if (startLedger > latest.sequence) {
        return 0;
      }

      // Clamp to 24h max window if cursor fell behind RPC retention
      const minWindow = Math.max(1, latest.sequence - INITIAL_LOOKBACK_LEDGERS);
      if (startLedger < minWindow) {
        startLedger = minWindow;
      }

      // Load all deployed vault contract IDs + claimId mapping
      const vaultRows = await db
        .select({ contractId: escrows.contractId, claimId: escrows.claimId })
        .from(escrows)
        .where(isNotNull(escrows.contractId));

      const contractToClaim = new Map<string, string>();
      const contractSet = new Set<string>();
      if (factoryId && factoryId.startsWith("C")) {
        contractSet.add(factoryId);
      }

      for (const row of vaultRows) {
        const cid = row.contractId?.trim();
        if (cid && cid.startsWith("C") && cid.length === 56 && !cid.includes("MOCK")) {
          contractSet.add(cid);
          if (row.claimId) contractToClaim.set(cid, row.claimId);
        }
      }

      const allContracts = Array.from(contractSet);
      if (allContracts.length === 0) {
        await this.saveCursor(latest.sequence, 0, null);
        return 0;
      }

      // Query in batches of 5 contracts (Soroban RPC getEvents limit)
      for (let i = 0; i < allContracts.length; i += MAX_CONTRACTS_PER_FILTER) {
        const chunk = allContracts.slice(i, i + MAX_CONTRACTS_PER_FILTER);
        const batchInserted = await this.fetchAndPersistChunk(
          server,
          chunk,
          startLedger,
          latest.sequence,
          factoryId,
          contractToClaim
        );
        insertedTotal += batchInserted;
      }

      await this.saveCursor(latest.sequence, insertedTotal, null);
      if (insertedTotal > 0) {
        logger.info(`✅ [EscrowIndexer] Indexed ${insertedTotal} new Soroban event(s) through ledger ${latest.sequence}`);
      }
      return insertedTotal;
    } catch (err: any) {
      const msg = String(err?.message || err || "Unknown indexer error");
      // Auto-recover if RPC retention window is narrower than INITIAL_LOOKBACK_LEDGERS
      const rangeMatch = msg.match(/ledger range:\s*(\d+)\s*-\s*(\d+)/i);
      if (rangeMatch) {
        const oldest = Number(rangeMatch[1]);
        if (Number.isFinite(oldest) && oldest > 0) {
          logger.warn(`[EscrowIndexer] Adjusting cursor to RPC oldest ledger ${oldest}`);
          await this.saveCursor(oldest, 0, null);
          return 0;
        }
      }
      logger.error({ err: msg }, "⚠️ [EscrowIndexer] Poll error");
      if (this.latestRpcLedger > 0) {
        await this.recordError(msg);
      }
      return 0;
    } finally {
      this.isRunning = false;
    }
  }

  private static cursorToLedger(cursor?: string): number {
    if (!cursor) return 0;
    try {
      const toid = BigInt(cursor.split("-")[0]);
      return Number(toid >> 32n);
    } catch {
      return 0;
    }
  }

  private static async fetchAndPersistChunk(
    server: rpc.Server,
    contractIds: string[],
    startLedger: number,
    targetLatestLedger: number,
    factoryId: string,
    contractToClaim: Map<string, string>
  ): Promise<number> {
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds }];
    let cursor: string | undefined;
    let pages = 0;
    let inserted = 0;

    while (pages < 25) {
      const response = await server.getEvents(
        cursor
          ? { cursor, filters, limit: 100 }
          : { startLedger, filters, limit: 100 }
      );

      const events = response.events || [];
      for (const ev of events) {
        const saved = await this.persistEvent(ev, factoryId, contractToClaim);
        if (saved) inserted++;
      }

      pages++;
      const nextCursor = response.cursor;
      if (!nextCursor || nextCursor === cursor) break;

      // Soroban RPC scans up to ~10k ledgers per page even when events.length < 100.
      // Only stop early once the cursor has actually reached targetLatestLedger.
      const scannedLedger = this.cursorToLedger(nextCursor);
      if (events.length < 100 && scannedLedger >= targetLatestLedger) break;

      cursor = nextCursor;
    }

    return inserted;
  }

  private static async persistEvent(
    ev: rpc.Api.EventResponse,
    factoryId: string,
    contractToClaim: Map<string, string>
  ): Promise<boolean> {
    const contractId = extractContractId((ev as any).contractId);
    const decodedTopics = Array.isArray(ev.topic) ? ev.topic.map(decodeScVal) : [];
    const rawTopic = String(decodedTopics[0] || "unknown");
    const actorAddress = typeof decodedTopics[1] === "string" ? decodedTopics[1] : null;
    const decodedValue = decodeScVal(ev.value);

    const normalizedKey = rawTopic.toLowerCase();
    const canonicalName = TOPIC_TO_CANONICAL[normalizedKey] || rawTopic;
    const contractType = contractId === factoryId ? "factory" : "vault";

    const payloadObj =
      decodedValue && typeof decodedValue === "object" && !Array.isArray(decodedValue)
        ? decodedValue
        : { value: decodedValue };

    // Extract standardized USDC amount & fee fields per contract event
    let amountUsdc: string | null = null;
    let feeUsdc: string | null = null;
    let claimId: string | null = contractToClaim.get(contractId) || null;

    if (canonicalName === "EscrowCreated") {
      const deployedVault = payloadObj.vault || (typeof decodedValue === "string" ? decodedValue : null);
      if (deployedVault && contractToClaim.has(deployedVault)) {
        claimId = contractToClaim.get(deployedVault) || null;
      }
    } else if (canonicalName === "VaultInitialized") {
      amountUsdc = stroopsToUsdc(payloadObj.principal);
    } else if (canonicalName === "EscrowClaimed") {
      amountUsdc = stroopsToUsdc(payloadObj.recipient_total);
      feeUsdc = stroopsToUsdc(payloadObj.platform_share);
    } else if (canonicalName === "EscrowCancelled") {
      amountUsdc = stroopsToUsdc(payloadObj.user_refund);
      feeUsdc = stroopsToUsdc(payloadObj.platform_revenue);
    } else if (canonicalName === "EscrowReclaimed") {
      amountUsdc = stroopsToUsdc(payloadObj.sender_refund);
      feeUsdc = stroopsToUsdc(payloadObj.platform_share);
    } else if (canonicalName === "AdminCancelled") {
      amountUsdc = stroopsToUsdc(payloadObj.refunded);
    } else if (canonicalName === "AdminClawback") {
      amountUsdc = stroopsToUsdc(payloadObj.recovered);
    }

    const txHash = String((ev as any).txHash || "");
    const ledgerClosedAt = ev.ledgerClosedAt ? new Date(ev.ledgerClosedAt) : new Date();

    const result = await db
      .insert(onchainEscrowEvents)
      .values({
        eventId: ev.id,
        txHash,
        ledger: ev.ledger,
        ledgerClosedAt,
        contractId,
        contractType,
        eventName: canonicalName,
        rawTopic,
        actorAddress,
        amountUsdc,
        feeUsdc,
        claimId,
        payload: { ...payloadObj, topics: decodedTopics },
      })
      .onConflictDoNothing({ target: onchainEscrowEvents.eventId })
      .returning({ id: onchainEscrowEvents.id });

    return result.length > 0;
  }

  private static async saveCursor(lastLedger: number, addedEvents: number, lastError: string | null) {
    await db
      .insert(indexerCursors)
      .values({
        indexerName: INDEXER_NAME,
        lastLedger,
        eventsIndexed: addedEvents,
        lastError,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: indexerCursors.indexerName,
        set: {
          lastLedger,
          eventsIndexed: sql`${indexerCursors.eventsIndexed} + ${addedEvents}`,
          lastError,
          updatedAt: new Date(),
        },
      });
  }

  private static async recordError(lastError: string) {
    await db
      .update(indexerCursors)
      .set({ lastError, updatedAt: new Date() })
      .where(eq(indexerCursors.indexerName, INDEXER_NAME));
  }
}