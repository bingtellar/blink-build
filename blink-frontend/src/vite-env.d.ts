/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_STELLAR_NETWORK?: string;
  readonly VITE_IS_MAINNET?: string;
  readonly VITE_HORIZON_URL?: string;
  readonly VITE_SOROBAN_RPC_URL?: string;
  readonly VITE_USDC_CONTRACT_ID?: string;
  readonly VITE_TESTNET_USDC?: string;
  readonly VITE_TESTNET_USDC_ISSUER?: string;
  readonly VITE_TREASURY_ADDRESS?: string;
  [key: string]: any;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}