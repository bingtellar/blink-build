import { useState, useEffect } from 'react';
import { API_BASE } from '../config/stellar';

export const useYieldOracle = () => {
  const [apy, setApy] = useState<number>(13.00);
  const [platformFee, setPlatformFee] = useState<string>("5.0");
  const [isLoading, setIsLoading] = useState<boolean>(true);

  useEffect(() => {
    const fetchYield = async () => {
      try {
        const response = await fetch(`${API_BASE}/yield-metrics`);
        if (!response.ok) throw new Error("Failed to fetch APY from backend.");

        const json = await response.json();
        if (json.success && json.data) {
          setApy(json.data.apy);
          setPlatformFee(json.data.platformFeePercent);
        }
      } catch (error) {
        console.error("[Oracle] Frontend failed to reach backend, using local fallback.", error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchYield();
    const interval = setInterval(fetchYield, 60000);
    return () => clearInterval(interval);
  }, []);

  return { apy, platformFee, isLoading };
};