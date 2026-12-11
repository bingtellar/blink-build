import { useState, useEffect } from 'react';
import { createHorizonServer, getUsdcAsset } from '../config/stellar';

export const useLiveVault = (walletAddress?: string) => {
  const [balances, setBalances] = useState<{ xlm: string; usdc: string | null }>({ xlm: "0.00", usdc: null });
  const [hasUsdcTrustline, setHasUsdcTrustline] = useState(true);
  const [isSyncing, setIsSyncing] = useState(true);

  useEffect(() => {
    if (!walletAddress) {
      setIsSyncing(false);
      return;
    }

    const fetchBalances = async () => {
      try {
        const horizonServer = createHorizonServer();
        const account = await horizonServer.loadAccount(walletAddress);
        const expectedUsdcIssuer = getUsdcAsset().getIssuer();

        const xlmData = account.balances.find((b: any) => b.asset_type === 'native');
        const usdcData = account.balances.find(
          (b: any) => b.asset_code === 'USDC' && b.asset_issuer === expectedUsdcIssuer
        );

        setBalances({
          xlm: xlmData ? parseFloat(xlmData.balance).toFixed(2) : "0.00",
          usdc: usdcData ? parseFloat(usdcData.balance).toFixed(2) : null
        });

        setHasUsdcTrustline(!!usdcData);
      } catch (error: any) {
        if (error?.response?.status === 404) {
          setBalances({ xlm: "0.00", usdc: null });
          setHasUsdcTrustline(false);
          return;
        }
        console.warn("Horizon network sync skipped.");
      } finally {
        setIsSyncing(false);
      }
    };

    fetchBalances();

    let syncTimeout: ReturnType<typeof setTimeout>;

    const handleOnChainSync = () => {
      clearTimeout(syncTimeout);
      syncTimeout = setTimeout(() => {
        fetchBalances();
      }, 2000);
    };

    window.addEventListener('BLINK_ONCHAIN_SYNC', handleOnChainSync);
    const interval = setInterval(fetchBalances, 60000);

    return () => {
      clearTimeout(syncTimeout);
      clearInterval(interval);
      window.removeEventListener('BLINK_ONCHAIN_SYNC', handleOnChainSync);
    };
  }, [walletAddress]);

  return { balances, hasUsdcTrustline, isSyncing };
};