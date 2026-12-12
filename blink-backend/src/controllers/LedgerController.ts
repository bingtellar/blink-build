import { Request, Response } from 'express';
import { rpc, Contract, Address, Account, scValToNative, nativeToScVal, TransactionBuilder, Keypair, xdr } from '@stellar/stellar-sdk';
import { db } from '../db';
import { escrows } from '../schema';
import { eq } from 'drizzle-orm';
import { logger } from '../logger';
import { NETWORK_PASSPHRASE, USDC_CONTRACT_ID, createSorobanServer } from '../config/stellar';

const server = createSorobanServer();

const decodeSorobanEnum = (val: any, fallback = ''): string => {
  if (Array.isArray(val) && val.length > 0) return String(val[0]);
  if (val && typeof val === 'object') return Object.keys(val)[0] || fallback;
  return val ? String(val) : fallback;
};

const simulateRead = async (simAccount: Account, contractId: string, fn: string, ...args: xdr.ScVal[]) => {
  const tx = new TransactionBuilder(simAccount, {
    fee: "100",
    networkPassphrase: NETWORK_PASSPHRASE
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationSuccess(simResult) && simResult.result?.retval) {
    return scValToNative(simResult.result.retval);
  }
  return null;
};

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
            liquidReserve: 0,
            defindexValue: 0,
            vaultShares: 0,
            liveBalance: 0,
            totalYield: 0,
            yieldStroops: "0",
            recipientYieldShare: 0,
            defindexVaultAddress: escrow.defindexAddress || null,
            verifiedAt: new Date().toISOString(),
            status: currentStatus
          }
        });
      }

      if (!contractId) {
        return res.status(400).json({ success: false, error: "Vault Contract ID missing." });
      }

      let stateData: any = {};
      const fallbackPrincipal = Number(escrow.principal) > 0 ? Number(escrow.principal) : Number(escrow.amountLocked || 0);
      let remainingPrincipalStroops = BigInt(Math.round(fallbackPrincipal * 10_000_000));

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
              const onChainPrincipal = BigInt(String(stateData.principal ?? 0));
              const onChainClaimed = BigInt(String(stateData.amount_claimed ?? 0));
              if (onChainPrincipal > 0n) {
                remainingPrincipalStroops = onChainPrincipal > onChainClaimed
                  ? onChainPrincipal - onChainClaimed
                  : 0n;
              }
            }
          }
        }
      } catch {
        logger.debug(`[Ledger Verifier] Vault Instance not found on-chain for ${contractId}. May be uninitialized.`);
      }

      let liquidUsdcStroops = 0n;
      let vaultUsdcStroops = 0n;
      let vaultShareStroops = 0n;
      const defindexId: string | null =
        stateData.defindex_address || escrow.defindexAddress || process.env.DEFINDEX_VAULT_ADDRESS || null;

      try {
        const secret = process.env.SPONSOR_SECRET_KEY || process.env.TREASURY_SECRET || process.env.PLATFORM_FUNDING_SECRET;
        const simPublicKey = secret
          ? Keypair.fromSecret(secret).publicKey()
          : "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
        const simAccount = new Account(simPublicKey, "0");
        const escrowScAddress = Address.fromString(contractId).toScVal();

        const rawLiquid = await simulateRead(simAccount, USDC_CONTRACT_ID, "balance", escrowScAddress);
        if (rawLiquid !== null && rawLiquid !== undefined) {
          liquidUsdcStroops = BigInt(String(rawLiquid));
        }

        const shareTokenId = stateData.share_token_address || defindexId;

        if (defindexId && shareTokenId) {
          const rawShares = await simulateRead(simAccount, shareTokenId, "balance", escrowScAddress);
          vaultShareStroops = rawShares !== null && rawShares !== undefined ? BigInt(String(rawShares)) : 0n;

          if (vaultShareStroops > 0n) {
            const perShares = await simulateRead(
              simAccount,
              defindexId,
              "get_asset_amounts_per_shares",
              nativeToScVal(vaultShareStroops, { type: "i128" })
            );
            if (Array.isArray(perShares) && perShares.length > 0) {
              vaultUsdcStroops = BigInt(String(perShares[0]));
            }
          }
        }
      } catch {
        logger.debug(`[Ledger Verifier] On-chain balance/vault read failed for ${contractId}.`);
      }

      const totalStroops = liquidUsdcStroops + vaultUsdcStroops;
      const yieldStroops =
        remainingPrincipalStroops > 0n && totalStroops > remainingPrincipalStroops
          ? totalStroops - remainingPrincipalStroops
          : 0n;

      const remainingPrincipal = Number(remainingPrincipalStroops) / 10_000_000;
      const liquidReserve = Number(liquidUsdcStroops) / 10_000_000;
      const defindexValue = Number(vaultUsdcStroops) / 10_000_000;
      const vaultShares = Number(vaultShareStroops) / 10_000_000;
      const totalBalance = Number(totalStroops) / 10_000_000;
      const totalYield = Number(yieldStroops) / 10_000_000;

      let platformShare = 0;
      let recipientYield = 0;
      const policy = decodeSorobanEnum(stateData.yield_policy, "Sender");

      if (totalYield > 0) {
        const platformFeeBps = Number(stateData.platform_fee_bps || 500);
        platformShare = (totalYield * platformFeeBps) / 10_000;
        const netYield = totalYield - platformShare;

        if (policy === "Split") {
          recipientYield = netYield / 2;
        } else if (policy === "Recipient") {
          recipientYield = netYield;
        }
      }

      const parsedStatus = decodeSorobanEnum(stateData.status, currentStatus);

      res.status(200).json({
        success: true,
        data: {
          principal: Number(remainingPrincipal.toFixed(7)),
          liquidReserve: Number(liquidReserve.toFixed(7)),
          defindexValue: Number(defindexValue.toFixed(7)),
          vaultShares: Number(vaultShares.toFixed(7)),
          liveBalance: Number(totalBalance.toFixed(7)),
          totalYield: Number(totalYield.toFixed(7)),
          yieldStroops: yieldStroops.toString(),
          recipientYieldShare: Number(recipientYield.toFixed(7)),
          yieldPolicy: policy,
          defindexVaultAddress: defindexId,
          verifiedAt: new Date().toISOString(),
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