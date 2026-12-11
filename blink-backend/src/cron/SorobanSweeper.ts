/**
 * @file SorobanSweeper.ts
 * @description Background cron service for blockchain synchronization and ledger reconciliation.
 */

import crypto from 'crypto';
import { db } from '../db';
import { transactions, users, escrows, subAccounts } from '../schema';
import { logger } from '../logger';
import { eq, and, lt, sql } from 'drizzle-orm';
import { rpc, scValToNative, TransactionBuilder, Keypair, Contract, Address, Account, xdr } from '@stellar/stellar-sdk';
import { EmailService } from '../services/EmailService';
import { SorobanService } from '../services/SorobanService';
import { NotificationService } from '../services/NotificationService';
import { sseService } from '../services/SSEService';
import { NETWORK_PASSPHRASE, USDC_CONTRACT_ID, createSorobanServer } from '../config/stellar';

export class SorobanSweeper {
    private server: rpc.Server;
    private isRunning: boolean = false;
    private lastProcessedLedger: number | null = null;

    constructor() {
        this.server = createSorobanServer();
    }

    // ==========================================
    // ⚡ FAST REAL-TIME DEPOSIT LISTENER
    // ==========================================
    public async pollForDeposits() {
        if (this.isRunning) return; // Prevent overlapping 10-second polling cycles
        this.isRunning = true;

        let latestLedger = 0;

        try {
            const networkLatestLedgerRes = await this.server.getLatestLedger();
            latestLedger = networkLatestLedgerRes.sequence;

            if (this.lastProcessedLedger !== null && latestLedger <= this.lastProcessedLedger) {
                return;
            }

            // Load registered user wallets once per cycle to avoid per-event Postgres lookups
            const walletRows = await db
                .select({ walletAddress: users.walletAddress })
                .from(users);

            const knownUserWallets = new Set(
                walletRows
                    .map((r) => r.walletAddress)
                    .filter((w): w is string => Boolean(w))
            );

            if (knownUserWallets.size === 0) {
                this.lastProcessedLedger = latestLedger;
                return;
            }

            const startLedger = this.lastProcessedLedger !== null
                ? Math.max(this.lastProcessedLedger + 1, latestLedger - 200)
                : Math.max(1, latestLedger - 5);

            const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
            const filters: rpc.Api.EventFilter[] = [
                {
                    type: "contract",
                    contractIds: [USDC_CONTRACT_ID],
                    topics: [
                        [transferTopic, "*", "*", "*"],
                        [transferTopic, "*", "*"]
                    ]
                }
            ];

            let cursor: string | undefined;
            let pages = 0;
            const PAGE_LIMIT = 200;
            const MAX_PAGES = 15;
            let highestSeenLedger = startLedger;

            while (pages < MAX_PAGES) {
                const response = await this.server.getEvents(
                    cursor
                        ? { cursor, filters, limit: PAGE_LIMIT }
                        : { startLedger, filters, limit: PAGE_LIMIT }
                );

                const batch = response.events || [];
                for (const event of batch) {
                    if (event.ledger > highestSeenLedger) {
                        highestSeenLedger = event.ledger;
                    }
                    await this.processEvent(event, knownUserWallets);
                }

                pages++;
                if (batch.length < PAGE_LIMIT || !response.cursor) {
                    this.lastProcessedLedger = latestLedger;
                    break;
                }

                cursor = response.cursor;
                this.lastProcessedLedger = highestSeenLedger > startLedger
                    ? highestSeenLedger - 1
                    : highestSeenLedger;
            }

        } catch (error: any) {
            const errorStr = String(error?.message || error || "");
            if (errorStr.includes("startLedger must be within the ledger range") && latestLedger > 0) {
                this.lastProcessedLedger = Math.max(1, latestLedger - 50);
                return;
            }
            logger.error({ err: error.message || error }, "[Soroban Sweeper] RPC Node connection error during deposit polling.");
        } finally {
            this.isRunning = false;
        }
    }

