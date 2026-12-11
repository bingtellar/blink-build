import { MuxedAccount } from '@stellar/stellar-sdk';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { subAccounts, transactions } from '../schema';
import { sseService } from './SSEService';
import { createHorizonServer } from '../config/stellar';

export class StellarDepositListener {
  private static MASTER_BASE_ADDRESS = process.env.TREASURY_PUBLIC_KEY || process.env.TREASURY_ADDRESS || "";

  public static startListening() {
    if (!this.MASTER_BASE_ADDRESS) {
      console.error("❌ StellarDepositListener aborted: TREASURY_PUBLIC_KEY / TREASURY_ADDRESS is missing.");
      return;
    }

    console.log(`📡 Starting Stellar Deposit Listener for: ${this.MASTER_BASE_ADDRESS}`);

    const server = createHorizonServer();
    const lastCursor = "now";

    server.payments()
      .forAccount(this.MASTER_BASE_ADDRESS)
      .cursor(lastCursor)
      .stream({
        onmessage: async (payment: any) => {
          try {
            await this.processIncomingPayment(payment);
          } catch (error) {
            console.error(`❌ Error processing payment ${payment.id}:`, error);
          }
        },
        onerror: () => {
          console.error("⚠️ Stellar stream error. Attempting to reconnect...");
        }
      });
  }

  private static async processIncomingPayment(payment: any) {
    if (payment.type !== "payment") return;
    if (payment.to !== this.MASTER_BASE_ADDRESS && !payment.to.startsWith('M')) return;

    const isNativeXLM = payment.asset_type === "native";
    if (!isNativeXLM) return;

    if (payment.from === this.MASTER_BASE_ADDRESS) {
      console.log(`🛡️ Blocked Double-Credit: Ignoring internal XLM transfer from Master Address`);
      return;
    }

    const amount = parseFloat(payment.amount);
    const txHash = payment.transaction_hash;
    let targetMuxedId: string | null = null;

    if (payment.to.startsWith('M')) {
      const muxed = MuxedAccount.fromAddress(payment.to, "1");
      targetMuxedId = muxed.id().toString();
    } else {
      const server = createHorizonServer();
      const txDetails = await server.transactions().transaction(txHash).call();
      if (txDetails.memo_type === "id") {
        targetMuxedId = txDetails.memo || null;
      }
    }

    if (!targetMuxedId) {
      console.log(`🏦 Unallocated deposit of ${amount} XLM received to Master Wallet.`);
      return;
    }

    const subAccountResult = await db.select().from(subAccounts).where(eq(subAccounts.muxedId, targetMuxedId));
    if (subAccountResult.length === 0) {
      console.warn(`⚠️ Received XLM payment for unknown Sub-Account ID: ${targetMuxedId}`);
      return;
    }

    const subAccount = subAccountResult[0];

    if (!payment.id) {
      throw new Error(`CRITICAL: Stellar payment missing unique ID. txHash: ${txHash}`);
    }

    try {
      await db.transaction(async (txDB) => {
        const insertedTx = await txDB.insert(transactions).values({
          userId: subAccount.parentId,
          subAccountId: subAccount.id,
          amount: amount.toString(),
          type: "deposit",
          reference: payment.id,
          txHash: txHash,
          status: "completed",
          description: `Deposit to ${subAccount.name}`,
        })
          .onConflictDoNothing({ target: transactions.reference })
          .returning();

        if (insertedTx.length === 0) {
          console.log(`🛡️ Idempotency Lock: Payment ${payment.id} already processed. Safely ignoring.`);
          return;
        }

        await txDB.update(subAccounts)
          .set({ balance: sql`${subAccounts.balance} + ${amount}::numeric` })
          .where(eq(subAccounts.id, subAccount.id));
      });

      console.log(`✅ [CLASSIC SYNC] Successfully credited ${amount} XLM to Sub-Account: ${subAccount.name} (ID: ${targetMuxedId})`);

      sseService.emitToUser(subAccount.parentId, 'DEPOSIT_COMPLETED', {
        status: 'completed',
        amount: amount.toString(),
        fiatAmount: amount.toString(),
        accountId: subAccount.id,
        transaction: {
          id: payment.id,
          reference: payment.id,
          type: 'deposit',
          amount: amount.toString(),
          status: 'completed',
          description: `Deposit to ${subAccount.name}`
        }
      });
    } catch (error: any) {
      if (error.code === '23505') return;
      console.error(`❌ Error processing Horizon payment for tx ${txHash}:`, error);
    }
  }
}