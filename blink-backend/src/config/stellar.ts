import crypto from "crypto";
import { Address, Asset, Horizon, Keypair, Networks, rpc } from "@stellar/stellar-sdk";

export const CIRCLE_MAINNET_USDC_ISSUER =
  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

export const IS_MAINNET =
  (process.env.STELLAR_NETWORK || "").toLowerCase() === "mainnet" ||
  process.env.IS_MAINNET === "true";

export const NETWORK_PASSPHRASE = IS_MAINNET
  ? Networks.PUBLIC
  : Networks.TESTNET;

export const HORIZON_URL =
  process.env.HORIZON_URL ||
  (IS_MAINNET
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org");

const rawRpcUrl =
  process.env.SOROBAN_RPC_URL ||
  process.env.STELLAR_RPC_URL ||
  (IS_MAINNET ? "" : "https://soroban-testnet.stellar.org");

if (IS_MAINNET && !rawRpcUrl) {
  throw new Error("FATAL: SOROBAN_RPC_URL must be set when STELLAR_NETWORK=mainnet.");
}
export const SOROBAN_RPC_URL = rawRpcUrl;

export const USDC_ISSUER = IS_MAINNET
  ? CIRCLE_MAINNET_USDC_ISSUER
  : process.env.TESTNET_USDC_ISSUER ||
    process.env.USDC_ISSUER ||
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export const USDC_CONTRACT_ID =
  process.env.USDC_CONTRACT_ID ||
  (IS_MAINNET
    ? "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75" // Circle Mainnet USDC SAC
    : process.env.TESTNET_USDC ||
      "CCRKWNDORTBX5XFCQIM7PZEH6AEBZSPYKAWOYL65DL3OYIXO65Y3UYGJ");

export const getUsdcAsset = (): Asset => new Asset("USDC", USDC_ISSUER);
export const createHorizonServer = () => new Horizon.Server(HORIZON_URL);
export const createSorobanServer = () => new rpc.Server(SOROBAN_RPC_URL);

function getClaimPepper(): string {
  const pepper = process.env.CLAIM_SIGNING_PEPPER;
  if (!pepper || pepper.length < 32) {
    throw new Error(
      "FATAL: CLAIM_SIGNING_PEPPER (>=32 hex chars) must be set in environment."
    );
  }
  return pepper;
}

export function deriveClaimKeypair(
  claimCode: string,
  principalStroops: bigint | string
): Keypair {
  const seed = crypto
    .createHmac("sha256", getClaimPepper())
    .update(`blink:v3:${String(claimCode).trim()}:${String(principalStroops)}`)
    .digest();
  return Keypair.fromRawEd25519Seed(seed);
}

export function deriveClaimPublicKeyHex(
  claimCode: string,
  principalStroops: bigint | string
): string {
  return deriveClaimKeypair(claimCode, principalStroops)
    .rawPublicKey()
    .toString("hex");
}

/**
 * Signs (vault_address.to_xdr || recipient.to_xdr || amount_i128_be)
 * byte-for-byte identical to BlinkVault::claim() on Soroban.
 */
export function buildClaimSignature(
  contractId: string,
  recipientAddress: string,
  amountStroops: bigint,
  claimCode: string,
  principalStroops: bigint
): Buffer {
  if (amountStroops <= 0n) {
    throw new Error("Claim amount must be greater than zero.");
  }
  const claimKeypair = deriveClaimKeypair(claimCode, principalStroops);
  const vaultXdr = Address.fromString(contractId).toScVal().toXDR();
  const recipientXdr = Address.fromString(recipientAddress).toScVal().toXDR();

  const amountBuf = Buffer.alloc(16);
  amountBuf.writeBigUInt64BE(amountStroops >> 64n, 0);
  amountBuf.writeBigUInt64BE(amountStroops & 0xffffffffffffffffn, 8);

  const payload = Buffer.concat([vaultXdr, recipientXdr, amountBuf]);
  return claimKeypair.sign(payload);
}