    // ==========================================
    // ⚙️ THE MATURITY CRANK (Yield Harvester)
    // ==========================================
    public async runMaturityCrank() {
        try {
            const fourHoursFromNow = new Date(Date.now() + 4 * 60 * 60 * 1000);

            const maturingVaults = await db.select()
                .from(escrows)
                .where(
                    and(
                        eq(escrows.status, 'Active'),
                        eq(escrows.agreementType, 'Lock'),
                        lt(escrows.claimableAfter, fourHoursFromNow)
                    )
                )
                .limit(100); // 🛡️ OOM PROTECTION BATCHING

            if (maturingVaults.length === 0) return;

            logger.info(`[Maturity Crank] Found ${maturingVaults.length} vaults entering the 4-hour settlement window.`);

            for (const vault of maturingVaults) {
                if (!vault.contractId) continue;

                try {
                    await SorobanService.executeCrankTransaction(vault.contractId);
                    const maturedAt = new Date().toISOString();

                    await db.update(escrows)
                        .set({
                            status: 'Ready',
                            timeline: sql`timeline || ${JSON.stringify([{
                                state: "Ready",
                                timestamp: maturedAt,
                                metadata: { notes: "Yield harvested. Funds are fully liquid and ready for instant claim." }
                            }])}::jsonb`
                        })
                        .where(eq(escrows.id, vault.id));

                    logger.info(`[Maturity Crank] ✅ Vault ${vault.contractId} unwound successfully. DB Status updated to 'Ready'.`);

                } catch (e: any) {
                    const errorMsg = e.message || "";
                    if (errorMsg.includes("#5") || errorMsg.includes("TimeLockNotExpired")) {
                        logger.debug(`[Maturity Crank] Vault ${vault.contractId} rejected by VM (Network Time out of sync). Retrying next cycle.`);
                    } else if (errorMsg.includes("#8") || errorMsg.includes("VaultNotReady")) {
                        await db.update(escrows).set({ status: 'Ready' }).where(eq(escrows.id, vault.id));
                        logger.info(`[Maturity Crank] 🏥 Healed Vault ${vault.contractId} state. Already unwound on-chain.`);
                    } else {
                        logger.error({ err: e }, `[Maturity Crank] ❌ Failed to crank vault ${vault.contractId}`);
                    }
                }
            }
        } catch (error) {
            logger.error({ err: error }, "[Maturity Crank] Critical Error in Harvester Engine");
        }
    }

