import { useState, useEffect, useCallback } from 'react';
import { rpc, Contract, Address, Account, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE, createSorobanServer } from '../config/stellar';

export function useSorobanBalance(accountId: string | undefined, tokenContractId: string) {
  const [liveBalance, setLiveBalance] = useState<string | null>(null);
  const [isFetching, setIsFetching] = useState(true);

  const fetchBalance = useCallback(async (validAccountId: string, validTokenId: string) => {
    try {
      const server = createSorobanServer();
      const tokenContract = new Contract(validTokenId);
      const dummyAccount = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");

      const tx = new TransactionBuilder(dummyAccount, { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
        .addOperation(tokenContract.call("balance", new Address(validAccountId).toScVal()))
        .setTimeout(30)
        .build();

      const simResponse = await server.simulateTransaction(tx);

      if (rpc.Api.isSimulationSuccess(simResponse) && simResponse.result) {
        const stroops = scValToNative(simResponse.result.retval);
        const formatted = (Number(stroops) / 10_000_000).toString();
        setLiveBalance(formatted);
      }
    } catch {
      console.warn("🚨 Soroban RPC fetch skipped. Relying on API database state.");
    } finally {
      setIsFetching(false);
    }
  }, []);

  useEffect(() => {
    if (!accountId || !tokenContractId) {
      setIsFetching(false);
      return;
    }

    fetchBalance(accountId, tokenContractId);

    let syncTimeout: ReturnType<typeof setTimeout>;

    const handleOnChainSync = () => {
      clearTimeout(syncTimeout);
      syncTimeout = setTimeout(() => {
        fetchBalance(accountId, tokenContractId);
      }, 2000);
    };

    window.addEventListener('BLINK_ONCHAIN_SYNC', handleOnChainSync);
    const interval = setInterval(() => fetchBalance(accountId, tokenContractId), 60000);

    return () => {
      clearTimeout(syncTimeout);
      clearInterval(interval);
      window.removeEventListener('BLINK_ONCHAIN_SYNC', handleOnChainSync);
    };
  }, [accountId, tokenContractId, fetchBalance]);

  return { liveBalance, isFetching };
}