/**
 * ============================================================================
 * CRYPTO CONTROLLER -- (The Brain)
 * ============================================================================
 * Core engine for Blink's B2B crypto deposit routing.
 * 
 * Responsibilities:
 * Trigger: An asynchronous blockchain state change (a user sending USDC from Phantom/Lobstr directly to their Blink address).
 * Trust Model: Mathematical on-chain finality via the Stellar Horizon / Soroban RPC.
 * Action: The backend passively listens to the blockchain, detects the new balance, and logs a deposit receipt in the Postgres DB. There is no webhook involved at all.
 * ============================================================================
 */

import { Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../db';
import { transactions, users } from '../schema';
import { logger } from '../logger';
import { eq, sql, and } from 'drizzle-orm';
import { EmailService } from '../services/EmailService';
import {
  rpc,
  TransactionBuilder,
  Keypair,
  Transaction,
  Contract,
  Address,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  IS_MAINNET,
  NETWORK_PASSPHRASE,
  USDC_CONTRACT_ID,
  createSorobanServer,
} from '../config/stellar';

export const CryptoController = {

  initiateWithdrawal: async (req: Request, res: Response) => {
    try {
      const { userId, usdcAmount, networkFee, recipientDetails, signedXdr } = req.body;
      const tokenUserId = (req as any).user?.userId || (req as any).user?.id;

      if (!tokenUserId || String(tokenUserId) !== String(userId)) {
        return res.status(403).json({ error: "Forbidden: Cannot initiate a withdrawal for another user." });
      }

      const parsedAmount = Number(usdcAmount);
      const parsedFee = Number(networkFee || 0);

      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: "Withdrawal amount must be greater than zero." });
      }
      if (!Number.isFinite(parsedFee) || parsedFee < 0) {
        return res.status(400).json({ error: "Invalid network fee." });
      }
      if (!signedXdr || typeof signedXdr !== 'string') {
        return res.status(400).json({ error: "Missing signed XDR transaction." });
      }

      const totalDeduction = Number((parsedAmount + parsedFee).toFixed(7));

      const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (userRecord.length === 0) return res.status(404).json({ error: "User not found." });

      const referenceId = `CW-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const isCrossChain = recipientDetails?.network && recipientDetails.network !== "Stellar";

      // =========================================================
      // 1. PRE-FLIGHT DEEP XDR INSPECTION (Before Touching DB)
      // =========================================================
      let innerTx: Transaction;
      try {
        innerTx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE) as Transaction;

        if (innerTx.source !== userRecord[0].walletAddress) {
          logger.error(`[Security] XDR Forgery attempt. Source mismatch.`);
          return res.status(403).json({ error: "Security validation failed: XDR source account does not match your registered wallet." });
        }
        if (innerTx.operations.length !== 1) {
          return res.status(400).json({ error: "Security validation failed: XDR must contain exactly one operation." });
        }

        const op = innerTx.operations[0] as any;
        if (op.type !== 'invokeHostFunction') {
          return res.status(400).json({ error: "Security validation failed: Invalid Soroban operation type." });
        }

        const hostFn = op.func as xdr.HostFunction;
        if (!hostFn || hostFn.switch().name !== 'hostFunctionTypeInvokeContract') {
          return res.status(400).json({ error: "Security validation failed: Must invoke a Soroban contract." });
        }

        const invokeArgs = hostFn.invokeContract();
        const invokedContractId = scValToNative(xdr.ScVal.scvAddress(invokeArgs.contractAddress()));
        const fnName = invokeArgs.functionName().toString();
        const fnArgs = invokeArgs.args();

        if (invokedContractId !== USDC_CONTRACT_ID || fnName !== "transfer" || fnArgs.length !== 3) {
          return res.status(400).json({ error: "Security validation failed: XDR must be a valid USDC transfer." });
        }

        const xdrFrom = scValToNative(fnArgs[0]);
        const xdrTo = scValToNative(fnArgs[1]);
        const xdrAmountStroops = BigInt(scValToNative(fnArgs[2]).toString());

        const expectedPrincipalStroops = BigInt(Math.round(parsedAmount * 10_000_000));
        const expectedTotalStroops = BigInt(Math.round(totalDeduction * 10_000_000));

        if (xdrFrom !== userRecord[0].walletAddress) {
          return res.status(403).json({ error: "Security validation failed: XDR sender mismatch." });
        }
        if (xdrAmountStroops !== expectedPrincipalStroops && xdrAmountStroops !== expectedTotalStroops) {
          return res.status(400).json({ error: "Security validation failed: XDR transfer amount does not match requested withdrawal." });
        }
        const expectedDest = recipientDetails?.walletAddress || recipientDetails?.address;
        if (!isCrossChain && expectedDest && xdrTo !== expectedDest) {
          return res.status(400).json({ error: "Security validation failed: XDR destination mismatch." });
        }
      } catch (parseErr: any) {
        return res.status(400).json({ error: `Invalid transaction XDR: ${parseErr.message}` });
      }

      // =========================================================
      // 2. ATOMIC WRITE-AHEAD LOG (Prevents Concurrent Double-Spends)
      // =========================================================
      const createdTx = await db.transaction(async (txDB) => {
        const updatedUser = await txDB.update(users)
          .set({ balance: sql`CAST(${users.balance} AS NUMERIC) - ${totalDeduction}` })
          .where(and(
            eq(users.id, userId),
            sql`CAST(${users.balance} AS NUMERIC) >= ${totalDeduction}`
          ))
          .returning();

        if (updatedUser.length === 0) {
          throw new Error("Insufficient balance or concurrent transaction conflict.");
        }

        const inserted = await txDB.insert(transactions).values({
          userId: userId,
          type: "withdrawal",
          amount: parsedAmount.toString(),
          status: "processing",
          trackingState: isCrossChain ? "bridging" : "settled",
          description: `Crypto Withdrawal (${recipientDetails?.network || 'Stellar'})`,
          reference: referenceId,
          network: "crypto_transfer",
          fiatAmount: parsedAmount.toString(),
          fiatCurrency: "USDC",
          exchangeRate: "1.00",
          note: JSON.stringify(recipientDetails || {})
        }).returning();

        return inserted[0];
      });

      if (!createdTx) return res.status(500).json({ error: "Failed to log transaction intent." });

      // =========================================================
      // 3. EXECUTE SPONSORED FEE-BUMP ON SOROBAN
      // =========================================================
      let confirmedTxHash = "processing...";
      try {
        const sponsorSecret = process.env.SPONSOR_SECRET_KEY || process.env.PLATFORM_FUNDING_SECRET;
        if (!sponsorSecret) throw new Error("CRITICAL: SPONSOR_SECRET_KEY / PLATFORM_FUNDING_SECRET is missing");

        const sponsorKeypair = Keypair.fromSecret(sponsorSecret);
        const dynamicMaxFee = (BigInt(innerTx.fee) + 10000n + 500000n).toString();
        const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
          sponsorKeypair,
          dynamicMaxFee,
          innerTx,
          NETWORK_PASSPHRASE
        );
        feeBumpTx.sign(sponsorKeypair);

        const server = createSorobanServer();
        const sendResponse = await server.sendTransaction(feeBumpTx);

        if (sendResponse.status === "ERROR") throw new Error("Mempool rejected execution.");

        let txStatus = await server.getTransaction(sendResponse.hash);
        let attempts = 0;
        while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND && attempts < 20) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          txStatus = await server.getTransaction(sendResponse.hash);
          attempts++;
        }

        if (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
          throw new Error("RPC polling timeout waiting for finality.");
        }
        if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new Error(`Ledger failure: ${txStatus.status}`);
        }
        confirmedTxHash = sendResponse.hash;
      } catch (blockchainError: any) {
        const errorMsg = blockchainError.message || blockchainError.toString();
        logger.error({ err: errorMsg }, "Soroban Execution Failed");

        const isAmbiguousRPC =
          errorMsg.includes('429') ||
          errorMsg.toLowerCase().includes('timeout') ||
          errorMsg.includes('ECONNRESET') ||
          errorMsg.includes('503');

        if (isAmbiguousRPC) {
          await db.update(transactions).set({
            status: 'locked',
            trackingState: "manual_intervention_required",
            description: "RPC polling timeout. Awaiting on-chain verification."
          }).where(eq(transactions.id, createdTx.id));
          return res.status(504).json({ error: "Network congestion while verifying blockchain settlement. Your transaction is pending verification." });
        }

        await db.transaction(async (txDB) => {
          await txDB.update(users)
            .set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${totalDeduction}` })
            .where(eq(users.id, userId));
          await txDB.update(transactions)
            .set({ status: 'failed', description: `Failed: ${errorMsg}` })
            .where(eq(transactions.id, createdTx.id));
        });
        return res.status(500).json({ error: "Network execution failed. Your funds have been restored." });
      }

      // =========================================================
      // 4. COMMIT SUCCESS
      // =========================================================
      await db.update(transactions).set({
        status: isCrossChain ? "pending" : "completed",
        txHash: confirmedTxHash
      }).where(eq(transactions.id, createdTx.id));

      try {
        const formattedDate = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const rawAmount = parsedAmount.toString();
        const formattedFiatAmount = `${parsedAmount} USDC`;

        const emailResponse = await EmailService.sendWithdrawalSuccess(
          userRecord[0].email,
          rawAmount,
          formattedFiatAmount,
          referenceId,
          formattedDate
        );

        if (emailResponse && emailResponse.error) {
          console.error("❌ RESEND API REJECTED EMAIL:", emailResponse.error);
        }
      } catch (emailError) {
        console.error("❌ CRITICAL EMAIL EXECUTION ERROR:", emailError);
      }

      res.status(201).json({
        success: true,
        transactionId: createdTx.id,
        reference: referenceId,
        blockchainTxHash: confirmedTxHash,
        status: isCrossChain ? "pending" : "completed"
      });
    } catch (error: any) {
      if (error.message?.includes("Insufficient balance")) {
        return res.status(400).json({ error: error.message });
      }
      res.status(500).json({ error: "Internal server error during crypto withdrawal." });
    }
  },

  mintUsdc: async (req: Request, res: Response) => {
    try {
      if (IS_MAINNET || process.env.NODE_ENV === 'production') {
        return res.status(403).json({ error: "Forbidden: Faucet is disabled on Mainnet/production." });
      }

      const { destinationAddress, amount } = req.body;
      const parsedAmount = Number(amount);
      if (!destinationAddress || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: "Invalid destination address or amount." });
      }

      const adminSecret = process.env.PLATFORM_FUNDING_SECRET;
      if (!adminSecret) throw new Error("Missing PLATFORM_FUNDING_SECRET");

      const adminKeypair = Keypair.fromSecret(adminSecret);
      const server = createSorobanServer();
      const adminAccount = await server.getAccount(adminKeypair.publicKey());
      const contract = new Contract(USDC_CONTRACT_ID);
      const amountInStroops = BigInt(Math.round(parsedAmount * 10_000_000));

      const tx = new TransactionBuilder(adminAccount, {
        fee: "10000",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(
          contract.call(
            "mint",
            Address.fromString(destinationAddress).toScVal(),
            nativeToScVal(amountInStroops, { type: "i128" })
          )
        )
        .setTimeout(30)
        .build();

      const simulatedTx = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(simulatedTx)) {
        return res.status(400).json({ error: "Mint simulation failed." });
      }

      const assembledTx = rpc.assembleTransaction(tx, simulatedTx).build() as Transaction;
      assembledTx.sign(adminKeypair);
      const sendResponse = await server.sendTransaction(assembledTx);

      const userRecord = await db.select().from(users).where(eq(users.walletAddress, destinationAddress)).limit(1);
      if (userRecord.length > 0) {
        const user = userRecord[0];
        const newBalance = (parseFloat(user.balance || "0") + parsedAmount).toFixed(2);

        await db.update(users).set({ balance: newBalance }).where(eq(users.id, user.id));
        await db.insert(transactions).values({
          userId: user.id,
          type: "deposit",
          amount: parsedAmount.toString(),
          status: "completed",
          trackingState: "credited",
          description: "Dev Faucet Mint (Crypto)",
          reference: `DEV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          network: "crypto_transfer",
          txHash: sendResponse.hash
        });
      }

      return res.status(200).json({
        success: true,
        message: `Successfully minted ${parsedAmount} Testnet USDC`,
        txHash: sendResponse.hash
      });
    } catch (error: any) {
      logger.error({ err: error.message }, "Faucet Minting Error");
      res.status(500).json({ error: error.message });
    }
  }
};