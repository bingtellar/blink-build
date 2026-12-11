import { Request, Response } from 'express';
import { logger } from '../logger';
import { DefindexSDK, SupportedNetworks } from '@defindex/sdk';
import { IS_MAINNET } from '../config/stellar';

const STROOPS_PER_USDC = 10_000_000;
const CACHE_TTL_MS = 60_000; // 60s in-memory cache to protect DeFindex API quota
const REQUEST_TIMEOUT_MS = 4_000;
const BLINK_PLATFORM_FEE_PERCENT = "5.0"; // Matches BlinkFactory platform_fee_bps = 500
const FALLBACK_APY_PERCENT = 13.12;

const DEFINDEX_NETWORK = IS_MAINNET ? SupportedNetworks.MAINNET : SupportedNetworks.TESTNET;

let cachedMetrics: { data: YieldMetricsPayload; expiresAt: number } | null = null;

interface YieldMetricsPayload {
  asset: string;
  protocol: string;
  apy: number;
  tvl: number;
  platformFeePercent: string;
  vaultFeePercent: string;
  network: 'mainnet' | 'testnet';
  isLive: boolean;
  lastUpdated: string;
}

function getDefindexSdk(): DefindexSDK {
  const apiKey = process.env.DEFINDEX_API_KEY;
  if (!apiKey) {
    throw new Error("Missing DEFINDEX_API_KEY environment variable.");
  }
  return new DefindexSDK({
    apiKey,
    baseUrl: process.env.DEFINDEX_API_URL || 'https://api.defindex.io',
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function extractTvlUsdc(vaultInfo: any): number | null {
  // Real DeFindex VaultInfoResponse returns totalManagedFunds[0].total_amount in 7-decimal stroops
  const managedList = vaultInfo?.totalManagedFunds;
  if (Array.isArray(managedList) && managedList.length > 0) {
    const rawStroops =
      managedList[0]?.total_amount ??
      managedList[0]?.totalAmount ??
      managedList[0]?.amount;
    const stroops = parseFiniteNumber(rawStroops);
    if (stroops !== null) {
      return Number((stroops / STROOPS_PER_USDC).toFixed(2));
    }
  }

  // Fallback for alternative/legacy payload shapes
  const directAssets = parseFiniteNumber(vaultInfo?.totalAssets ?? vaultInfo?.tvl);
  return directAssets;
}

export const YieldController = {
  getMetrics: async (_req: Request, res: Response) => {
    const now = Date.now();
    if (cachedMetrics && cachedMetrics.expiresAt > now) {
      return res.status(200).json({ success: true, data: cachedMetrics.data });
    }

    try {
      const vaultAddress = process.env.DEFINDEX_VAULT_ADDRESS;
      if (!vaultAddress) {
        throw new Error("Missing DEFINDEX_VAULT_ADDRESS environment variable.");
      }

      const defindexSdk = getDefindexSdk();

      // Both endpoints take the VAULT contract address (C...)
      const [apyResult, vaultInfoResult] = await Promise.allSettled([
        withTimeout(
          defindexSdk.getVaultAPY(vaultAddress, DEFINDEX_NETWORK),
          REQUEST_TIMEOUT_MS,
          'DeFindex getVaultAPY'
        ),
        withTimeout(
          defindexSdk.getVaultInfo(vaultAddress, DEFINDEX_NETWORK),
          REQUEST_TIMEOUT_MS,
          'DeFindex getVaultInfo'
        ),
      ]);

      const apyData: any = apyResult.status === 'fulfilled' ? apyResult.value : null;
      const vaultInfo: any = vaultInfoResult.status === 'fulfilled' ? vaultInfoResult.value : null;

      if (!apyData && !vaultInfo) {
        const apyErr = apyResult.status === 'rejected' ? apyResult.reason?.message : '';
        const infoErr = vaultInfoResult.status === 'rejected' ? vaultInfoResult.reason?.message : '';
        throw new Error(`Both DeFindex endpoints failed. APY: ${apyErr} | Info: ${infoErr}`);
      }

      // Prefer /vault/{id}/apy, then vaultInfo.apy, then safe fallback if brand-new vault has no history yet
      const parsedApy =
        parseFiniteNumber(apyData?.apyPercent) ??
        parseFiniteNumber(apyData?.apy) ??
        parseFiniteNumber(vaultInfo?.apy);

      const liveTvl = extractTvlUsdc(vaultInfo);

      const rawVaultFeeBps = parseFiniteNumber(vaultInfo?.feesBps?.vaultFee);
      const vaultFeePercent = rawVaultFeeBps !== null ? (rawVaultFeeBps / 100).toFixed(1) : "0.0";

      const data: YieldMetricsPayload = {
        asset: "USDC",
        protocol: "DeFindex via Blend",
        apy: parsedApy !== null ? Number(parsedApy.toFixed(2)) : FALLBACK_APY_PERCENT,
        tvl: liveTvl !== null ? liveTvl : 0,
        platformFeePercent: BLINK_PLATFORM_FEE_PERCENT,
        vaultFeePercent,
        network: IS_MAINNET ? 'mainnet' : 'testnet',
        isLive: true,
        lastUpdated: new Date().toISOString(),
      };

      cachedMetrics = { data, expiresAt: now + CACHE_TTL_MS };
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      logger.warn(
        { err: error?.response?.data || error?.message || error },
        "[Oracle] DeFindex API unavailable. Serving stale cache or safe fallback."
      );

      // Serve last-known-good live metrics if available before falling back to static defaults
      if (cachedMetrics) {
        return res.status(200).json({
          success: true,
          data: { ...cachedMetrics.data, isLive: false },
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          asset: "USDC",
          protocol: "DeFindex (Fallback)",
          apy: FALLBACK_APY_PERCENT,
          tvl: 0,
          platformFeePercent: BLINK_PLATFORM_FEE_PERCENT,
          vaultFeePercent: "0.0",
          network: IS_MAINNET ? 'mainnet' : 'testnet',
          isLive: false,
          lastUpdated: new Date().toISOString(),
        },
      });
    }
  },
};