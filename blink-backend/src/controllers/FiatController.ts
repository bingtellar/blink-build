/**
 * ============================================================================
 * FIAT CONTROLLER -- (The Brain)
 * ============================================================================
 * Core engine for Blink's B2B fiat-to-crypto liquidity routing.
 * 
 * Responsibilities:
 * - Interfacing with the Bingtellar API for quotes and execution.
 * - Managing Stellar/Soroban blockchain state (fee-bumping, minting).
 * - Enforcing Idempotency to prevent double-spending during network drops.
 * - Handling autonomous Webhook finality and cryptographic verification.
 * ============================================================================
 */

import { Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../db'; 
import { transactions, users, escrows } from '../schema';
import { logger } from '../logger';
import { eq, or, sql, inArray, desc, and } from 'drizzle-orm';
import { NotificationService } from '../services/NotificationService';
import { sseService } from '../services/SSEService';
import { EmailService } from '../services/EmailService'; 

import {
  rpc,
  TransactionBuilder,
  Keypair,
  Transaction,
  Contract,
  Address,
  Asset,
  Operation,
  nativeToScVal,
  scValToNative
} from '@stellar/stellar-sdk';
import {
  NETWORK_PASSPHRASE,
  USDC_CONTRACT_ID,
  USDC_ISSUER,
  createHorizonServer,
  createSorobanServer,
} from '../config/stellar';

// ============================================================================
// ⚙️ CONFIGURATION & ENVIRONMENT LOADERS
// ============================================================================

const getBingtellarConfig = () => ({
  url: process.env.BINGTELLAR_API_URL || "https://api.bingtellar.com",
  key: process.env.BINGTELLAR_API_KEY
});

export const getStellarConfig = () => ({
  rpcUrl: String((createSorobanServer() as any).serverURL || ''),
  networkPassphrase: NETWORK_PASSPHRASE,
  nativeTokenId: USDC_CONTRACT_ID,
});

const FIAT_CONFIG = {
  NGN: {
    methods: ['bank_transfer'], rateToUsdc: 1410.50, rateToFiat: 1380.00,
    instructions: { bank_transfer: { bankName: "Guaranty Trust Bank (GTB)", accountName: "Bingtellar Operations Ltd", accountNumber: "0123456789", note: "Please include your Reference ID in the transfer description." } }
  },
  KES: {
    methods: ['mobile_money', 'bank_transfer'], rateToUsdc: 135.20, rateToFiat: 130.00,
    instructions: {
      mobile_money: { provider: "M-PESA", paybillNumber: "888888", accountNumber: "BINGTELLAR", note: "Use your Reference ID as the account number." },
      bank_transfer: { bankName: "Equity Bank", accountName: "Bingtellar Kenya", accountNumber: "111222333444", note: "Transfers may take up to 2 hours to clear." }
    }
  },
  GHS: {
    methods: ['mobile_money'], rateToUsdc: 13.50, rateToFiat: 13.00,
    instructions: { mobile_money: { provider: "MTN Mobile Money", merchantId: "123456", note: "Use your Reference ID as the reference." } }
  },
  UGX: {
    methods: ['mobile_money'], rateToUsdc: 3800.00, rateToFiat: 3750.00,
    instructions: { mobile_money: { provider: "MTN Mobile Money / Airtel Money", merchantId: "BINGTELLAR", note: "Approve the Mobile Money push prompt using your Reference ID." } }
  }
};

export const executeOnChainRefund = async (destinationAddress: string, amountUsdc: number, reason: string) => {
  try {
    if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) {
      throw new Error(`Invalid refund amount: ${amountUsdc}`);
    }

    const { networkPassphrase, nativeTokenId } = getStellarConfig();
    const treasurySecret = process.env.TREASURY_SECRET || process.env.PLATFORM_FUNDING_SECRET;
    if (!treasurySecret) throw new Error("Missing TREASURY_SECRET / PLATFORM_FUNDING_SECRET for refund");

    const amountInStroops = BigInt(Math.round(amountUsdc * 10_000_000));
    const server = createSorobanServer();
    const treasuryKeypair = Keypair.fromSecret(treasurySecret);
    const treasuryAccount = await server.getAccount(treasuryKeypair.publicKey());
    const tokenContract = new Contract(nativeTokenId);

    const rawRefundTx = new TransactionBuilder(treasuryAccount, { fee: "100000", networkPassphrase })
      .addOperation(
        tokenContract.call(
          "transfer",
          new Address(treasuryKeypair.publicKey()).toScVal(),
          new Address(destinationAddress).toScVal(),
          nativeToScVal(amountInStroops, { type: 'i128' })
        )
      )
      .setTimeout(60)
      .build();

    const preparedRefundTx = await server.prepareTransaction(rawRefundTx);
    preparedRefundTx.sign(treasuryKeypair);
    const sendResponse = await server.sendTransaction(preparedRefundTx);

    if (sendResponse.status === "ERROR") {
      throw new Error(`Refund broadcast rejected: ${JSON.stringify(sendResponse)}`);
    }

    // Poll Soroban until ledger finality before confirming refund
    let txResult = await server.getTransaction(sendResponse.hash);
    let attempts = 0;
    while (txResult.status === rpc.Api.GetTransactionStatus.NOT_FOUND && attempts < 20) {
      await new Promise((r) => setTimeout(r, 1500));
      txResult = await server.getTransaction(sendResponse.hash);
      attempts++;
    }

    if (txResult.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Refund failed on-chain (${txResult.status}): ${sendResponse.hash}`);
    }

    logger.info(`[Refund Engine] Confirmed refund of ${amountUsdc} USDC to ${destinationAddress}. Hash: ${sendResponse.hash}. Reason: ${reason}`);
    return sendResponse.hash;
  } catch (error: any) {
    logger.error(`[CRITICAL ALERT] Refund Engine failed: ${error.message}`);
    await NotificationService.alertAdmin('fiat_alert', 'URGENT: Refund Failed', `System failed to auto-refund ${amountUsdc} USDC to ${destinationAddress}. Error: ${error.message}`);
    return null;
  }
};

// Forwards USDC from Blink Treasury -> Basecor Liquidity Wallet via classic Stellar Payment
// so Bingtellar Basecor's Horizon watcher confirms the deposit immediately.
const forwardTreasuryToLiquidityWallet = async (destinationAddress: string, amountUsdc: number): Promise<string> => {
  const treasurySecret = process.env.TREASURY_SECRET || process.env.PLATFORM_FUNDING_SECRET;
  if (!treasurySecret) throw new Error("CRITICAL: Missing TREASURY_SECRET / PLATFORM_FUNDING_SECRET for liquidity settlement.");

  const treasuryKeypair = Keypair.fromSecret(treasurySecret);
  if (treasuryKeypair.publicKey() === destinationAddress) {
    throw new Error("Forward skipped: destination equals treasury address.");
  }

  const horizon = createHorizonServer();
  const treasuryAccount = await horizon.loadAccount(treasuryKeypair.publicKey());
  const usdcAsset = new Asset("USDC", USDC_ISSUER);

  const forwardTx = new TransactionBuilder(treasuryAccount, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.payment({
        destination: destinationAddress,
        asset: usdcAsset,
        amount: amountUsdc.toFixed(7),
      })
    )
    .setTimeout(60)
    .build();

  forwardTx.sign(treasuryKeypair);
  const res = await horizon.submitTransaction(forwardTx);
  logger.info(`[Treasury Forward] Sent ${amountUsdc.toFixed(7)} USDC to ${destinationAddress}. Hash: ${res.hash}`);
  return res.hash;
};

// ============================================================================
// 🚦 CORE EXPORTS (THE CONTROLLER)
// ============================================================================

export const FiatController = {
  
    getConfig: async (req: Request, res: Response) => {
        try {
            const { url, key } = getBingtellarConfig();
            if (!key) {
                logger.warn("No BINGTELLAR_API_KEY found! Serving static fallback rates.");
                return res.json({ success: true, supportedCurrencies: Object.keys(FIAT_CONFIG), config: FIAT_CONFIG });
            }

            const updatedConfig = JSON.parse(JSON.stringify(FIAT_CONFIG));
      
            for (const currency of Object.keys(FIAT_CONFIG)) {
                try {
                    const [onrampRes, offrampRes] = await Promise.all([
                        fetch(`${url}/api/v1/b2b/rates?asset=USDC&fiatCurrency=${currency}&type=onramp`, { method: "GET", headers: { "x-api-key": key } }),
                        fetch(`${url}/api/v1/b2b/rates?asset=USDC&fiatCurrency=${currency}&type=offramp`, { method: "GET", headers: { "x-api-key": key } })
                    ]);

                    if (onrampRes.ok) {
                        const onrampPayload = await onrampRes.json();
                        const onrampRate = onrampPayload.rate || onrampPayload.data?.rate || onrampPayload.data?.indicativeRate || onrampPayload.indicativeRate;
                        if (onrampRate) {
                            updatedConfig[currency].rateToUsdc = Number(parseFloat(onrampRate).toFixed(2));
                        }
                    }

                    if (offrampRes.ok) {
                        const offrampPayload = await offrampRes.json();
                        const offrampRate = offrampPayload.rate || offrampPayload.data?.rate || offrampPayload.data?.indicativeRate || offrampPayload.indicativeRate;
                        if (offrampRate) {
                            updatedConfig[currency].rateToFiat = Number(parseFloat(offrampRate).toFixed(2));
                        }
                    }
                } catch (rateErr) {
                    logger.warn(`Failed to fetch live rate for ${currency}, using static fallback.`);
                }
            }

            res.json({ success: true, supportedCurrencies: Object.keys(updatedConfig), config: updatedConfig });
        } catch (error) {
            logger.error({ err: error }, "Failed to resolve live fiat config matrix");
            res.status(500).json({ error: "Internal server error fetching dynamic configuration." });
        }
    },


    getOfframpQuote: async (req: Request, res: Response) => {
        try {
            const { claimId, amount, targetCurrency, paymentMethod, recipientDetails } = req.body;
            const { url, key } = getBingtellarConfig();

            if (!key) return res.status(500).json({ error: "Server missing BINGTELLAR_API_KEY configuration." });

            // Dual-context guard (matches resolveBankAccount)
            if (claimId) {
                const activeClaim = await db.select().from(escrows).where(eq(escrows.claimId, claimId)).limit(1);
                const closedStatuses = ['completed', 'claim_completed', 'claim_canceled', 'cancelled', 'expired'];
                if (activeClaim.length === 0 || closedStatuses.includes((activeClaim[0].status || '').toLowerCase())) {
                    return res.status(403).json({ error: "Unauthorized: Invalid or closed claim context." });
                }
            } else {
                const hasAuth = req.headers.authorization || req.headers.cookie;
                if (!hasAuth) {
                    return res.status(401).json({ error: "Unauthorized: Missing active session or claim context." });
                }
            }

            const accountNumber = recipientDetails.phoneNumber || recipientDetails.accountNumber;
            if (!accountNumber) {
                return res.status(400).json({ error: "Missing recipient account or phone number." });
            }

            const quoteRes = await fetch(`${url}/api/v1/b2b/offramp/quotes`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-api-key": key,
                    "x-idempotency-key": `preview_${claimId || 'dash'}_${Date.now()}`
                },
                body: JSON.stringify({
                    asset: "USDC",
                    network: "STELLAR",
                    targetCurrency,
                    amount: Number(amount),
                    destinationAccount: {
                        type: paymentMethod === "mobile_money" ? "mobile_money" : "bank_account",
                        account_name: recipientDetails.accountName || "Beneficiary",
                        account_number: String(accountNumber).trim(),
                        bank_code: String(recipientDetails.bankCode).trim(),
                        email: recipientDetails.email
                    }
                })
            });

            const raw = await quoteRes.json().catch(() => ({}));
            if (!quoteRes.ok) {
                return res.status(quoteRes.status).json({ error: raw.message || raw.error || "Failed to fetch live offramp quote." });
            }

            const q = raw.data || raw;
            const exchangeRate = Number(q.exchangeRate || 0);
            const grossFiat = Number(q.grossPayout?.amount ?? (Number(amount) * exchangeRate));
            const netFiat = Number(q.guaranteedPayout?.amount ?? grossFiat);
            const totalRailFee = Number(Math.max(0, grossFiat - netFiat).toFixed(2));

            return res.json({
                success: true,
                data: {
                    orderId: q.orderId,
                    exchangeRate,
                    grossFiat: Number(grossFiat.toFixed(2)),
                    netFiat: Number(netFiat.toFixed(2)),
                    railFee: totalRailFee,
                    fees: q.fees || null,
                    currency: q.guaranteedPayout?.currency || targetCurrency,
                    expiresAt: q.expiresAt || null
                }
            });
        } catch (error: any) {
            logger.error({ err: error.message }, "[FiatController] getOfframpQuote failed");
            return res.status(500).json({ error: error.message || "Failed to fetch live offramp quote." });
        }
    },

    initiateDeposit: async (req: Request, res: Response) => {
        try {
            const { userId, fiatAmount, fiatCurrency, paymentMethod, destinationAddress } = req.body;
            const tokenUserId = (req as any).user?.userId || (req as any).user?.id;
            if (tokenUserId && tokenUserId !== userId) {
                return res.status(403).json({ error: "Forbidden: Cannot initiate a deposit for another user." });
            }

            const parsedFiatAmount = Number(fiatAmount);
            if (!Number.isFinite(parsedFiatAmount) || parsedFiatAmount <= 0) {
                return res.status(400).json({ error: "Deposit amount must be greater than zero." });
            }

            const { url, key } = getBingtellarConfig();
            if (!key) throw new Error("Server missing BINGTELLAR_API_KEY configuration.");

            const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
            if (userRecord.length === 0) return res.status(404).json({ error: "User not found." });
            const user = userRecord[0];

            const mappedCollectionMethod = paymentMethod === "bank_transfer" ? "BANK_ACCOUNT" : "MOBILE_MONEY";
            const internalDepositRef = `DP-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

            const quotePayload = {
                asset: "USDC", currency: fiatCurrency, amount: fiatAmount,
                network: "STELLAR", fixedSide: "fiat", collectionMethod: mappedCollectionMethod
            };

            const quoteRes = await fetch(`${url}/api/v1/b2b/onramp/quotes`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-api-key": key, "x-idempotency-key": `${internalDepositRef}-QUOTE` },
                body: JSON.stringify(quotePayload)
            });

            const rawQuoteText = await quoteRes.text();
            let quotePayloadJson;
            try { quotePayloadJson = JSON.parse(rawQuoteText); } catch (e) { throw new Error(`Oracle returned invalid JSON.`); }

            if (!quoteRes.ok) throw new Error(quotePayloadJson.error || quotePayloadJson.message || "Failed to generate locked liquidity quote.");

            const quoteData = quotePayloadJson.data || quotePayloadJson;
            const activeQuoteId = quoteData.quoteId;
            if (!activeQuoteId) throw new Error("Provider did not return a valid quoteId.");

            const activeExchangeRate = quoteData.exchangeRate || quoteData.rawRate || FIAT_CONFIG[fiatCurrency as keyof typeof FIAT_CONFIG].rateToUsdc;
            const rawUser = user as any;
            const validMockPhone = `+234803${Math.floor(1000000 + Math.random() * 9000000)}`;

            const onrampPayload = {
                quoteId: String(activeQuoteId), currency: fiatCurrency, targetAsset: "USDC",
                targetNetwork: "STELLAR", destinationAddress: destinationAddress, collectionMethod: mappedCollectionMethod,
                customer: {
                    firstName: user.firstName || "Blink", lastName: user.lastName || "User",
                    email: user.email, phone: rawUser.phone || rawUser.phoneNumber || validMockPhone
                },
                customerId: user.id
            };

            const onrampRes = await fetch(`${url}/api/v1/b2b/onramp/initialize`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-api-key": key, "x-idempotency-key": internalDepositRef },
                body: JSON.stringify(onrampPayload)
            });

            const rawOnrampText = await onrampRes.text();
            let onrampPayloadWrapper;
            try { onrampPayloadWrapper = JSON.parse(rawOnrampText); } catch (e) { throw new Error(`Engine returned invalid JSON.`); }

            if (!onrampRes.ok) throw new Error(`[Bingtellar Engine] ${onrampPayloadWrapper.error || onrampPayloadWrapper.message || JSON.stringify(onrampPayloadWrapper)}`);

            const onrampData = onrampPayloadWrapper.data || onrampPayloadWrapper;
            const instructions = onrampData.paymentInstructions || onrampData.paymentDetails || null;
            const usdcExpected = onrampData.expectedAssetAmount || quoteData.amountToken || quoteData.cryptoAmountToReceive || (fiatAmount / parseFloat(activeExchangeRate.toString()));
            const referenceId = onrampData.reference || internalDepositRef;

            const newTransaction = await db.insert(transactions).values({
                userId: userId, type: "deposit", amount: usdcExpected.toString(), status: "pending", trackingState: "provisioning_va",
                description: `Fiat Deposit (${fiatCurrency} via ${paymentMethod})`, reference: referenceId, network: paymentMethod,
                fiatAmount: fiatAmount.toString(), fiatCurrency: fiatCurrency, exchangeRate: activeExchangeRate.toString(),
                note: instructions ? JSON.stringify(instructions) : null
            }).returning();

            await NotificationService.alertAdmin(
                'fiat_alert',
                'Deposit Initiated',
                `User ${user.email} initiated a deposit of ${fiatCurrency} ${fiatAmount} (Ref: ${referenceId}).`
            );

            res.status(201).json({
                success: true, transactionId: newTransaction[0].id, reference: referenceId,
                fiatAmount: fiatAmount, fiatCurrency: fiatCurrency, usdcAmountExpected: usdcExpected, instructions: instructions
            });
        } catch (error: any) {
            logger.error({ err: error.message }, "Failed to initiate deposit");
            res.status(500).json({ error: error.message || "Internal server error during deposit initiation." });
        }
    },

    initiateWithdrawal: async (req: Request, res: Response) => {
        try {
            const { userId, usdcAmount: rawUsdcAmount, fiatCurrency, paymentMethod, recipientDetails, signedXdr, clientExchangeRate, clientRailFee, clientNetFiat } = req.body;
            const tokenUserId = (req as any).user?.userId || (req as any).user?.id;
            if (tokenUserId && tokenUserId !== userId) {
                return res.status(403).json({ error: "Forbidden: Cannot initiate a withdrawal for another user." });
            }

            const usdcAmount = Number(rawUsdcAmount);
            if (!Number.isFinite(usdcAmount) || usdcAmount <= 0) {
                return res.status(400).json({ error: "Withdrawal amount must be greater than zero." });
            }

            const { url, key } = getBingtellarConfig();
            if (!key) throw new Error("Server missing BINGTELLAR_API_KEY configuration.");

            const currencyConfig = FIAT_CONFIG[fiatCurrency as keyof typeof FIAT_CONFIG];
            if (!currencyConfig || !currencyConfig.methods.includes(paymentMethod)) return res.status(400).json({ error: `Payment method or currency not supported.` });

            const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
            if (userRecord.length === 0) return res.status(404).json({ error: "User not found." });
            const user = userRecord[0];

            const resolvedBankCode = recipientDetails.bankCode || recipientDetails.bankName;
            const beneficiaryPayload = paymentMethod === 'mobile_money'
                ? {
                    type: "mobile_money",
                    account_name: recipientDetails.accountName,
                    account_number: recipientDetails.phoneNumber || recipientDetails.accountNumber,
                    bank_code: resolvedBankCode,
                    email: recipientDetails.email || user.email
                  }
                : {
                    type: "bank_account",
                    account_name: recipientDetails.accountName,
                    account_number: recipientDetails.accountNumber,
                    bank_code: resolvedBankCode,
                    email: recipientDetails.email || user.email
                  };

            const quoteRes = await fetch(`${url}/api/v1/b2b/offramp/quotes`, {
                method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key, "x-idempotency-key": crypto.randomUUID() },
                body: JSON.stringify({ asset: "USDC", network: "STELLAR", amount: usdcAmount, targetCurrency: fiatCurrency, destinationAccount: beneficiaryPayload })
            });

            const quoteData = await quoteRes.json().catch(() => ({}));
            if (!quoteRes.ok) throw new Error(`[Offramp Quote] ${quoteData.error || quoteData.message || "Failed to secure offramp liquidity quote."}`);

            const quoteBody = quoteData.data || quoteData;
            const activeOrderId = quoteBody.orderId;
            const bingtellarDepositAddress =
                quoteBody.depositInstructions?.depositAddress ||
                quoteBody.depositAddress ||
                process.env.BINGTELLAR_LIQUIDITY_WALLET;

            if (!activeOrderId || !bingtellarDepositAddress) throw new Error("Provider failed to return an orderId or liquidity address.");

            const executedRate = Number(quoteBody.exchangeRate || clientExchangeRate || currencyConfig.rateToFiat);
            const grossFiatNum = Number(quoteBody.grossPayout?.amount ?? (usdcAmount * executedRate));
            const netFiatNum = Number(quoteBody.guaranteedPayout?.amount ?? quoteBody.fiatAmountExpected ?? (clientNetFiat ?? grossFiatNum));
            const authoritativeRailFee = Number(Math.max(0, grossFiatNum - netFiatNum).toFixed(2));

            const finalExchangeRate = executedRate;
            const finalRailFee = authoritativeRailFee;
            const finalNetFiat = Number(netFiatNum.toFixed(2));
            const finalGrossFiat = grossFiatNum.toFixed(2);
            const lockedFiatPayout = finalNetFiat;
            const internalReferenceId = `WD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

            // =========================================================
            // 🌟 1. ATOMIC WRITE-AHEAD LOG (Prevents Concurrent Double-Spends)
            // =========================================================
            const newTransaction = await db.transaction(async (txDB) => {
                const updatedUser = await txDB.update(users)
                    .set({ balance: sql`CAST(${users.balance} AS NUMERIC) - ${usdcAmount}` })
                    .where(and(eq(users.id, userId), sql`CAST(${users.balance} AS NUMERIC) >= ${usdcAmount}`))
                    .returning();
                
                if (updatedUser.length === 0) throw new Error("Insufficient balance or concurrent transaction conflict.");

                const inserted = await txDB.insert(transactions).values({
                    userId: userId, type: "withdrawal", amount: usdcAmount.toString(), status: "processing", 
                    trackingState: "fiat_processing", description: `Fiat Withdrawal (${fiatCurrency} via ${paymentMethod})`,
                    reference: internalReferenceId, network: paymentMethod, fiatAmount: finalNetFiat.toString(),
                    railFee: finalRailFee.toString(), exchangeRate: finalExchangeRate.toString(), fiatCurrency: fiatCurrency,
                    metadata: { recipientDetails, bingtellarOrderId: activeOrderId, grossFiatAmount: finalGrossFiat },
                    note: `Withdrawal to ${recipientDetails.accountName || 'Beneficiary'}`
                }).returning();
                return { tx: inserted[0], finalBalance: updatedUser[0].balance };
            });

            if (!newTransaction.tx) return res.status(500).json({ error: "Failed to log transaction intent." });

            // =========================================================
            // 🚀 2. EXECUTE BLOCKCHAIN WITH DEEP XDR INSPECTION
            // =========================================================
            let confirmedTxHash = "processing...";
            const { networkPassphrase } = getStellarConfig();

            try {
                const platformSecret = process.env.PLATFORM_FUNDING_SECRET;
                if (!platformSecret) throw new Error("CRITICAL: PLATFORM_FUNDING_SECRET is missing");
          
                const innerTx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase) as Transaction;
                
                // 🛡️ XDR INTEGRITY GUARD & BYTECODE DECODER
                if (innerTx.source !== user.walletAddress) throw new Error("Security validation failed: XDR source account does not match your registered wallet.");
                if (innerTx.operations.length !== 1) throw new Error("Security validation failed: XDR must contain exactly one operation.");
                
                const op = innerTx.operations[0] as any;
                if (op.type !== 'invokeHostFunction') throw new Error("Security validation failed: Invalid Soroban operation type.");

                const hostFunc = op.func;
                if (hostFunc.switch().name !== 'hostFunctionTypeInvokeContract') throw new Error("Security validation failed: Payload is not a smart contract invocation.");

                const invokeContract = hostFunc.invokeContract();
                const contractIdStr = Address.fromScAddress(invokeContract.contractAddress()).toString();
                const rawFnName = invokeContract.functionName();
                const functionName = Buffer.isBuffer(rawFnName) ? rawFnName.toString('utf8') : String(rawFnName);
                const args = invokeContract.args();

                const expectedNativeTokenId = getStellarConfig().nativeTokenId;
                if (contractIdStr !== expectedNativeTokenId) throw new Error("Security validation failed: Interacting with an unauthorized smart contract.");
                if (functionName !== 'transfer' || args.length < 3) throw new Error("Security validation failed: Expected a standard transfer invocation.");

                const expectedTreasury = process.env.TREASURY_ADDRESS || process.env.PLATFORM_TREASURY || process.env.VITE_TREASURY_ADDRESS;
                const expectedStroops = BigInt(Math.round(usdcAmount * 10_000_000));

                const parsedDestination = scValToNative(args[1]);
                const parsedAmount = scValToNative(args[2]);

                if (parsedDestination !== expectedTreasury) throw new Error("Security validation failed: The signed payload is routing funds to an unauthorized wallet.");
                if (BigInt(parsedAmount) !== expectedStroops) throw new Error("Security validation failed: The signed blockchain payload does not match your requested withdrawal amount.");

                // Execute Fee-Bump (guarantee outer fee covers Soroban innerTx resource fee)
                const bingtellarGasKeypair = Keypair.fromSecret(platformSecret);
                const bumpedFee = String(Math.max(200_000, Number(innerTx.fee || 0) + 100_000));
                const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(bingtellarGasKeypair, bumpedFee, innerTx, networkPassphrase);
                feeBumpTx.sign(bingtellarGasKeypair);

                const server = createSorobanServer();
                const sendResponse = await server.sendTransaction(feeBumpTx);
                if (sendResponse.status === "ERROR") {
                    logger.error({ sendResponse }, "[Withdrawal] Soroban sendTransaction rejected fee-bump.");
                    throw new Error(`Mempool rejected execution: ${sendResponse.errorResult?.toXDR('base64') || sendResponse.status}`);
                }

                // 🛡️ FINALITY LOCK
                let txStatus = await server.getTransaction(sendResponse.hash);
                let attempts = 0;
                while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND && attempts < 20) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    txStatus = await server.getTransaction(sendResponse.hash);
                    attempts++;
                }

                if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`Ledger failure: ${txStatus.status}`);
                confirmedTxHash = sendResponse.hash;

            } catch (blockchainError: any) {
                const errorMsg = blockchainError.message || blockchainError.toString();
                logger.error({ err: errorMsg, userId, usdcAmount }, "[Withdrawal] Blockchain execution failed");
                
                // 🛡️ RPC BLINDSPOT LOCK
                const isAmbiguousRPC = errorMsg.includes('429') || errorMsg.includes('timeout') || errorMsg.includes('ECONNRESET') || errorMsg.includes('503');
                if (isAmbiguousRPC) {
                    await db.update(transactions).set({ status: 'locked', trackingState: "manual_intervention_required", description: "RPC polling timeout. Awaiting on-chain verification." }).where(eq(transactions.id, newTransaction.tx.id));
                    return res.status(500).json({ error: "Network congestion while verifying blockchain settlement. Your transaction is pending verification." });
                }

                // ♻️ STRICT NUMERIC ROLLBACK
                await db.transaction(async (txDB) => {
                    await txDB.update(users).set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${usdcAmount}` }).where(eq(users.id, userId));
                    await txDB.update(transactions).set({ status: 'failed', description: `Failed: ${errorMsg}` }).where(eq(transactions.id, newTransaction.tx.id));
                });
                return res.status(500).json({ error: "Network execution failed. Your funds have been restored." });
            }

            // =========================================================
            // 🚀 3. FORWARD USDC TO BASECOR & EXECUTE FIAT PAYOUT
            // =========================================================
            let settlementTxHash = confirmedTxHash;
            let forwardedToBasecor = false;
            const treasuryAddr = process.env.TREASURY_ADDRESS || process.env.PLATFORM_TREASURY || process.env.VITE_TREASURY_ADDRESS;

            if (bingtellarDepositAddress && treasuryAddr && bingtellarDepositAddress !== treasuryAddr) {
                try {
                    settlementTxHash = await forwardTreasuryToLiquidityWallet(bingtellarDepositAddress, usdcAmount);
                    forwardedToBasecor = true;
                } catch (forwardErr: any) {
                    logger.error({ err: forwardErr.message, internalReferenceId }, "[Treasury Forward] Failed to fund Basecor liquidity wallet.");
                    const refundHash = await executeOnChainRefund(user.walletAddress!, usdcAmount, "Treasury Liquidity Forward Failed");
                    if (refundHash) {
                        await db.transaction(async (txDB) => {
                            await txDB.update(users).set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${usdcAmount}` }).where(eq(users.id, userId));
                            await txDB.update(transactions).set({ status: 'failed', trackingState: "refunded", txHash: refundHash, description: "Failed Withdrawal - Refunded" }).where(eq(transactions.id, newTransaction.tx.id));
                        });
                    } else {
                        await db.update(transactions).set({ status: 'locked', trackingState: "manual_refund_required", txHash: confirmedTxHash, description: "Forward failed; manual refund required." }).where(eq(transactions.id, newTransaction.tx.id));
                    }
                    return res.status(502).json({ error: "Liquidity routing failed. Your USDC is being safely restored." });
                }
            }

            let executeData;
            let executeRes;

            try {
                executeRes = await fetch(`${url}/api/v1/b2b/offramp/execute`, {
                    method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key, "x-idempotency-key": internalReferenceId },
                    body: JSON.stringify({ orderId: activeOrderId, txHash: settlementTxHash, depositAddress: bingtellarDepositAddress })
                });
                executeData = await executeRes.json().catch(() => ({}));
                if (!executeRes.ok) throw new Error(executeData.error || executeData.message || "Provider rejected payout.");
            } catch (fiatError: any) {
                const errorMsg = fiatError.message || fiatError.toString();

                // If funds already moved to Basecor's wallet or the network dropped ambiguously, lock & alert ops instead of double-draining Blink Treasury
                const isAmbiguousNetworkDrop = forwardedToBasecor || fiatError.name === 'FetchError' || errorMsg.includes('timeout') || errorMsg.includes('ECONNRESET') || errorMsg.includes('failed to fetch') || errorMsg.includes('502') || errorMsg.includes('504');
                if (isAmbiguousNetworkDrop) {
                    await db.update(transactions).set({ status: 'locked', trackingState: "manual_intervention_required", txHash: settlementTxHash, description: `Awaiting Basecor reconciliation (${activeOrderId}): ${errorMsg}` }).where(eq(transactions.id, newTransaction.tx.id));
                    await NotificationService.alertAdmin('fiat_alert', '🚨 CRITICAL: PAYOUT RECONCILIATION REQUIRED', `Withdrawal ${internalReferenceId} (Order: ${activeOrderId}, Tx: ${settlementTxHash}) failed /execute after funding Basecor: ${errorMsg}`);
                    return res.status(502).json({ error: "Your funds reached our settlement partner, and our treasury team has been alerted to finalize or refund your payout." });
                }

                // ♻️ STRICT NUMERIC ROLLBACK (only credit Postgres balance if on-chain refund confirmed SUCCESS)
                const refundHash = await executeOnChainRefund(user.walletAddress!, usdcAmount, "Fiat Execution Failed");
                if (refundHash) {
                    await db.transaction(async (txDB) => {
                        await txDB.update(users).set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${usdcAmount}` }).where(eq(users.id, userId));
                        await txDB.update(transactions).set({ status: 'failed', trackingState: "refunded", txHash: refundHash, description: `Failed Withdrawal - Refunded` }).where(eq(transactions.id, newTransaction.tx.id));
                    });
                } else {
                    await db.update(transactions).set({ status: 'locked', trackingState: "manual_refund_required", txHash: confirmedTxHash, description: "Auto-refund failed; manual refund required." }).where(eq(transactions.id, newTransaction.tx.id));
                }
                return res.status(400).json({ error: "The banking provider rejected the recipient details. Your USDC has been safely refunded to your balance." });
            }

            // =========================================================
            // ✅ 4. COMMIT SUCCESS
            // =========================================================
            const masterLedgerId = executeData.data?.reference || executeData.reference || internalReferenceId;
            await db.update(transactions).set({
                reference: masterLedgerId,
                txHash: settlementTxHash,
                metadata: {
                    recipientDetails,
                    bingtellarOrderId: activeOrderId,
                    basecorReference: masterLedgerId,
                    userDepositTxHash: confirmedTxHash,
                    grossFiatAmount: finalGrossFiat
                } as any
            }).where(eq(transactions.id, newTransaction.tx.id));

            res.status(201).json({
                success: true,
                transactionId: newTransaction.tx.id,
                reference: masterLedgerId,
                blockchainTxHash: confirmedTxHash,
                fiatAmountExpected: lockedFiatPayout,
                railFee: finalRailFee,
                exchangeRate: finalExchangeRate,
                grossFiatAmount: Number(finalGrossFiat),
                status: "processing",
                newBalance: newTransaction.finalBalance
            });
        } catch (error: any) {
            res.status(500).json({ error: error.message || "Internal server error during withdrawal." });
        }
    },


    // PERFORMANCE FIX: In-memory cache for bank lists
    // Prevents burning API quota on static data. Refreshes automatically every 24 hours.
    getNgBanks: async (req: Request, res: Response) => {
        try {
            const CACHE_KEY = 'ng_banks_cache';
            const CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours
        
            // Initialize global cache object if it doesn't exist
            if (!(global as any).bingtellarCache) (global as any).bingtellarCache = {};
            const cache = (global as any).bingtellarCache;

            // Return cached list if valid
            if (cache[CACHE_KEY] && (Date.now() - cache[CACHE_KEY].timestamp < CACHE_DURATION)) {
                return res.json({ success: true, data: cache[CACHE_KEY].data, cached: true });
            }

            // Otherwise, fetch from Bingtellar Oracle
            const { url, key } = getBingtellarConfig();
            if (!key) throw new Error("Missing API Key");

            const fetchRes = await fetch(`${url}/api/v1/banks/ng`, { method: "GET", headers: { "x-api-key": key } });
            const data = await fetchRes.json();
        
            if (!fetchRes.ok) throw new Error("Failed to fetch Nigerian banks.");

            const bankData = data.data || data;

            // Save to cache
            cache[CACHE_KEY] = { data: bankData, timestamp: Date.now() };

            res.json({ success: true, data: bankData, cached: false });
        } catch (error: any) {
            res.status(500).json({ error: error.message });
        }
    },

    resolveBankAccount: async (req: Request, res: Response) => {
        try {
            const { accountNumber, bankCode, claimId } = req.body;
            const { url, key } = getBingtellarConfig();

            // 🌟 THE FIX: Removed !claimId from the generic missing parameters check
            if (!key || !accountNumber || !bankCode) throw new Error("Missing required parameters");

            // 🔒 SECURITY: Dual-Context Verification
            if (claimId) {
                // Context A: Public Claim Portal (Requires Proof of Intent)
                const activeClaim = await db.select().from(escrows).where(eq(escrows.claimId, claimId)).limit(1);
                const closedStatuses = ['completed', 'claim_completed', 'claim_canceled', 'cancelled', 'expired'];
                if (activeClaim.length === 0 || closedStatuses.includes((activeClaim[0].status || '').toLowerCase())) {
                    return res.status(403).json({ error: "Unauthorized: Invalid or expired claim context." });
                }
            } else {
                // Context B: Logged-in Dashboard (Requires Active Session)
                // Checks if the request contains an authorization header or HTTP-only cookies
                const hasAuth = req.headers.authorization || req.headers.cookie;
                if (!hasAuth) {
                    return res.status(401).json({ error: "Unauthorized: Missing active session or claim context." });
                }
            }

            const fetchRes = await fetch(`${url}/api/v1/banks/resolve`, {
                method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key },
                body: JSON.stringify({ accountNumber, bankCode })
            });
        
            const data = await fetchRes.json();
            if (!fetchRes.ok) throw new Error(data.message || data.error || "Account resolution failed.");

            const accountName = data.data?.account_name || data.data?.accountName || data.accountName || data.account_name;
            res.json({ success: true, accountName });
        } catch (error: any) {
            res.status(400).json({ error: error.message });
        }
    },

    resolveMobileAccount: async (req: Request, res: Response) => {
        try {
            const { phoneNumber, provider, claimId } = req.body;
            const { url, key } = getBingtellarConfig();

            // 🌟 THE FIX: Removed !claimId from the generic missing parameters check
            if (!key || !phoneNumber || !provider) throw new Error("Missing required parameters");

            // 🔒 SECURITY: Dual-Context Verification
            if (claimId) {
                // Context A: Public Claim Portal (Requires Proof of Intent)
                const activeClaim = await db.select().from(escrows).where(eq(escrows.claimId, claimId)).limit(1);
                if (activeClaim.length === 0 || activeClaim[0].status === 'completed') {
                    return res.status(403).json({ error: "Unauthorized: Invalid or expired claim context." });
                }
            } else {
                // Context B: Logged-in Dashboard (Requires Active Session)
                const hasAuth = req.headers.authorization || req.headers.cookie;
                if (!hasAuth) {
                    return res.status(401).json({ error: "Unauthorized: Missing active session or claim context." });
                }
            }

            // Bingtellar Mobile Money Resolution execution
            const fetchRes = await fetch(`${url}/api/v1/mobile-money/resolve`, {
                method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key },
                body: JSON.stringify({ phoneNumber, network: provider })
            });

            const data = await fetchRes.json();
            if (!fetchRes.ok) throw new Error(data.message || data.error || "Mobile account resolution failed.");

            const accountName = data.data?.account_name || data.data?.accountName || data.accountName;
            res.json({ success: true, accountName });
        } catch (error: any) {
            res.status(400).json({ error: error.message });
        }
    },

    // ============================================================================
  // 🌟 UNIVERSAL INSTITUTIONS ORACLE
  // Normalizes diverse upstream payloads into guaranteed { name, code } objects
  // ============================================================================
  getInstitutions: async (req: Request, res: Response) => {
    try {
      // 🛡️ DEFENSIVE FIX: Force uppercase to guarantee strict enum matching
      const country = ((req.query.country as string) || "KE").toUpperCase();
      const currency = req.query.currency as string | undefined;
      let channel = req.query.channel as string | undefined;

      // 🌟 CORE FIX: Anti-Corruption Layer for Channel Enums (Corridor-Aware)
      if (channel === 'BANK_ACCOUNT') {
          if (country === 'GB') {
              // Switch Doc: UK uses Faster Payments (GBP) and SEPA (EUR)
              channel = currency === 'EUR' ? 'SEPA' : 'DOMESTIC_GBP';
          } else if (country === 'US') {
              channel = 'ACH';
          } else {
              // Switch Doc: ALL other European (AD, AT, BE...) and African countries use BANK
              channel = 'BANK'; 
          }
      }
      if (channel === 'MOBILE_MONEY') channel = 'MOBILEMONEY';

      const { url, key } = getBingtellarConfig();
      if (!key) {
        logger.error("[FiatController] 🚨 Missing BINGTELLAR_API_KEY in environment.");
        return res.status(500).json({ success: false, error: "Server missing BINGTELLAR_API_KEY." });
      }

      // Build clean query string with translated channel
      const queryParams = new URLSearchParams({ country });
      if (currency) queryParams.append("currency", currency);
      if (channel) queryParams.append("channel", channel);

      const fetchRes = await fetch(`${url}/api/v1/institutions?${queryParams.toString()}`, {
        method: "GET",
        headers: { 
          "x-api-key": key,
          "Content-Type": "application/json"
        }
      });

      // 🛡️ CRITICAL FIX: Guard against Cloudflare/Nginx HTML error pages BEFORE parsing JSON
      const contentType = fetchRes.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
          const rawText = await fetchRes.text();
          logger.warn(`[FiatController] Upstream returned non-JSON. Status: ${fetchRes.status}. Body: ${rawText.substring(0, 150)}...`);
          return res.status(502).json({ success: false, error: "Banking provider is temporarily unavailable. Please try again later.", data: [] });
      }

      const payload = await fetchRes.json();

      if (!fetchRes.ok || payload.status === 'error') {
        logger.warn(`[FiatController] Upstream institutions error for ${country}: ${payload.message || fetchRes.statusText}`);
        return res.status(fetchRes.status).json({ success: false, error: payload.message || "Failed to fetch institutions." });
      }

      // Extract array from payload
      const rawList = payload.data?.institutions || payload.data?.banks || payload.data || payload;
      const inputArray = Array.isArray(rawList) ? rawList : [];

      // 🌟 GUARANTEED NORMALIZATION: Map any property variants to clean `name` and `code`
      const normalizedArray = inputArray.map((item: any) => ({
        code: String(item.code || item.institution_code || item.bank_code || item.id || '').trim(),
        name: String(item.name || item.institution_name || item.bank_name || item.short_name || '').trim()
      })).filter(item => item.code.length > 0 && item.name.length > 0);

      logger.info(`[FiatController] 🏦 Resolved ${normalizedArray.length} institutions for ${country} (Channel: ${channel || 'ALL'})`);

      return res.status(200).json({ success: true, data: normalizedArray });
    } catch (error: any) {
      logger.error(`[FiatController] 🚨 getInstitutions Error: ${error.message}`);
      return res.status(500).json({ success: false, error: error.message, data: [] });
    }
  },

    // ============================================================================
    // 🌟 UNIVERSAL NON-NG ACCOUNT RESOLUTION
    // Maps Blink's flat payload -> Bingtellar's strict nested beneficiary shape
    // ============================================================================
    resolveInstitutionAccount: async (req: Request, res: Response) => {
        try {
            const { accountNumber, institutionCode, countryCode, phoneNumber, provider } = req.body;
            const { url, key } = getBingtellarConfig();

            if (!key) throw new Error("Server missing BINGTELLAR_API_KEY configuration.");

            // 1. Normalize fields (Handles both Bank & Mobile Money inputs)
            const targetCountry = (countryCode || req.body.country || "KE").toUpperCase();
            const targetAccountNumber = accountNumber || phoneNumber;
            const targetBankCode = institutionCode || provider;

            if (!targetAccountNumber || !targetBankCode) {
                return res.status(400).json({
                    error: "Missing required lookup parameters: accountNumber and institutionCode/provider."
                });
            }

            // 2. 🌟 CRITICAL FIX: Restructure payload to match Bingtellar's expected shape
            const bingtellarPayload = {
                country: targetCountry,
                beneficiary: {
                    account_number: String(targetAccountNumber).trim(),
                    bank_code: String(targetBankCode).trim()
                }
            };

            // 3. Dispatch to Bingtellar Liquidity Engine
            const fetchRes = await fetch(`${url}/api/v1/institutions/lookup`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-api-key": key
                },
                body: JSON.stringify(bingtellarPayload)
            });

            const payload = await fetchRes.json();

            if (!fetchRes.ok || payload.status === 'error') {
                return res.status(fetchRes.status === 422 ? 422 : 400).json({
                    error: payload.message || "Account resolution failed at the receiving institution."
                });
            }

            const resolvedData = payload.data || {};
      
            // 4. Extract name (Handles snake_case from Switch and blind corridors)
            const accountName = resolvedData.account_name || resolvedData.accountName || null;
            const isNameMasked = !accountName && payload.message?.includes('masked');

            res.status(200).json({
                success: true,
                accountName: accountName,
                isMasked: isNameMasked,
                message: payload.message || undefined,
                data: resolvedData
            });
        } catch (error: any) {
            logger.error(`[FiatController] 🚨 resolveInstitutionAccount Error: ${error.message}`);
            res.status(400).json({ error: error.message || "Unable to resolve account details." });
        }
    }
}