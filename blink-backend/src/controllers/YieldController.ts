import { Request, Response } from 'express';
import { logger } from '../logger';
import { DefindexSDK, SupportedNetworks } from '@defindex/sdk';
import { IS_MAINNET } from '../config/stellar';

const STROOPS_PER_USDC = 10_000_000;
const CACHE_TTL_MS = 60_000; // 60s in-memory cache to protect DeFindex API quota
const REQUEST_TIMEOUT_MS = 4_000;
const BLINK_PLATFORM_FEE_PERCENT = "5.0"; // Matches BlinkFactory platform_fee_bps = 500
const DEFINDEX_BASE_URL = (process.env.DEFINDEX_API_URL || 'https://api.defindex.io').replace(/\/+$/, '');

const DEFINDEX_NETWORK = IS_MAINNET ? SupportedNetworks.MAINNET : SupportedNetworks.TESTNET;
const DEFINDEX_NETWORK_QUERY = IS_MAINNET ? 'mainnet' : 'testnet';

let cachedMetrics: { data: YieldMetricsPayload; expiresAt: number } | null = null;

interface YieldMetricsPayload {
  asset: string;
  protocol: string;
  apy: number | null;
  apySource: 'vault_7d' | 'strategy_7d' | 'strategy_30d' | 'none';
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
    baseUrl: DEFINDEX_BASE_URL,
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

  return parseFiniteNumber(vaultInfo?.totalAssets ?? vaultInfo?.tvl);
}

function extractPrimaryStrategyAddress(vaultInfo: any): string | null {
  const strategies = vaultInfo?.assets?.[0]?.strategies;
  if (Array.isArray(strategies) && strategies.length > 0) {
    const active = strategies.find((s: any) => !s?.paused && s?.address) || strategies[0];
    if (active?.address) return String(active.address);
  }
  const alloc = vaultInfo?.totalManagedFunds?.[0]?.strategy_allocations?.[0]?.strategy_address;
  return alloc ? String(alloc) : (process.env.DEFINDEX_STRATEGY_ADDRESS || null);
}

async function fetchStrategyFallbackApy(
  strategyAddress: string,
  vaultFeeBps: number,
  apiKey: string
): Promise<{ apy: number; source: 'strategy_7d' | 'strategy_30d' } | null> {
  const res = await withTimeout(
    fetch(`${DEFINDEX_BASE_URL}/strategies?network=${DEFINDEX_NETWORK_QUERY}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }),
    REQUEST_TIMEOUT_MS,
    'DeFindex getStrategies'
  );

  if (!res.ok) {
    throw new Error(`DeFindex /strategies HTTP ${res.status}`);
  }

  const payload: any = await res.json();
  const list: any[] = Array.isArray(payload)
    ? payload
    : (payload?.strategies || payload?.data || []);

  const matched = list.find((s: any) => s?.address === strategyAddress);
  if (!matched) return null;

  // /strategies returns decimal ratios (e.g. "0.01927" = 1.93%), unlike /vault/{id}/apy
  const apy7dDecimal = parseFiniteNumber(matched.apy7d);
  const apy30dDecimal = parseFiniteNumber(matched.apy30d);

  const chosenDecimal = apy7dDecimal !== null ? apy7dDecimal : apy30dDecimal;
  if (chosenDecimal === null) return null;

  const netVaultMultiplier = Math.max(0, 1 - vaultFeeBps / 10_000);
  const netApyPercent = Number((chosenDecimal * 100 * netVaultMultiplier).toFixed(2));

  return {
    apy: netApyPercent,
    source: apy7dDecimal !== null ? 'strategy_7d' : 'strategy_30d',
  };
}

export const YieldController = {
  getMetrics: async (_req: Request, res: Response) => {
    const now = Date.now();
    if (cachedMetrics && cachedMetrics.expiresAt > now) {
      return res.status(200).json({ success: true, data: cachedMetrics.data });
    }

    try {
      const vaultAddress = process.env.DEFINDEX_VAULT_ADDRESS;
      const apiKey = process.env.DEFINDEX_API_KEY;
      if (!vaultAddress || !apiKey) {
        throw new Error("Missing DEFINDEX_VAULT_ADDRESS or DEFINDEX_API_KEY environment variable.");
      }

      const defindexSdk = getDefindexSdk();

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

      const rawVaultFeeBps = parseFiniteNumber(vaultInfo?.feesBps?.vaultFee) ?? 0;
      const vaultFeePercent = (rawVaultFeeBps / 100).toFixed(1);
      const liveTvl = extractTvlUsdc(vaultInfo);

      // Tier 1: Realized 7-day vault APY (returned directly as percentage, e.g. 5.42 = 5.42%)
      const parsedVaultApy =
        parseFiniteNumber(apyData?.apyPercent) ??
        parseFiniteNumber(apyData?.apy) ??
        parseFiniteNumber(vaultInfo?.apy);

      let liveApy: number | null = parsedVaultApy !== null ? Number(parsedVaultApy.toFixed(2)) : null;
      let apySource: YieldMetricsPayload['apySource'] = liveApy !== null ? 'vault_7d' : 'none';

      // Tier 2: While new vault builds 7-day PPS history, fall back to live underlying strategy APY
      if (liveApy === null) {
        const strategyAddr = extractPrimaryStrategyAddress(vaultInfo);
        if (strategyAddr) {
          try {
            const strat = await fetchStrategyFallbackApy(strategyAddr, rawVaultFeeBps, apiKey);
            if (strat) {
              liveApy = strat.apy;
              apySource = strat.source;
            }
          } catch (stratErr: any) {
            logger.warn(
              { err: stratErr?.message || stratErr },
              "[Oracle] Strategy APY fallback unavailable; failing closed with null APY."
            );
          }
        }
      }

      const data: YieldMetricsPayload = {
        asset: "USDC",
        protocol: "DeFindex via Blend",
        apy: liveApy,
        apySource,
        tvl: liveTvl !== null ? liveTvl : 0,
        platformFeePercent: BLINK_PLATFORM_FEE_PERCENT,
        vaultFeePercent,
        network: IS_MAINNET ? 'mainnet' : 'testnet',
        isLive: liveApy !== null,
        lastUpdated: new Date().toISOString(),
      };

      cachedMetrics = { data, expiresAt: now + CACHE_TTL_MS };
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      logger.warn(
        { err: error?.response?.data || error?.message || error },
        "[Oracle] DeFindex API unavailable. Serving stale cache or null APY."
      );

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
          protocol: "DeFindex via Blend",
          apy: null,
          apySource: 'none',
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