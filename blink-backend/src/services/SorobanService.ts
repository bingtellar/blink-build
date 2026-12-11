import {
  Keypair,
  TransactionBuilder,
  rpc,
  Transaction,
  scValToNative,
  xdr,
  Contract,
  nativeToScVal,
  Address,
  Account,
} from "@stellar/stellar-sdk";
import {
  NETWORK_PASSPHRASE,
  buildClaimSignature,
  createHorizonServer,
  createSorobanServer,
} from "../config/stellar";
import { SequenceManager } from "./SequenceManager";

export class SorobanService {
  private static getSponsorKeypair(): Keypair {
    const secret = process.env.SPONSOR_SECRET_KEY;
    if (!secret) {
      throw new Error(
        "CRITICAL VULNERABILITY: SPONSOR_SECRET_KEY is missing from environment."
      );
    }
    return Keypair.fromSecret(secret);
  }

  public static async submitSponsoredTransaction(
    clientSignedXdr: string
  ): Promise<string> {
    const server = createSorobanServer();
    const sponsorKeypair = this.getSponsorKeypair();

    try {
      const innerTx = TransactionBuilder.fromXDR(
        clientSignedXdr,
        NETWORK_PASSPHRASE
      ) as Transaction;

      const innerResourceFee = BigInt(innerTx.fee);
      const standardBaseFee = 10000n;
      const surgeBuffer = 500000n;
      const dynamicMaxFee = (
        innerResourceFee +
        standardBaseFee +
        surgeBuffer
      ).toString();

      const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
        sponsorKeypair,
        dynamicMaxFee,
        innerTx,
        NETWORK_PASSPHRASE
      );

      feeBumpTx.sign(sponsorKeypair);
      const sendResponse = await server.sendTransaction(feeBumpTx);

      if (sendResponse.status === "ERROR" || (sendResponse as any).errorResult) {
        let decodedError = "Unknown On-Chain Error";
        const errorData = (sendResponse as any).errorResult;
        if (errorData) {
          try {
            const result =
              typeof errorData === "string"
                ? xdr.TransactionResult.fromXDR(errorData, "base64")
                : (errorData as any);
            decodedError = JSON.stringify(result, null, 2);
          } catch {
            decodedError = "Unparseable error XDR from network";
          }
        }
        throw new Error(
          `Network rejected transaction. Hash: ${sendResponse.hash}. \nDecoded Error: ${decodedError}`
        );
      }

      let txStatus = await server.getTransaction(sendResponse.hash);
      let attempts = 0;

      while (
        txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
        attempts < 15
      ) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        txStatus = await server.getTransaction(sendResponse.hash);
        attempts++;
      }

