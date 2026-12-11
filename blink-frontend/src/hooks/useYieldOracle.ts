import { useState, useEffect } from 'react';
import { API_BASE } from '../config/stellar';

export const useYieldOracle = () => {
  const [apy, setApy] = useState<number | null>(null);
  const [platformFee, setPlatformFee] = useState<string>("5.0");
  const [isLive, setIsLive] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  useEffect(() => {
    const fetchYield = async () => {
      try {
        const response = await fetch(`${API_BASE}/yield-metrics`);
        if (!response.ok) throw new Error("Failed to fetch APY from backend.");

        const json = await response.json();
        if (json.success && json.data) {
          setApy(typeof json.data.apy === 'number' ? json.data.apy : null);
          setPlatformFee(json.data.platformFeePercent ?? "5.0");
          setIsLive(Boolean(json.data.isLive));
        }
      } catch (error) {
        console.error("[Oracle] Frontend failed to reach backend; withholding APY display.", error);
        setApy(null);
        setIsLive(false);
      } finally {
        setIsLoading(false);
      }
    };

    fetchYield();
    const interval = setInterval(fetchYield, 60000);
    return () => clearInterval(interval);
  }, []);

  return { apy, platformFee, isLive, isLoading };
};