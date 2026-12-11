import { rpc, Keypair, TransactionBuilder, Contract, Address, nativeToScVal } from '@stellar/stellar-sdk';
import {
  NETWORK_PASSPHRASE,
  USDC_CONTRACT_ID,
  createSorobanServer,
} from '../config/stellar';

export class SorobanService {
  /**
   * Builds, simulates, and signs a USDC transfer, then returns it as an XDR string
   * for the backend to pay the gas fee (Fee Bump).
   */
  static async buildAndSignTransferXDR(secretKey: string, toAddress: string, amount: string): Promise<string> {
    try {
      if (!secretKey || !secretKey.startsWith('S') || secretKey.length !== 56) {
        throw new Error("Invalid Stellar Secret Key format.");
      }

      const server = createSorobanServer();
      const sourceKeypair = Keypair.fromSecret(secretKey);
      const sourceAddress = sourceKeypair.publicKey();

      const account = await server.getAccount(sourceAddress);
      const contract = new Contract(USDC_CONTRACT_ID);
      const amountInStroops = BigInt(Math.round(parseFloat(amount) * 10_000_000));

      const tx = new TransactionBuilder(account, {
        fee: "10000",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(contract.call(
          "transfer",
          Address.fromString(sourceAddress).toScVal(),
          Address.fromString(toAddress).toScVal(),
          nativeToScVal(amountInStroops, { type: "i128" })
        ))
        .setTimeout(900)
        .build();

      const simulatedTx = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(simulatedTx)) {
        console.error("🚨 DETAILED SIMULATION ERROR:", JSON.stringify(simulatedTx, null, 2));
        throw new Error(`Blockchain Simulation Failed: ${simulatedTx.error || "Check browser console for the exact Soroban error."}`);
      }

      const assembledTx = rpc.assembleTransaction(tx, simulatedTx).build();
      assembledTx.sign(sourceKeypair);

      return assembledTx.toXDR();
    } catch (error: any) {
      console.error("❌ XDR Build Error:", error);
      throw new Error(error.message || "Failed to build transaction payload.");
    }
  }
}