      if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        throw new Error(
          `Transaction failed on-chain with status: ${txStatus.status}`
        );
      }

      if (txStatus.returnValue) {
        return scValToNative(txStatus.returnValue) ?? "";
      }

      // Void contract calls (e.g., vault.cancel()) succeed with no return value
      return "";
    } catch (error) {
      console.error("Sponsored Transaction Failed:", error);
      throw error;
    }
  }

  public static async executeClaimTransaction(
    contractId: string,
    recipientAddress: string,
    otpSecret: string,
    principalAmount: string
  ): Promise<string> {
    const server = createSorobanServer();
    const horizon = createHorizonServer();
    const sponsorKeypair = this.getSponsorKeypair();
    const sponsorAddress = sponsorKeypair.publicKey();

    const MAX_RETRIES = 3;
    const amountInStroops = BigInt(
      Math.round(parseFloat(principalAmount) * 10_000_000)
    );

    const claimSignature = buildClaimSignature(
      contractId,
      recipientAddress,
      amountInStroops,
      otpSecret,
      amountInStroops
    );

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const vaultContract = new Contract(contractId);
        const accountInfo = await horizon.loadAccount(sponsorAddress);
        const account = new Account(sponsorAddress, accountInfo.sequence);

        const secretVal = nativeToScVal(claimSignature, { type: "bytes" });
        const recipientVal = Address.fromString(recipientAddress).toScVal();
        const amountVal = nativeToScVal(amountInStroops, { type: "i128" });

        const tx = new TransactionBuilder(account, {
          fee: "100000",
          networkPassphrase: NETWORK_PASSPHRASE,
        })
          .addOperation(
            vaultContract.call("claim", secretVal, recipientVal, amountVal)
          )
          .setTimeout(180)
          .build();

        const simulatedTx = await server.simulateTransaction(tx);

        if (!rpc.Api.isSimulationSuccess(simulatedTx)) {
          throw new Error(
            `Blockchain Simulation Failed: ${
              (simulatedTx as any).error ||
              "Vault may be time-locked or claim authorization is invalid."
            }`
          );
        }

        const assembledTx = rpc.assembleTransaction(tx, simulatedTx).build();
        assembledTx.sign(sponsorKeypair);

        const sendResponse = await server.sendTransaction(assembledTx);

        if (sendResponse.status === "ERROR") {
          let decodedError = JSON.stringify(sendResponse);
          const errorXdr =
            (sendResponse as any).errorResultXdr ||
            (sendResponse as any).errorResult;
          if (errorXdr) {
            try {
              const result =
                typeof errorXdr === "string"
                  ? xdr.TransactionResult.fromXDR(errorXdr, "base64")
                  : (errorXdr as any);
              decodedError = result.result().switch().name;
            } catch {
              // Keep JSON string
            }
          }
          throw new Error(
            `Pre-flight rejection. Hash: ${sendResponse.hash}. Reason: ${decodedError}`
          );
        }

        let txStatus = await server.getTransaction(sendResponse.hash);
        let pollAttempts = 0;

        while (
          txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
          pollAttempts < 20
        ) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          txStatus = await server.getTransaction(sendResponse.hash);
          pollAttempts++;
        }

        if (txStatus.status === rpc.Api.GetTransactionStatus.FAILED) {
          let exactReason = "Unknown ledger rejection";
          if (txStatus.resultXdr) {
            try {
              const result =
                typeof txStatus.resultXdr === "string"
                  ? xdr.TransactionResult.fromXDR(txStatus.resultXdr, "base64")
                  : (txStatus.resultXdr as any);
              exactReason = `Result: ${result.result().switch().name}`;
              if (result.result().switch().name === "txFailed") {
                const ops = result.result().results();
                if (ops && ops.length > 0) {
                  exactReason += ` | Op Error: ${ops[0].tr().switch().name}`;
                }
              }
            } catch {
              exactReason = "Could not extract result details";
            }
          }
          throw new Error(
            `Ledger Rejection (${exactReason}). Hash: ${sendResponse.hash}`
          );
        }

        if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new Error(
            `Transaction timed out or dropped from mempool. Status: ${txStatus.status}`
          );
        }

        return sendResponse.hash;
      } catch (error: any) {
        const errorString = String(error.message || "").toLowerCase();
        if (
          (errorString.includes("txbadseq") ||
            errorString.includes("bad_seq")) &&
          attempt < MAX_RETRIES
        ) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          continue;
        }
        throw error;
      }
    }

    throw new Error("Transaction failed after maximum retries.");
  }

  public static async simulateClaimPayout(
    contractId: string,
    recipientAddress: string,
    senderAddress: string,
    otpSecret: string,
    principalAmount: string
  ): Promise<{ exactUsdcOutput: number; senderYield: number }> {
    const server = createSorobanServer();
    const sponsorAddress = this.getSponsorKeypair().publicKey();

    try {
      const vaultContract = new Contract(contractId);
      // Read-only simulation: never burn SequenceManager cache
      const account = new Account(sponsorAddress, "0");

      const amountInStroops = BigInt(
        Math.round(parseFloat(principalAmount) * 10_000_000)
      );
      const claimSignature = buildClaimSignature(
        contractId,
        recipientAddress,
        amountInStroops,
        otpSecret,
        amountInStroops
      );

      const secretVal = nativeToScVal(claimSignature, { type: "bytes" });
      const recipientVal = Address.fromString(recipientAddress).toScVal();
      const amountVal = nativeToScVal(amountInStroops, { type: "i128" });

      const tx = new TransactionBuilder(account, {
        fee: "100000",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(
          vaultContract.call("claim", secretVal, recipientVal, amountVal)
        )
        .setTimeout(60)
        .build();

      const simulatedTx = await server.simulateTransaction(tx);

      if (!rpc.Api.isSimulationSuccess(simulatedTx)) {
        throw new Error(
          `Oracle Simulation Failed: ${
            (simulatedTx as any).error || "Vault is locked or claim invalid."
          }`
        );
      }

      let exactUsdcOutput = 0;
      let senderYield = 0;

      if (simulatedTx.events) {
        for (const evt of simulatedTx.events) {
          if (evt.event().type().name !== "contract") continue;

          const topics = evt.event().body().v0().topics();
          // SAC transfer events have 4 topics ([symbol("transfer"), from, to, asset_name])
          if (topics.length >= 3) {
            try {
              const eventName = scValToNative(topics[0]);
              if (eventName === "transfer") {
                const fromAddress = scValToNative(topics[1]);
                if (fromAddress !== contractId) continue;

                const toAddress = scValToNative(topics[2]);
                const rawData = scValToNative(evt.event().body().v0().data());
                const stroops =
                  typeof rawData === "object" && rawData !== null && "amount" in rawData
                    ? rawData.amount
                    : rawData;
                const parsedAmount = Number(stroops) / 10_000_000;

                if (toAddress === recipientAddress) {
                  exactUsdcOutput += parsedAmount;
                } else if (toAddress === senderAddress) {
                  senderYield += parsedAmount;
                }
              }
            } catch {
              // Skip non-transfer events
            }
          }
        }
      }

      if (exactUsdcOutput === 0) {
        exactUsdcOutput = parseFloat(principalAmount);
      }

      return { exactUsdcOutput, senderYield };
    } catch (error: any) {
      console.error("Oracle Simulation Error:", error.message);
      throw error;
    }
  }

  public static async executeCrankTransaction(
    contractId: string
  ): Promise<string> {
    const server = createSorobanServer();
    const horizon = createHorizonServer();
    const sponsorKeypair = this.getSponsorKeypair();

    try {
      const vaultContract = new Contract(contractId);
      const seqNum = await SequenceManager.getNextSequence(
        sponsorKeypair.publicKey(),
        horizon
      );
      const account = new Account(sponsorKeypair.publicKey(), seqNum);

      const tx = new TransactionBuilder(account, {
        fee: "100000",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(vaultContract.call("prepare_for_settlement"))
        .setTimeout(60)
        .build();

      const preparedTx = (await server.prepareTransaction(tx)) as Transaction;
      preparedTx.sign(sponsorKeypair);

      const sendRes = await server.sendTransaction(preparedTx);

      if (sendRes.status === "PENDING") {
        const finalStatus = await this.pollTransactionStatus(
          server,
          sendRes.hash
        );
        if (finalStatus !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new Error(
            `Crank execution failed on-chain with status: ${finalStatus}`
          );
        }
      } else if (sendRes.status === "ERROR") {
        throw new Error("Transaction rejected by network immediately.");
      }

      return sendRes.hash;
    } catch (error: any) {
      const errorString = String(error?.response?.data || error.message || "");
      throw new Error(errorString);
    }
  }

  public static async pollTransactionStatus(
    server: rpc.Server,
    hash: string
  ): Promise<string> {
    let attempts = 0;
    const MAX_ATTEMPTS = 20;

    while (attempts < MAX_ATTEMPTS) {
      const txResponse = await server.getTransaction(hash);
      if (txResponse.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return txResponse.status;
      }
      if (txResponse.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(
          `Transaction Failed on-chain: ${JSON.stringify(txResponse)}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      attempts++;
    }

    throw new Error(`Transaction ${hash} timed out while polling the network.`);
  }
}