import { rpc, xdr, scValToNative, Horizon, Address } from '@stellar/stellar-sdk';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { subAccounts, transactions, escrows } from '../schema';
import { sseService } from './SSEService';
import {
  IS_MAINNET,
  USDC_CONTRACT_ID,
  createHorizonServer,
  createSorobanServer,
} from '../config/stellar';

export class SorobanEventListener {
  private static MASTER_BASE_ADDRESS = process.env.TREASURY_ADDRESS || process.env.TREASURY_PUBLIC_KEY || "";

  private static lastLedger = 0;
  private static isPolling = false;

  public static async startListening() {
    if (!this.MASTER_BASE_ADDRESS) {
      console.error("❌ SorobanEventListener aborted: TREASURY_ADDRESS is missing.");
      return;
    }

    console.log(`📡 Starting Enterprise Soroban Event Listener (${IS_MAINNET ? 'MAINNET' : 'TESTNET'}) for: ${this.MASTER_BASE_ADDRESS}`);
    const server = createSorobanServer();

    try {
      const latestLedger = await server.getLatestLedger();
      this.lastLedger = latestLedger.sequence;
      console.log(`✅ Synced to Soroban ${IS_MAINNET ? 'Mainnet' : 'Testnet'} at Ledger: ${this.lastLedger}`);

      setInterval(() => this.pollEvents(), 5000);
    } catch (error) {
      console.error("❌ Failed to initialize Soroban listener. Ensure RPC is online.", error);
    }
  }

  private static async pollEvents() {
    if (this.isPolling) return;
    this.isPolling = true;

    const server = createSorobanServer();
    const horizon = createHorizonServer();

    let currentLedger = 0;

    try {
      const latestLedgerResponse = await server.getLatestLedger();
      currentLedger = latestLedgerResponse.sequence;

      if (currentLedger <= this.lastLedger) {
        this.isPolling = false;
        return;
      }

      const safeStartLedger = Math.max(this.lastLedger + 1, currentLedger - 17200);
      const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
      const masterAddressTopic = Address.fromString(this.MASTER_BASE_ADDRESS).toScVal().toXDR("base64");

      const events = await server.getEvents({
        startLedger: safeStartLedger,
        filters: [
          {
            type: "contract",
            contractIds: [USDC_CONTRACT_ID],
            topics: [
              [transferTopic, "*", masterAddressTopic, "*"],
              [transferTopic, "*", masterAddressTopic]
            ]
          }
        ],
        limit: 100
      });

      for (const event of events.events) {
        await this.processEvent(event, horizon);
      }

      if (events.events.length === 100) {
        const lastEventLedger = events.events[events.events.length - 1].ledger;
        this.lastLedger = lastEventLedger > safeStartLedger ? lastEventLedger - 1 : lastEventLedger;
      } else {
        this.lastLedger = currentLedger;
      }
    } catch (error: any) {
      const errorStr = String(error?.message || error || "");
      if (errorStr.includes('startLedger must be within the ledger range')) {
        if (currentLedger > 0) {
          this.lastLedger = Math.max(0, currentLedger - 1000);
        }
        return;
      }
      console.error("⚠️ Soroban polling error:", error);
    } finally {
      this.isPolling = false;
    }
  }

