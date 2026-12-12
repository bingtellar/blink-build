// src/workers/yieldMonitor.ts
import cron from "node-cron";
import { rpc, Contract, Address, Keypair, TransactionBuilder, scValToNative, nativeToScVal, Account, xdr } from "@stellar/stellar-sdk";
import { eq, and, isNotNull, inArray } from "drizzle-orm";
import { db } from "../db";
import { escrows } from "../schema";
import { NETWORK_PASSPHRASE, USDC_CONTRACT_ID, createSorobanServer } from "../config/stellar";

const PLATFORM_FUNDING_SECRET = process.env.PLATFORM_FUNDING_SECRET;
const server = createSorobanServer();

// 🛡️ MUTEX LOCK: Prevents overlapping cron executions
let isMonitorRunning = false;

async function checkVaultYields() {
  if (isMonitorRunning) {
    console.warn("⚠️ [CRON] Yield Monitor is still processing. Skipping overlap.");
    return;
  }

  isMonitorRunning = true;
  console.log("🔍 [CRON] Running Blink Yield Monitor...");

  if (!PLATFORM_FUNDING_SECRET) {
    console.error("❌ PLATFORM_FUNDING_SECRET is missing. Cannot simulate RPC calls.");
    isMonitorRunning = false;
    return;
  }

  try {
    const simKeypair = Keypair.fromSecret(PLATFORM_FUNDING_SECRET);
    const account = new Account(simKeypair.publicKey(), "0");

    const activeVaults = await db.select().from(escrows).where(
      and(
        isNotNull(escrows.contractId),
        inArray(escrows.status, ["processing", "active", "Active"])
      )
    );

    if (activeVaults.length === 0) {
      console.log("⏸️ No active vaults found on-chain. Sleeping.");
      isMonitorRunning = false;
      return;
    }

    const BATCH_SIZE = 10;

    for (let i = 0; i < activeVaults.length; i += BATCH_SIZE) {
      const batch = activeVaults.slice(i, i + BATCH_SIZE);
      const alertsToSend: string[] = [];

      await Promise.all(batch.map(async (vault) => {
        if (!vault.contractId || vault.contractId.includes("MOCK")) return;

        try {
          const simRead = async (targetContractId: string, fn: string, ...args: xdr.ScVal[]) => {
            const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
              .addOperation(new Contract(targetContractId).call(fn, ...args))
              .setTimeout(30)
              .build();
            const sim = await server.simulateTransaction(tx);
            if (rpc.Api.isSimulationError(sim)) {
              throw new Error(sim.error || `Simulation failed for ${fn}`);
            }
            return sim.result?.retval ? scValToNative(sim.result.retval) : null;
          };

          // 1. Read on-chain escrow STATE for authoritative principal & DeFindex addresses
          let stateData: any = {};
          try {
            const entry = await server.getContractData(vault.contractId, xdr.ScVal.scvLedgerKeyContractInstance());
            if (entry) {
              const storageMap = entry.val.contractData().val().instance().storage();
              if (Array.isArray(storageMap)) {
                const stateEntry = storageMap.find((item: any) => {
                  try { return scValToNative(item.key()) === "STATE"; } catch { return false; }
                });
                if (stateEntry) stateData = scValToNative(stateEntry.val());
              }
            }
          } catch {
            // Fall back to DB metadata if instance read temporarily fails
          }

          const escrowScAddress = Address.fromString(vault.contractId).toScVal();

          // 2. Sum liquid USDC reserve + live DeFindex share valuation
          const rawLiquid = await simRead(USDC_CONTRACT_ID, "balance", escrowScAddress);
          const liquidUsdcStroops = rawLiquid !== null && rawLiquid !== undefined ? BigInt(String(rawLiquid)) : 0n;

          let vaultUsdcStroops = 0n;
          const defindexId = stateData.defindex_address || vault.defindexAddress || process.env.DEFINDEX_VAULT_ADDRESS;
          const shareTokenId = stateData.share_token_address || defindexId;

          if (defindexId && shareTokenId) {
            const rawShares = await simRead(shareTokenId, "balance", escrowScAddress);
            const shareStroops = rawShares !== null && rawShares !== undefined ? BigInt(String(rawShares)) : 0n;
            if (shareStroops > 0n) {
              const perShares = await simRead(
                defindexId,
                "get_asset_amounts_per_shares",
                nativeToScVal(shareStroops, { type: "i128" })
              );
              if (Array.isArray(perShares) && perShares.length > 0) {
                vaultUsdcStroops = BigInt(String(perShares[0]));
              }
            }
          }

          const currentTotalUsdc = Number(liquidUsdcStroops + vaultUsdcStroops) / 10_000_000;
          const onChainPrincipal = stateData.principal
            ? Number(BigInt(String(stateData.principal)) - BigInt(String(stateData.amount_claimed ?? 0))) / 10_000_000
            : 0;
          const dbPrincipal = Number(vault.principal) > 0 ? Number(vault.principal) : Number(vault.amountLocked || "0");
          const principalUsdc = onChainPrincipal > 0 ? onChainPrincipal : dbPrincipal;

          if (principalUsdc <= 0) return;

          const currentYield = Math.max(0, Number((currentTotalUsdc - principalUsdc).toFixed(7)));
          const previouslyRecordedYield = Number(vault.estimatedYield || "0");

          if (currentYield - previouslyRecordedYield >= 0.0000001) {
            console.log(`📈 Yield detected on ${vault.contractId}: +${currentYield.toFixed(7)} USDC`);

            await db.update(escrows)
              .set({ estimatedYield: currentYield.toFixed(7) })
              .where(eq(escrows.id, vault.id));

            // Alert Telegram on each $0.01 milestone (or first 0.0001+ accrual) without spamming every cron tick
            const crossedCent = Math.floor(currentYield * 100) > Math.floor(previouslyRecordedYield * 100);
            const firstMeaningfulTick = previouslyRecordedYield < 0.0001 && currentYield >= 0.0001;
            if (crossedCent || firstMeaningfulTick) {
              alertsToSend.push(
                `📈 *Blink Yield Update!*\n\n` +
                `Vault ID: \`${vault.id.substring(0, 8)}...\`\n` +
                `Contract: \`${vault.contractId}\`\n` +
                `Principal: *${principalUsdc} USDC*\n` +
                `Yield Earned: *+${currentYield.toFixed(6)} USDC* 🚀`
              );
            }
          }
        } catch (vaultError: any) {
          console.error(`❌ RPC Read Failed for vault ${vault.id}:`, vaultError?.message || vaultError);
        }
      }));

      for (const alert of alertsToSend) {
        await sendTelegramAlert(alert);
        await new Promise(resolve => setTimeout(resolve, 1500));
      }

      if (i + BATCH_SIZE < activeVaults.length) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  } catch (globalError) {
    console.error("🚨 Yield Monitor DB/Auth crashed:", globalError);
  } finally {
    isMonitorRunning = false;
  }
}

async function sendTelegramAlert(message: string) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) return;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'Markdown'
      })
    });
  } catch (e) {
    console.error("Failed to send Telegram alert", e);
  }
}

export function startYieldMonitor() {
  cron.schedule('0 * * * *', () => {
    checkVaultYields();
  });
  console.log("⏱️ Yield Monitor scheduled.");
}