    // ==========================================
    // 🏥 ESCROW DEPLOYMENT HEALER
    // ==========================================
    public async reconcileStuckEscrows() {
        try {
            // 🌟 STRICT FIX: 20 minutes (Must be > Frontend TimeBounds)
            const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);

            const stuckEscrows = await db.select()
                .from(escrows)
                .where(
                    and(
                        eq(escrows.status, 'Pending'),
                        lt(escrows.createdAt, twentyMinutesAgo)
                    )
                )
                .limit(100); // 🛡️ OOM PROTECTION BATCHING

            if (stuckEscrows.length === 0) return;

            for (const escrow of stuckEscrows) {
                try {
                    const isSubAccount = !!escrow.subAccountId;
                    const targetAccountId = escrow.subAccountId || escrow.creatorId;
                    const refundAmount = escrow.amountLocked;
                    const sweeperTime = new Date().toISOString();

                    let isOnChain = false;

                    const txRecord = await db.select().from(transactions).where(eq(transactions.reference, escrow.claimId)).limit(1);

                    if (txRecord.length > 0 && txRecord[0].txHash) {
                        try {
                            const txStatus = await this.server.getTransaction(txRecord[0].txHash);
                            if (txStatus.status === "SUCCESS") isOnChain = true;
                        } catch {
                            isOnChain = false;
                        }
                    }

                    if (isOnChain) {
                        await db.transaction(async (tx) => {
                            await tx.update(escrows)
                                .set({
                                    status: 'Active',
                                    timeline: sql`timeline || ${JSON.stringify([{ state: "Active", timestamp: sweeperTime, metadata: { notes: "Recovered by Sweeper: Confirmed on-chain" } }])}::jsonb`
                                })
                                .where(eq(escrows.id, escrow.id));

                            await tx.update(transactions)
                                .set({ status: 'completed' })
                                .where(eq(transactions.reference, escrow.claimId));
                        });
                        logger.info(`[Soroban Sweeper] 🏥 Healed escrow ${escrow.claimId} -> Active`);

                    } else {
                        const refundAmountNum = parseFloat(refundAmount as string || "0");

                        await db.transaction(async (tx) => {
                            await tx.update(escrows)
                                .set({
                                    status: 'Failed',
                                    timeline: sql`timeline || ${JSON.stringify([{ state: "Failed", timestamp: sweeperTime, metadata: { notes: "Sweeper timeout: Deemed failed, funds securely refunded" } }])}::jsonb`
                                })
                                .where(eq(escrows.id, escrow.id));

                            // 🛡️ STRICT NUMERIC ROLLBACK FIX: Prevent Reverse Phantom Multiplier
                            if (isSubAccount) {
                                await tx.update(subAccounts).set({ balance: sql`CAST(${subAccounts.balance} AS NUMERIC) + ${refundAmountNum}` }).where(eq(subAccounts.id, targetAccountId));
                            } else {
                                await tx.update(users).set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${refundAmountNum}` }).where(eq(users.id, targetAccountId));
                            }

                            if (escrow.batchId) {
                                await tx.insert(transactions).values({
                                    userId: targetAccountId,
                                    type: "deposit",
                                    amount: refundAmountNum.toString(),
                                    status: "completed",
                                    reference: `REFUND-TIMEOUT-${escrow.claimId}`,
                                    description: `Batch Timeout Refund (${escrow.recipientEmail})`,
                                    note: `Automated sweeper refund for failed bulk deployment.`
                                });
                            } else {
                                await tx.update(transactions)
                                    .set({ status: 'failed' })
                                    .where(eq(transactions.reference, escrow.claimId));
                            }
                        });
                        logger.info(`[Soroban Sweeper] ♻️ Auto-refunded ${refundAmount} USDC for failed escrow ${escrow.claimId}`);
                    }
                } catch (innerError) {
                    logger.error({ err: innerError }, `[Soroban Sweeper] Failed to reconcile escrow ${escrow.claimId}`);
                }
            }
        } catch (error) {
            logger.error({ err: error }, "[Soroban Sweeper] Critical Error in Escrow Reconciliation");
        }
    }

    // ==========================================
    // 🔓 STALLED WITHDRAWAL HEALER
    // ==========================================
    public async reconcileStuckWithdrawals() {
        try {
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

            const stuckWithdrawals = await db.select()
                .from(escrows)
                .where(
                    and(
                        eq(escrows.status, 'claim_processing'),
                        lt(escrows.lockedAt, fiveMinutesAgo)
                    )
                )
                .limit(100); // 🛡️ OOM PROTECTION BATCHING

            if (stuckWithdrawals.length === 0) return;

            logger.info(`[Soroban Sweeper] Found ${stuckWithdrawals.length} stalled withdrawals. Checking on-chain states...`);

            for (const escrow of stuckWithdrawals) {
                try {
                    let isVaultEmpty = false;

                    if (escrow.contractId && escrow.contractId.startsWith("C") && !escrow.contractId.includes("MOCK")) {
                        try {
                            const secret = process.env.SPONSOR_SECRET_KEY || process.env.TREASURY_SECRET || process.env.PLATFORM_FUNDING_SECRET;
                            const simPublicKey = secret
                                ? Keypair.fromSecret(secret).publicKey()
                                : "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
                            const simAccount = new Account(simPublicKey, "0");
                            const usdc = new Contract(USDC_CONTRACT_ID);

                            const usdcTx = new TransactionBuilder(simAccount, { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
                                .addOperation(usdc.call("balance", Address.fromString(escrow.contractId).toScVal()))
                                .setTimeout(30)
                                .build();

                            const simResult = await this.server.simulateTransaction(usdcTx);
                            if (!rpc.Api.isSimulationSuccess(simResult) || !simResult.result) {
                                logger.warn(`[Soroban Sweeper] USDC balance simulation failed for ${escrow.contractId}. Skipping...`);
                                continue;
                            }

                            const rawUsdcBalance = BigInt(scValToNative(simResult.result.retval));
                            let rawShareBalance = BigInt(0);

                            const defindexAddr = process.env.DEFINDEX_VAULT_ADDRESS;
                            if (defindexAddr) {
                                const defindexVault = new Contract(defindexAddr);
                                const shareTx = new TransactionBuilder(simAccount, { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
                                    .addOperation(defindexVault.call("balance", Address.fromString(escrow.contractId).toScVal()))
                                    .setTimeout(30)
                                    .build();

                                const shareSim = await this.server.simulateTransaction(shareTx);
                                if (!rpc.Api.isSimulationSuccess(shareSim) || !shareSim.result) {
                                    logger.warn(`[Soroban Sweeper] DeFindex share simulation failed for ${escrow.contractId}. Skipping...`);
                                    continue;
                                }
                                rawShareBalance = BigInt(scValToNative(shareSim.result.retval));
                            }

                            if (rawUsdcBalance === BigInt(0) && rawShareBalance === BigInt(0)) {
                                isVaultEmpty = true;
                            }
                        } catch {
                            logger.warn(`[Soroban Sweeper] Could not verify vault balance for ${escrow.contractId}. Skipping...`);
                            continue;
                        }
                    }

                    if (isVaultEmpty) {
                        const payoutAmount = parseFloat(escrow.amountLocked as string || "0");
                        const sweeperTime = new Date().toISOString();

                        await db.transaction(async (tx) => {
                            await tx.update(escrows)
                                .set({
                                    status: 'claim_completed',
                                    timeline: sql`timeline || ${JSON.stringify([{ state: "claim_completed", timestamp: sweeperTime, metadata: { notes: "Recovered by Sweeper: Withdrawal confirmed on-chain" } }])}::jsonb`
                                })
                                .where(eq(escrows.id, escrow.id));

                            await tx.update(transactions)
                                .set({ status: 'completed' })
                                .where(eq(transactions.reference, escrow.claimId));

                            if (escrow.isInternal && escrow.targetUserId) {
                                await tx.update(transactions)
                                    .set({ status: 'completed' })
                                    .where(eq(transactions.reference, `${escrow.claimId}_incoming`));

                                await tx.insert(transactions).values({
                                    userId: escrow.targetUserId as string,
                                    type: 'deposit',
                                    amount: payoutAmount.toString(),
                                    reference: `${escrow.claimId}_sweeper_settlement`,
                                    status: 'completed',
                                    description: `Escrow Claim Deposit`,
                                    note: `Liquid deposit from claimed escrow payment (${escrow.claimId}). Recovered automatically by Network Sweeper.`
                                });

                                // 🛡️ STRICT NUMERIC CAST FIX: Prevent Reverse Phantom Multiplier
                                await tx.update(users)
                                    .set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${payoutAmount}` })
                                    .where(eq(users.id, escrow.targetUserId as string));
                            }
                        });
                        logger.info(`[Soroban Sweeper] 🏥 Healed stuck withdrawal ${escrow.claimId} -> claim_completed (Ledger Synced)`);
                    } else {
                        await db.update(escrows)
                            .set({
                                status: 'Active',
                                lockedAt: null as any,
                                timeline: sql`timeline || ${JSON.stringify([{ state: "Active", timestamp: new Date().toISOString(), metadata: { notes: "Sweeper unlocked stalled withdrawal attempt. Ready to retry." } }])}::jsonb`
                            })
                            .where(eq(escrows.id, escrow.id));
                        logger.info(`[Soroban Sweeper] 🔓 Unlocked stalled withdrawal ${escrow.claimId} -> Active`);
                    }
                } catch (innerErr) {
                    logger.error({ err: innerErr }, `[Soroban Sweeper] Failed to reconcile withdrawal ${escrow.claimId}`);
                }
            }
        } catch (error) {
            logger.error({ err: error }, "[Soroban Sweeper] Critical Error in Withdrawal Reconciliation");
        }
    }

    // ==========================================
    // 🛡️ DIRECT TRANSACTION HEALER (Server Crash Recovery)
    // Heals withdrawals that crashed the server before the DB committed
    // ==========================================
    public async reconcileStuckTransactions() {
        try {
            const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);

            const stuckTxs = await db.select()
                .from(transactions)
                .where(
                    and(
                        eq(transactions.status, 'processing'),
                        eq(transactions.type, 'withdrawal'),
                        lt(transactions.createdAt, fifteenMinutesAgo)
                    )
                )
                .limit(100); // 🛡️ OOM PROTECTION BATCHING

            if (stuckTxs.length === 0) return;

            for (const tx of stuckTxs) {
                try {
                    let isOnChain = false;
                    if (tx.txHash && tx.txHash !== "processing...") {
                        try {
                            const txStatus = await this.server.getTransaction(tx.txHash);
                            if (txStatus.status === "SUCCESS") isOnChain = true;
                        } catch {
                            isOnChain = false;
                        }
                    }

                    if (!isOnChain) {
                        // ♻️ Safe Rollback: Network never confirmed it. Server likely died beforehand.
                        const refundAmountNum = parseFloat(tx.amount || "0");
                        await db.transaction(async (txDB) => {
                            await txDB.update(transactions).set({ status: 'failed', description: 'Server timeout before broadcast. Refunded.' }).where(eq(transactions.id, tx.id));
                            await txDB.update(users).set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${refundAmountNum}` }).where(eq(users.id, tx.userId));
                        });
                        logger.info(`[Soroban Sweeper] ♻️ Auto-refunded ${refundAmountNum} USDC for crashed transaction ${tx.reference}`);
                    } else {
                        // 🛑 Danger: Network accepted it, but Fiat API status is unknown (Schrödinger's State). Freeze it.
                        await db.update(transactions).set({ status: 'locked', trackingState: 'manual_intervention_required' }).where(eq(transactions.id, tx.id));
                        logger.warn(`[Soroban Sweeper] 🛑 Froze orphaned transaction ${tx.reference}. Alerted Admin.`);

                        try {
                            await NotificationService.alertAdmin('fiat_alert', 'CRITICAL: Orphaned Withdrawal', `Tx ${tx.reference} executed on-chain but dropped locally. Requires manual reconciliation!`);
                        } catch {}
                    }
                } catch (innerErr) {
                    logger.error({ err: innerErr }, `[Soroban Sweeper] Failed to reconcile transaction ${tx.reference}`);
                }
            }
        } catch (error) {
            logger.error({ err: error }, "[Soroban Sweeper] Critical Error in Transaction Reconciliation");
        }
    }

    // ==========================================
    // BLOCKCHAIN DEPOSIT SWEEPER (Listener)
    // ==========================================
    private async processEvent(event: rpc.Api.EventResponse, knownUserWallets: Set<string>) {
        try {
            const topics = event.topic;
            if (!topics || topics.length < 3) return;

            const eventType = scValToNative(topics[0]);
            if (eventType !== "transfer") return;

            const fromAddress = scValToNative(topics[1]);
            const toAddress = scValToNative(topics[2]);

            // 1. In-memory check first: 0 Postgres queries for unrelated Mainnet transfers
            if (typeof toAddress !== "string" || !knownUserWallets.has(toAddress)) return;

            // 2. Skip protocol treasury transfers (already credited by WebhookController / FiatController)
            if (process.env.TREASURY_ADDRESS && fromAddress === process.env.TREASURY_ADDRESS) return;

            // 3. Support both plain i128 and Protocol 23 muxed { amount, to_muxed_id } payloads
            const rawValue: any = scValToNative(event.value);
            const stroopsAmount = rawValue && typeof rawValue === "object" && "amount" in rawValue
                ? rawValue.amount
                : rawValue;
            const parsedAmount = Number(stroopsAmount) / 10_000_000;

            if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) return;

            // 4. Only query escrows when sender is a Soroban contract (C...)
            if (typeof fromAddress === "string" && fromAddress.startsWith("C")) {
                const isInternalVault = await db.select().from(escrows).where(eq(escrows.contractId, fromAddress)).limit(1);
                if (isInternalVault.length > 0) return;
            }

            try {
                const userRecord = await db.select().from(users).where(eq(users.walletAddress, toAddress)).limit(1);
                if (userRecord.length === 0) return;
                const user = userRecord[0];

                const existingTx = await db.select().from(transactions).where(eq(transactions.txHash, event.txHash)).limit(1);
                if (existingTx.length > 0) return;

                logger.info(`[Soroban Sweeper] Valid USDC transfer found! Hash: ${event.txHash}. Crediting $${parsedAmount} to User: ${user.id}`);

                const uniqueReference = event.id
                    ? `ONCHAIN-${event.id}`
                    : `ONCHAIN-${event.txHash || crypto.randomBytes(4).toString('hex').toUpperCase()}`;

                const creditResult = await db.transaction(async (txDB) => {
                    const insertedTx = await txDB.insert(transactions).values({
                        userId: user.id,
                        type: "deposit",
                        amount: parsedAmount.toString(),
                        status: "completed",
                        trackingState: "settled",
                        description: "On-Chain Direct USDC Deposit",
                        reference: uniqueReference,
                        network: "crypto_transfer",
                        fiatAmount: parsedAmount.toString(),
                        fiatCurrency: "USDC",
                        exchangeRate: "1.00",
                        txHash: event.txHash,
                        note: JSON.stringify({
                            blockchainSourceWallet: fromAddress,
                            ledgerSequence: event.ledger,
                            closedAt: event.ledgerClosedAt
                        })
                    })
                        .onConflictDoNothing({ target: transactions.reference })
                        .returning();

                    if (insertedTx.length === 0) {
                        return { wasInserted: false as const, absoluteNewBalance: null as string | null };
                    }

                    // 🛡️ ATOMIC DEPOSIT FIX: Execute addition and RETURN the absolute new balance
                    const [updatedUser] = await txDB.update(users)
                        .set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${parsedAmount}` })
                        .where(eq(users.id, user.id))
                        .returning();

                    return { wasInserted: true as const, absoluteNewBalance: updatedUser.balance };
                });

                if (!creditResult.wasInserted) return;

                logger.info(`[Soroban Sweeper] Successfully credited vault state for User ${user.id} with $${parsedAmount} USDC.`);

                if (user.email) {
                    const transactionDate = new Date().toLocaleString('en-US', {
                        timeZone: user.timezone || 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
                    });

                    EmailService.sendDepositSuccess(
                        user.email,
                        `${parsedAmount} USDC`,
                        uniqueReference,
                        transactionDate
                    ).then(() => {
                        logger.info(`[Soroban Sweeper] Deposit confirmation email sent to ${user.email}`);
                    }).catch((emailErr) => {
                        logger.error({ err: emailErr }, "[Soroban Sweeper] Failed to send email via Resend, but DB was updated.");
                    });
                }

                // Broadcast absolute balance state to frontend SSE stream
                sseService.emitToUser(user.id, 'DEPOSIT_COMPLETED', {
                    status: 'completed',
                    amount: parsedAmount.toString(),
                    fiatAmount: parsedAmount.toString(),
                    accountId: user.id,
                    newBalance: creditResult.absoluteNewBalance,
                    transaction: {
                        id: uniqueReference,
                        reference: uniqueReference,
                        type: 'deposit',
                        amount: parsedAmount.toString(),
                        status: 'completed',
                        description: "On-Chain Direct USDC Deposit"
                    }
                });

            } catch {
                logger.warn(`[Soroban Sweeper] Database timeout/cold-start while processing hash ${event.txHash}. Will retry next cycle.`);
                return;
            }

        } catch (parseError: any) {
            logger.error({ err: parseError.message, txHash: event.txHash }, "[Soroban Sweeper] Error parsing XDR from ledger event.");
        }
    }
}