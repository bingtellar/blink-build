import { Request, Response } from 'express';
import { rpc, Contract, Address, Account, scValToNative, TransactionBuilder, Keypair, xdr } from '@stellar/stellar-sdk';
import { db } from '../db';
import { escrows } from '../schema';
import { eq } from 'drizzle-orm';
import { logger } from '../logger';
import { NETWORK_PASSPHRASE, USDC_CONTRACT_ID, createSorobanServer } from '../config/stellar';

const server = createSorobanServer();

export const LedgerController = {
  getOnChainTruth: async (req: Request, res: Response) => {
    try {
      const claimId = req.params.claimId as string;

      const dbRecord = await db.select().from(escrows).where(eq(escrows.claimId, claimId)).limit(1);
      if (dbRecord.length === 0) {
        return res.status(404).json({ success: false, error: "Claim not found." });
      }

      const escrow = dbRecord[0];
      const contractId = escrow.contractId;

      const terminalStates = ['claim_canceled', 'claim_completed', 'claim_expired', 'failed'];
      const currentStatus = escrow.status?.toLowerCase() || '';

      if (terminalStates.includes(currentStatus)) {
        return res.status(200).json({
          success: true,
          data: {
            principal: 0,
            liveBalance: 0,
            recipientYieldShare: 0,
            status: currentStatus
          }
        });
      }

      if (!contractId) {
        return res.status(400).json({ success: false, error: "Vault Contract ID missing." });
      }

      let stateData: any = {};
      let totalBalance = 0;
      let remainingPrincipal = 0;

      try {
        const instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
        const entry = await server.getContractData(contractId, instanceKey);

        if (entry) {
          const instanceScVal = entry.val.contractData().val();
          const storageMap = instanceScVal.instance().storage();

          if (storageMap && Array.isArray(storageMap)) {
            const stateEntry = storageMap.find((item: any) => {
              try {
                return scValToNative(item.key()) === "STATE";
              } catch {
                return false;
              }
            });

            if (stateEntry) {
              stateData = scValToNative(stateEntry.val());
              remainingPrincipal = (Number(stateData.principal || 0) - Number(stateData.amount_claimed || 0)) / 10_000_000;
            } else {
              logger.debug(`[Ledger Verifier] STATE key not found inside the Vault's instance map.`);
            }
          }
        }
      } catch {
        logger.debug(`[Ledger Verifier] Vault Instance not found on-chain for ${contractId}. May be uninitialized.`);
      }

      try {
        const secret = process.env.SPONSOR_SECRET_KEY || process.env.TREASURY_SECRET || process.env.PLATFORM_FUNDING_SECRET;
        const simPublicKey = secret
          ? Keypair.fromSecret(secret).publicKey()
          : "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
        const simAccount = new Account(simPublicKey, "0");
        const usdc = new Contract(USDC_CONTRACT_ID);

        const tx = new TransactionBuilder(simAccount, {
          fee: "100",
          networkPassphrase: NETWORK_PASSPHRASE
        })
          .addOperation(usdc.call("balance", Address.fromString(contractId).toScVal()))
          .setTimeout(30)
          .build();

        const simResult = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationSuccess(simResult) && simResult.result) {
          const rawBalance = Number(scValToNative(simResult.result.retval));
          totalBalance = rawBalance / 10_000_000;
        }
      } catch {
        logger.debug(`[Ledger Verifier] USDC Balance check failed for ${contractId}.`);
      }

      let platformShare = 0;
      let recipientYield = 0;

      if (totalBalance > remainingPrincipal && remainingPrincipal > 0) {
        const totalYield = totalBalance - remainingPrincipal;
        const platformFeeBps = Number(stateData.platform_fee_bps || 500);

        platformShare = (totalYield * platformFeeBps) / 10_000;
        const netYield = totalYield - platformShare;

        const policyVal = stateData.yield_policy;
        const policy = typeof policyVal === "object" ? Object.keys(policyVal)[0] : policyVal?.toString();

        if (policy === "Split") {
          recipientYield = netYield / 2;
        } else if (policy === "Recipient") {
          recipientYield = netYield;
        }
      }

      const statusVal = stateData.status;
      const parsedStatus = typeof statusVal === "object" ? Object.keys(statusVal)[0] : (statusVal?.toString() || currentStatus);

      res.status(200).json({
        success: true,
        data: {
          principal: remainingPrincipal,
          liveBalance: totalBalance,
          recipientYieldShare: recipientYield,
          status: parsedStatus
        }
      });
    } catch (error: any) {
      const errorMsg = error.response?.data ? JSON.stringify(error.response.data) : (error.message || "Unknown RPC Exception");
      logger.error(`[Ledger Verifier] Execution Error: ${errorMsg}`);
      res.status(500).json({ success: false, error: "Failed to verify on-chain truth." });
    }
  }
};