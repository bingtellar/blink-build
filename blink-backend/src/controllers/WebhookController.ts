import { Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../db'; 
import { transactions, users, escrows } from '../schema';
import { logger } from '../logger';
import { eq, or, sql, desc } from 'drizzle-orm';
import { NotificationService } from '../services/NotificationService';
import { sseService } from '../services/SSEService';
import { EmailService } from '../services/EmailService'; 
import { rpc, TransactionBuilder, Keypair, Contract, Address, nativeToScVal } from '@stellar/stellar-sdk'; 

// Import the shared helpers from your FiatController
import { getStellarConfig, executeOnChainRefund } from './FiatController';

export const WebhookController = {

    handleWebhook: async (req: Request, res: Response) => {
        try {
            const signatureHeader = req.headers['x-basecor-signature'] as string;
            const webhookSecret = process.env.BINGTELLAR_WEBHOOK_SECRET;

            logger.info(`[Webhook] 📥 Incoming Request to /webhook/bingtellar...`);

            if (!signatureHeader || !webhookSecret) {
                logger.error(`[Webhook] 🚨 Missing Signature or Secret in ENV.`);
                return res.status(401).send("Unauthorized");
            }

            const rawBodyBuffer = (req as any).rawBody;
            if (!rawBodyBuffer) {
                logger.error(`[Webhook] 🚨 Missing req.rawBody! Express JSON parser must be configured with a verify buffer function.`);
                return res.status(400).send("Missing raw payload buffer");
            }
        
            const payloadStr = rawBodyBuffer.toString('utf8');
            let isValid = false;
        
            if (signatureHeader.includes('v1=')) {
                const parts = signatureHeader.split(',');
                const timestampPart = parts.find(p => p.startsWith('t='));
                const timestamp = timestampPart ? timestampPart.split('=')[1] : '';
                const v1Signatures = parts.filter(p => p.startsWith('v1=')).map(p => p.split('=')[1]);

                const signaturePayload = `${timestamp}.${payloadStr}`;
                const expectedSig = crypto.createHmac('sha256', webhookSecret).update(signaturePayload).digest('hex');

                isValid = v1Signatures.some(sig => {
                    try {
                        const sigBuf = Buffer.from(sig, 'hex');
                        const expBuf = Buffer.from(expectedSig, 'hex');
                        return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
                    } catch {
                        return false;
                    }
                });
            } else {
                const expectedSig = crypto.createHmac('sha256', webhookSecret).update(payloadStr).digest('hex');
                try {
                    const sigBuf = Buffer.from(signatureHeader, 'hex');
                    const expBuf = Buffer.from(expectedSig, 'hex');
                    isValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
                } catch {
                    isValid = false;
                }
            }

            if (!isValid) {
                logger.error(`[Webhook] 🚨 Invalid Signature. HMAC verification failed.`);
                return res.status(401).send("Invalid signature");
            }

            // ====================================================================
            // OMNI-MATCH IDENTIFIER EXTRACTION
            // ====================================================================
            const { event, eventType, data } = req.body;
            const activeEvent = event || eventType;
            const normalizedEvent = String(activeEvent || '').toLowerCase().trim();
        
            // 1. Extract raw values (supports camelCase & snake_case Basecor payloads)
            const incomingRefRaw = req.body.reference || data?.reference;
            const incomingOrderIdRaw =
                data?.orderId || req.body.orderId ||
                data?.order_id || req.body.order_id ||
                data?.id || req.body.partnerId;
            const incomingTxHash =
                req.body.txHash || data?.txHash ||
                req.body.tx_hash || data?.tx_hash ||
                req.body.crypto_leg?.tx_hash || data?.crypto_leg?.tx_hash;

            // 2. Strip "auto_" prefix
            const incomingRef = typeof incomingRefRaw === 'string' ? incomingRefRaw.replace(/^auto_/, '') : incomingRefRaw;
            const incomingOrderId = typeof incomingOrderIdRaw === 'string' ? incomingOrderIdRaw.replace(/^auto_/, '') : incomingOrderIdRaw;

            logger.info(`[Webhook] 🔍 Extracted Identifiers -> Event: ${normalizedEvent} | Ref: ${incomingRef} | OrderID: ${incomingOrderId} | TxHash: ${incomingTxHash || 'none'}`);

            if ((incomingRef && String(incomingRef).startsWith('BTO-TEST')) || (incomingOrderId && String(incomingOrderId).startsWith('BTO-TEST'))) {
                logger.info("✅ Received simulated Bingtellar webhook.");
                return res.status(200).json({ success: true, message: "Test webhook received and verified!" });
            }

            if (!incomingRef && !incomingOrderId) {
                logger.warn(`[Webhook] ⚠️ No valid identifier found in payload. Safely ignored.`);
                return res.status(200).send("No identifier, ignoring.");
            }

            // ====================================================================
            // BULLETPROOF HYBRID LOOKUP (TRANSACTIONS & ESCROWS)
            // ====================================================================
            let txRecord = null;

            const directConditions = [];
            if (incomingRef) directConditions.push(eq(transactions.reference, String(incomingRef)));
            if (incomingOrderId) directConditions.push(eq(transactions.reference, String(incomingOrderId)));
            if (incomingTxHash) directConditions.push(eq(transactions.txHash, String(incomingTxHash)));

            const directMatch = directConditions.length > 0
                ? await db.select().from(transactions).where(or(...directConditions)).limit(1)
                : [];

            if (directMatch.length > 0) {
                txRecord = directMatch[0];
            } else {
                const recentTxs = await db.select().from(transactions).orderBy(desc(transactions.createdAt)).limit(100);
                txRecord = recentTxs.find((t) => {
                    if (incomingRef && t.reference === incomingRef) return true;
                    if (incomingOrderId && (t.reference === incomingOrderId || t.id === incomingOrderId)) return true;
                    try {
                        const meta = typeof t.metadata === 'string' ? JSON.parse(t.metadata) : t.metadata;
                        if (meta) {
                            const storedOrderId = meta.bingtellarOrderId || meta.orderId;
                            const storedBasecorRef = meta.basecorReference;
                            if (incomingOrderId && storedOrderId === incomingOrderId) return true;
                            if (incomingRef && (storedOrderId === incomingRef || storedBasecorRef === incomingRef)) return true;
                        }
                    } catch (e) {}
                    return false;
                }) || null;
            }

            // THE BATCH FIAT ESCROW FALLBACK (The Exploit Fix)
            let escrowRecord = null;
            if (!txRecord) {
                const escrowConditions = [];
                if (incomingRef) escrowConditions.push(eq(escrows.claimId, String(incomingRef)));
                if (incomingOrderId) escrowConditions.push(eq(escrows.claimId, String(incomingOrderId)));
                if (incomingTxHash) escrowConditions.push(eq(escrows.claimHash, String(incomingTxHash)));

                if (escrowConditions.length > 0) {
                    const escrowMatch = await db.select().from(escrows).where(or(...escrowConditions)).limit(1);
                    if (escrowMatch.length > 0) escrowRecord = escrowMatch[0];
                }
            }

            if (!txRecord && !escrowRecord) {
                logger.warn(`[Webhook] ⚠️ Transaction/Escrow not found in DB for Ref: "${incomingRef}" or OrderID: "${incomingOrderId}". Safely acknowledged.`);
                return res.status(200).send("Record not found, ignoring.");
            }

            // ==========================================
            // 🚦 ROUTER A: FIAT DELIVERED FOR BATCH ESCROW
            // ==========================================
            if (escrowRecord) {
                logger.info(`[Webhook] 🎯 Matched Webhook to Escrow Record: ${escrowRecord.id} (Claim: ${escrowRecord.claimId})`);

                if (escrowRecord.status === 'claim_completed' || escrowRecord.status === 'failed') {
                    logger.info(`[Webhook] ⏭️ Escrow ${escrowRecord.claimId} already finalized (${escrowRecord.status}). Ignoring.`);
                    return res.status(200).send("Escrow already finalized.");
                }

                if (normalizedEvent === 'withdrawal.successful' || normalizedEvent === 'payout_completed' || normalizedEvent === 'payout.completed' || normalizedEvent === 'payout.successful') {
                    const deliveredAt = new Date();
                    const newEvent = [{
                        state: 'fiat_delivered',
                        timestamp: deliveredAt.toISOString(),
                        metadata: { notes: "Fiat successfully delivered to recipient's bank." }
                    }];

                    await db.update(escrows).set({
                        status: 'claim_completed',
                        claimedAt: deliveredAt,
                        timeline: sql`timeline || ${JSON.stringify(newEvent)}::jsonb`
                    }).where(eq(escrows.id, escrowRecord.id));

                    sseService.emitToUser(escrowRecord.creatorId, 'escrow_updated', {
                        claimId: escrowRecord.claimId,
                        status: 'claim_completed',
                        action: 'funds_claimed'
                    });

                    // Real-time batch finalizer!
                    if (escrowRecord.batchId) {
                        const batchSiblings = await db.select({ status: escrows.status }).from(escrows).where(eq(escrows.batchId, escrowRecord.batchId));
                        const allCompleted = batchSiblings.every(s => ['claim_completed', 'claimed', 'refunded', 'claim_canceled', 'cancelled', 'failed', 'expired'].includes((s.status || '').toLowerCase()));
                        if (allCompleted) {
                            await db.update(transactions).set({ status: 'completed', updatedAt: new Date() }).where(eq(transactions.reference, escrowRecord.batchId));
                        }
                    }
                } else if (normalizedEvent.includes('failed') || normalizedEvent.includes('rejected')) {
                    const refundReason = data?.reason || data?.failureReason || "Bank Network Rejection";
                    const failEvent = [{
                        state: 'fiat_failed',
                        timestamp: new Date().toISOString(),
                        metadata: { notes: `Fiat payout failed: ${refundReason}` }
                    }];
                    await db.update(escrows).set({
                        status: 'failed',
                        timeline: sql`timeline || ${JSON.stringify(failEvent)}::jsonb`
                    }).where(eq(escrows.id, escrowRecord.id));

                    sseService.emitToUser(escrowRecord.creatorId, 'escrow_updated', {
                        claimId: escrowRecord.claimId,
                        status: 'failed',
                        action: 'payout_failed'
                    });
                }

                return res.status(200).send("Webhook successfully processed for Escrow.");
            }

            // ==========================================
            // 🚦 ROUTER B: STANDARD TRANSACTION
            // ==========================================
            
            // 🛡️ TS COMPILER FIX: Explicitly prove to TypeScript that txRecord cannot be null here
            if (!txRecord) {
                logger.error(`[Webhook] 🚨 Critical state resolution failure.`);
                return res.status(500).send("State resolution failed.");
            }

            logger.info(`[Webhook] 🎯 Matched Webhook to Database Transaction: ${txRecord.id} (Ref: ${txRecord.reference})`);
        
            const tx = txRecord;
            const userRecord = await db.select().from(users).where(eq(users.id, tx.userId)).limit(1);
            const user = userRecord[0];

            if (tx.status === 'completed' || tx.status === 'failed') {
                logger.info(`[Webhook] ⏭️ Transaction ${tx.id} already finalized (${tx.status}). Ignoring.`);
                return res.status(200).send("Transaction already finalized.");
            }

            // ==========================================
            // 🚦 THE UNIFIED EVENT ROUTER
            // ==========================================
            if (
                normalizedEvent === 'withdrawal.successful' ||
                normalizedEvent === 'payout_completed' ||
                normalizedEvent === 'payout.completed' ||
                normalizedEvent === 'payout.successful' ||
                normalizedEvent === 'ledger.outbound'
            ) {
                logger.info(`[Webhook] ✅ Executing SUCCESS database update for ${tx.reference}...`);

                const meta: any = typeof tx.metadata === 'string' ? JSON.parse(tx.metadata) : (tx.metadata || {});
                const fiatLeg = req.body.fiat_leg || data?.fiat_leg || data?.fiat || {};
                const rates = req.body.rates || data?.rates || {};

                const executionRate = rates.execution_exchange_rate || data?.exchangeRate || tx.exchangeRate;
                const netFiatAmount = fiatLeg.amount || req.body.fiatAmount || data?.fiatAmount || data?.fiat_paid || tx.fiatAmount;
                const railFee = fiatLeg.rail_fee ?? (tx.railFee ? Number(tx.railFee) : 50.00);
                const principalUsdc = Number(meta.exactUsdcOutput || tx.amount);
                const grossFiatAmount = fiatLeg.gross_amount || (principalUsdc * Number(executionRate));
                const deliveredAt = new Date();

                await db.update(transactions).set({
                    status: 'completed',
                    trackingState: 'delivered',
                    fiatAmount: String(netFiatAmount),
                    railFee: String(railFee),
                    exchangeRate: String(executionRate),
                    metadata: {
                        ...meta,
                        grossFiatAmount: String(grossFiatAmount),
                        railFee: String(railFee),
                        deliveryProvider: fiatLeg.delivery_provider || data?.providerReference || 'PALMPAY_API'
                    }
                }).where(eq(transactions.id, tx.id));

                // Finalize linked solo fiat escrow now that Basecor confirmed bank delivery
                if (tx.type === 'payment' && tx.reference) {
                    const deliveredEvent = [{
                        state: 'fiat_delivered',
                        timestamp: deliveredAt.toISOString(),
                        metadata: { notes: `Fiat (${tx.fiatCurrency || ''} ${netFiatAmount}) delivered to recipient bank.` }
                    }];

                    await db.update(escrows).set({
                        status: 'claim_completed',
                        claimedAt: deliveredAt,
                        timeline: sql`timeline || ${JSON.stringify(deliveredEvent)}::jsonb`
                    }).where(eq(escrows.claimId, tx.reference));

                    sseService.emitToUser(tx.userId, 'escrow_updated', {
                        claimId: tx.reference,
                        status: 'claim_completed',
                        action: 'funds_claimed'
                    });
                }

                logger.info(`[Webhook] 📡 Emitting SSE TRANSACTION_SETTLED to User: ${tx.userId}`);
                sseService.emitToUser(tx.userId, 'TRANSACTION_SETTLED', {
                    id: tx.id,
                    reference: tx.reference,
                    status: 'completed',
                    trackingState: 'delivered',
                    amount: tx.amount,
                    fiatAmount: netFiatAmount,
                    fiatCurrency: tx.fiatCurrency,
                    grossFiatAmount: grossFiatAmount,
                    railFee: railFee,
                    exchangeRate: executionRate
                });

                await NotificationService.alertAdmin(
                    'fiat_alert',
                    tx.type === 'payment' ? 'Escrow Fiat Payout Delivered' : 'Withdrawal Delivered',
                    `${tx.type === 'payment' ? 'Escrow payout' : 'Withdrawal'} of $${principalUsdc.toFixed(2)} (Net: ${tx.fiatCurrency} ${netFiatAmount}, Rail Fee: ${railFee}) for ${user?.email || tx.userId} was successfully delivered to bank.`
                );

                const guestRecipientEmail = meta.recipientDetails?.email;

                if (guestRecipientEmail) {
                    try {
                        await EmailService.sendClaimPayoutSuccess(
                            guestRecipientEmail,
                            `${tx.fiatCurrency} ${Number(netFiatAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}`, 
                            tx.reference || 'N/A'
                        );
                        logger.info(`[Webhook] ✉️ Claim payout receipt emailed to Recipient: ${guestRecipientEmail}`);
                        
                        if (user?.email) {
                            await EmailService.sendSenderClaimNotification(user.email, tx.reference || 'N/A');
                        }
                    } catch (emailErr: any) {
                        logger.error(`[Webhook] ⚠️ Failed to send claim receipt to ${guestRecipientEmail}: ${emailErr.message}`);
                    }
                } else if (user?.email) {
                    try {
                        await EmailService.sendWithdrawalSuccess(
                            user.email as string,
                            Number(tx.amount).toLocaleString(undefined, { minimumFractionDigits: 2 }), 
                            `${tx.fiatCurrency} ${Number(netFiatAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}`, 
                            tx.reference || 'N/A',
                            new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
                        );
                        logger.info(`[Webhook] ✉️ Standard withdrawal receipt emailed to User: ${user.email}`);
                    } catch (emailErr: any) {
                        logger.error(`[Webhook] ⚠️ Failed to send withdrawal receipt email to ${user.email}: ${emailErr.message}`);
                    }
                }
          
            } else if (
                normalizedEvent === 'withdrawal.failed' ||
                normalizedEvent === 'payout_failed' ||
                normalizedEvent === 'payout.failed' ||
                normalizedEvent === 'payout.rejected'
            ) {
                logger.warn(`[Webhook] ❌ Executing FAILURE database update for ${tx.reference}...`);

                const meta: any = typeof tx.metadata === 'string' ? JSON.parse(tx.metadata) : (tx.metadata || {});
                const refundReason = data?.reason || data?.failureReason || "Bank Network Rejection (Async)";
                const isEscrowPayout = tx.type === 'payment';

                if (isEscrowPayout) {
                    const failEvent = [{
                        state: 'fiat_failed',
                        timestamp: new Date().toISOString(),
                        metadata: { notes: `Bank payout failed (${refundReason}). Order: ${meta.bingtellarOrderId || incomingOrderId || 'unknown'}` }
                    }];

                    if (tx.reference) {
                        await db.update(escrows).set({
                            status: 'failed',
                            timeline: sql`timeline || ${JSON.stringify(failEvent)}::jsonb`
                        }).where(eq(escrows.claimId, tx.reference));

                        sseService.emitToUser(tx.userId, 'escrow_updated', {
                            claimId: tx.reference,
                            status: 'failed',
                            action: 'payout_failed'
                        });
                    }

                    await db.update(transactions).set({
                        status: 'failed',
                        trackingState: 'fiat_failed',
                        note: JSON.stringify({
                            originalTx: tx.txHash,
                            bingtellarOrderId: meta.bingtellarOrderId || incomingOrderId,
                            principalUsdc: meta.exactUsdcOutput || tx.amount,
                            reason: refundReason
                        })
                    }).where(eq(transactions.id, tx.id));

                    sseService.emitToUser(tx.userId, 'TRANSACTION_SETTLED', {
                        id: tx.id,
                        reference: tx.reference,
                        status: 'failed',
                        trackingState: 'fiat_failed'
                    });

                    await NotificationService.alertAdmin(
                        'fiat_alert',
                        'Escrow Fiat Payout Failed — Action Required',
                        `Escrow ${tx.reference} ($${Number(meta.exactUsdcOutput || tx.amount).toFixed(2)} USDC, Basecor Order: ${meta.bingtellarOrderId || incomingOrderId}) failed at bank: ${refundReason}. Reconcile with Basecor liquidity wallet.`
                    );
                } else {
                    const refundHash = user?.walletAddress
                        ? await executeOnChainRefund(user.walletAddress, Number(tx.amount), refundReason)
                        : null;

                    await db.update(transactions).set({
                        status: 'failed',
                        trackingState: 'refunded',
                        note: JSON.stringify({ originalTx: tx.txHash, refundTx: refundHash, reason: refundReason })
                    }).where(eq(transactions.id, tx.id));

                    sseService.emitToUser(tx.userId, 'TRANSACTION_SETTLED', {
                        id: tx.id,
                        reference: tx.reference,
                        status: 'failed',
                        trackingState: 'refunded'
                    });

                    await NotificationService.alertAdmin(
                        'fiat_alert',
                        'Withdrawal Failed & Refunded',
                        `Withdrawal for ${user?.email || tx.userId} ($${Number(tx.amount).toFixed(2)}) failed at bank. User auto-refunded.`
                    );
                }

            } else if (
                normalizedEvent === 'deposit.successful' ||
                normalizedEvent === 'payin.completed' ||
                normalizedEvent === 'onramp.completed'
            ) {
                // 🛡️ IDEMPOTENCY GUARD: Never settle or credit an already-completed deposit
                if (tx.status === 'completed' || tx.trackingState === 'credited') {
                    return res.status(200).json({ received: true, alreadySettled: true });
                }

                const { rpcUrl, networkPassphrase, nativeTokenId } = getStellarConfig();
                const TREASURY_SECRET = process.env.TREASURY_SECRET;
                if (!user?.walletAddress || !TREASURY_SECRET) {
                    throw new Error("On-ramp settlement aborted: missing user walletAddress or TREASURY_SECRET.");
                }

                const amountNum = Number(tx.amount);
                if (!Number.isFinite(amountNum) || amountNum <= 0) {
                    throw new Error(`Invalid deposit amount for tx ${tx.id}: ${tx.amount}`);
                }

                const amountInStroops = BigInt(Math.round(amountNum * 10_000_000));
                const server = new rpc.Server(rpcUrl);
                const treasuryKeypair = Keypair.fromSecret(TREASURY_SECRET);
                const tokenContract = new Contract(nativeTokenId);
                const treasuryAccount = await server.getAccount(treasuryKeypair.publicKey());

                // ⚡ MAINNET SAC TRANSFER (replaces Testnet-only "mint")
                const contractTx = new TransactionBuilder(treasuryAccount, {
                    fee: "100000",
                    networkPassphrase
                })
                    .addOperation(
                        tokenContract.call(
                            "transfer",
                            new Address(treasuryKeypair.publicKey()).toScVal(),
                            new Address(user.walletAddress).toScVal(),
                            nativeToScVal(amountInStroops, { type: 'i128' })
                        )
                    )
                    .setTimeout(30)
                    .build();

                // 1. Simulate & attach Soroban resource footprint
                const simulatedTx = await server.simulateTransaction(contractTx);
                if (!rpc.Api.isSimulationSuccess(simulatedTx)) {
                    throw new Error(`Mainnet USDC transfer simulation failed: ${JSON.stringify(simulatedTx)}`);
                }

                const assembledTx = rpc.assembleTransaction(contractTx, simulatedTx).build();
                assembledTx.sign(treasuryKeypair);

                // 2. Submit & verify acceptance
                const sendResponse = await server.sendTransaction(assembledTx);
                if (String(sendResponse.status) === 'ERROR') {
                    throw new Error(`Mainnet USDC transfer rejected: ${JSON.stringify(sendResponse.errorResult)}`);
                }

                // 3. Poll until ledger finality BEFORE crediting Postgres
                const sendHash = sendResponse.hash;
                let confirmed = false;
                for (let attempt = 0; attempt < 20; attempt++) {
                    const txResult = await server.getTransaction(sendHash);
                    const state = String(txResult.status);
                    if (state === 'SUCCESS') {
                        confirmed = true;
                        break;
                    }
                    if (state === 'FAILED') {
                        throw new Error(`Mainnet USDC transfer failed on-chain: ${sendHash}`);
                    }
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }

                if (!confirmed) {
                    throw new Error(`Mainnet USDC transfer timed out awaiting finality: ${sendHash}`);
                }

                // 4. Atomically mark settled & credit balance ONLY after on-chain SUCCESS
                await db.transaction(async (txDB) => {
                    const updated = await txDB.update(transactions)
                        .set({
                            status: 'completed',
                            trackingState: 'credited',
                            txHash: sendHash
                        })
                        .where(eq(transactions.id, tx.id))
                        .returning({ id: transactions.id });

                    if (updated.length > 0) {
                        await txDB.update(users)
                            .set({ balance: sql`${users.balance} + ${amountNum}` })
                            .where(eq(users.id, tx.userId));
                    }
                });

                sseService.emitToUser(tx.userId, 'TRANSACTION_SETTLED', {
                    id: tx.id,
                    reference: tx.reference,
                    type: 'deposit',
                    amount: tx.amount,
                    status: 'completed',
                    trackingState: 'credited'
                });
          
                await NotificationService.alertAdmin(
                    'fiat_alert',
                    'Deposit Settled',
                    `Deposit of $${Number(tx.amount).toFixed(2)} for ${user?.email || tx.userId} settled and credited on-chain.`
                );

                if (user?.email) {
                    try {
                        await EmailService.sendDepositSuccess(
                            user.email as string, 
                            `$${Number(tx.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} USDC`,
                            tx.reference || 'N/A', 
                            new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
                        );
                        logger.info(`[Webhook] ✉️ Deposit receipt emailed to ${user.email}`);
                    } catch (emailErr: any) {
                        logger.error(`[Webhook] ⚠️ Failed to send deposit email to ${user.email}: ${emailErr.message}`);
                    }
                }
            }

            res.status(200).send("Webhook securely processed.");
        } catch (error: any) {
            logger.error(`Webhook Processing Error: ${error.message}`);
            res.status(500).send("Internal server error");
        }
    }
};