import { Asset, Horizon, Networks, rpc } from "@stellar/stellar-sdk";

export const CIRCLE_MAINNET_USDC_ISSUER =
  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

export const CIRCLE_MAINNET_USDC_CONTRACT =
  "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

export const IS_MAINNET =
  (import.meta.env.VITE_STELLAR_NETWORK || "").toLowerCase() === "mainnet" ||
  import.meta.env.VITE_IS_MAINNET === "true";

export const NETWORK_PASSPHRASE = IS_MAINNET
  ? Networks.PUBLIC
  : Networks.TESTNET;

export const HORIZON_URL =
  import.meta.env.VITE_HORIZON_URL ||
  (IS_MAINNET
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org");

export const SOROBAN_RPC_URL =
  import.meta.env.VITE_SOROBAN_RPC_URL ||
  (IS_MAINNET
    ? "https://mainnet.sorobanrpc.com"
    : "https://soroban-testnet.stellar.org");

export const USDC_ISSUER = IS_MAINNET
  ? CIRCLE_MAINNET_USDC_ISSUER
  : import.meta.env.VITE_TESTNET_USDC_ISSUER ||
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export const USDC_CONTRACT_ID =
  import.meta.env.VITE_USDC_CONTRACT_ID ||
  (IS_MAINNET
    ? CIRCLE_MAINNET_USDC_CONTRACT
    : import.meta.env.VITE_TESTNET_USDC ||
      "CCRKWNDORTBX5XFCQIM7PZEH6AEBZSPYKAWOYL65DL3OYIXO65Y3UYGJ");

export const API_BASE = (
  import.meta.env.VITE_API_URL || "http://localhost:3001/api"
).replace(/\/+$/, "");

export const getUsdcAsset = (): Asset => new Asset("USDC", USDC_ISSUER);
export const createHorizonServer = () => new Horizon.Server(HORIZON_URL);
export const createSorobanServer = () => new rpc.Server(SOROBAN_RPC_URL);

export async function getDynamicHorizonFee(
  server = createHorizonServer()
): Promise<string> {
  try {
    const stats = await server.feeStats();
    const p90 = Number(stats.fee_charged?.p90 || 10000);
    return String(Math.max(p90, 1000));
  } catch {
    return "10000";
  }
}