  private static async processEvent(event: rpc.Api.EventResponse, horizon: Horizon.Server) {
    try {
      if (event.topic.length < 3) return;

      const fromAddress = scValToNative(event.topic[1] as unknown as xdr.ScVal);
      const toAddress = scValToNative(event.topic[2] as unknown as xdr.ScVal);

      // 1. Check destination FIRST before touching Postgres
      if (toAddress !== this.MASTER_BASE_ADDRESS) return;

      // 2. Only query escrows when sender is a Soroban contract (C...)
      if (typeof fromAddress === "string" && fromAddress.startsWith("C")) {
        const isInternalVault = await db.select().from(escrows).where(eq(escrows.contractId, fromAddress)).limit(1);
        if (isInternalVault.length > 0) {
          console.log(`🛡️ Blocked Double-Credit: Ignoring internal Vault transfer from ${fromAddress}`);
          return;
        }
      }

      // 3. Support both plain i128 and Protocol 23 muxed { amount, to_muxed_id } event values
      const rawValue: any = scValToNative(event.value as unknown as xdr.ScVal);
      const amountInStroops = Number(
        rawValue && typeof rawValue === 'object' && 'amount' in rawValue
          ? rawValue.amount
          : rawValue
      );
      if (!Number.isFinite(amountInStroops) || amountInStroops <= 0) return;

      const amountUsdc = (amountInStroops / 10_000_000).toFixed(2);
      const txHash = event.txHash;

      let targetMuxedId: string | null =
        rawValue && typeof rawValue === 'object' && rawValue.to_muxed_id != null
          ? String(rawValue.to_muxed_id)
          : null;

      if (!targetMuxedId) {
        const txDetails = await horizon.transactions().transaction(txHash).call();
        if (txDetails.memo_type === "id") targetMuxedId = txDetails.memo || null;
      }

      if (!targetMuxedId) {
        console.log(`🏦 Unallocated Soroban deposit of ${amountUsdc} USDC received to Master Wallet. txHash: ${txHash}`);
        return;
      }

      const subAccountResult = await db.select().from(subAccounts).where(eq(subAccounts.muxedId, targetMuxedId));
      if (subAccountResult.length === 0) {
        console.warn(`⚠️ Received payment for unknown Sub-Account ID: ${targetMuxedId}. txHash: ${txHash}`);
        return;
      }

      const subAccount = subAccountResult[0];

      if (!event.id) {
        throw new Error(`CRITICAL: Soroban event missing unique ID. Cannot guarantee idempotency. txHash: ${txHash}`);
      }

      const existingTx = await db.select().from(transactions).where(eq(transactions.reference, event.id)).limit(1);
      if (existingTx.length > 0) {
        console.log(`🛡️ Pre-flight Lock: Soroban Event ${event.id} already processed. Skipping.`);
        return;
      }

      const txResult = await db.transaction(async (txDB) => {
        const insertedTx = await txDB.insert(transactions).values({
          userId: subAccount.parentId,
          subAccountId: subAccount.id,
          amount: amountUsdc,
          type: "deposit",
          reference: event.id,
          idempotencyKey: event.id,
          txHash: txHash,
          status: "completed",
          description: `On-Chain Direct USDC Deposit`,
        })
          .onConflictDoNothing({ target: transactions.reference })
          .returning();

        if (insertedTx.length === 0) {
          console.log(`🛡️ Idempotency Lock: Deposit ${event.id} already recorded. Bypassing balance update.`);
          return { wasInserted: false as const, absoluteNewBalance: null as string | null };
        }

        const [updatedSub] = await txDB.update(subAccounts)
          .set({ balance: sql`${subAccounts.balance} + ${amountUsdc}::numeric` })
          .where(eq(subAccounts.id, subAccount.id))
          .returning();

        return { wasInserted: true as const, absoluteNewBalance: updatedSub.balance };
      });

      if (!txResult.wasInserted) return;

      console.log(`✅ [SMART CONTRACT SYNC] Credited ${amountUsdc} USDC to Sub-Account: ${subAccount.name} (ID:${targetMuxedId})`);

      if (txResult.absoluteNewBalance) {
        sseService.emitToUser(subAccount.parentId, 'DEPOSIT_COMPLETED', {
          status: 'completed',
          amount: amountUsdc,
          fiatAmount: amountUsdc,
          accountId: subAccount.id,
          newBalance: txResult.absoluteNewBalance,
          transaction: {
            id: event.id,
            reference: event.id,
            type: 'deposit',
            amount: amountUsdc,
            status: 'completed',
            description: `On-Chain Direct USDC Deposit`
          }
        });
      }
    } catch (error: any) {
      if (error.code === '23505') return;
      console.error(`❌ Error processing Soroban event for tx ${event.txHash}:`, error);
    }
  }
}