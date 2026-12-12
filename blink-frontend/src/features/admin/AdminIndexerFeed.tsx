import React, { useEffect, useState, useCallback } from "react";
import { RefreshCw, ExternalLink, Activity, Layers, CheckCircle2, XCircle, RotateCcw, Settings } from "lucide-react";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

interface IndexedEvent {
  id: string;
  eventId: string;
  txHash: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  contractType: string;
  eventName: string;
  rawTopic: string;
  actorAddress: string | null;
  amountUsdc: string | null;
  feeUsdc: string | null;
  claimId: string | null;
  txExplorerUrl: string | null;
  contractExplorerUrl: string;
}

interface SubgraphResponse {
  success: boolean;
  network: string;
  factoryContractId: string | null;
  indexer: {
    status: string;
    lastLedger: number;
    latestRpcLedger: number;
    lagLedgers: number;
    trackedVaults: number;
    eventsIndexed: number;
    lastError: string | null;
    updatedAt: string | null;
  };
  summary: {
    totalEvents: number;
    EscrowCreated: number;
    VaultInitialized: number;
    EscrowClaimed: number;
    EscrowCancelled: number;
    Reverted: number;
    ConfigUpdated: number;
    totalVolumeUsdc: number;
    totalFeesUsdc: number;
  };
  events: IndexedEvent[];
}

const FILTERS = ["ALL", "EscrowCreated", "VaultInitialized", "EscrowClaimed", "EscrowCancelled", "Reverted", "ConfigUpdated"];

const badgeColor = (name: string) => {
  switch (name) {
    case "EscrowCreated":
    case "VaultInitialized":
      return "bg-blue-50 text-blue-700 border-blue-200";
    case "EscrowClaimed":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "EscrowCancelled":
      return "bg-amber-50 text-amber-700 border-amber-200";
    case "EscrowReclaimed":
    case "AdminCancelled":
    case "AdminClawback":
      return "bg-rose-50 text-rose-700 border-rose-200";
    case "ConfigUpdated":
      return "bg-purple-50 text-purple-700 border-purple-200";
    default:
      return "bg-gray-50 text-gray-700 border-gray-200";
  }
};

export const AdminIndexerFeed: React.FC = () => {
  const [data, setData] = useState<SubgraphResponse | null>(null);
  const [activeFilter, setActiveFilter] = useState("ALL");
  const [loading, setLoading] = useState(true);
  const [resyncing, setResyncing] = useState(false);

  const fetchFeed = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ limit: "75" });
      if (activeFilter !== "ALL") qs.set("eventName", activeFilter);
      const res = await fetch(`${API_BASE}/analytics/onchain-events?${qs.toString()}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success) setData(json);
      }
    } catch (err) {
      console.warn("Failed to fetch Soroban event feed:", err);
    } finally {
      setLoading(false);
    }
  }, [activeFilter]);

  useEffect(() => {
    setLoading(true);
    fetchFeed();
    const timer = setInterval(fetchFeed, 12000);
    return () => clearInterval(timer);
  }, [fetchFeed]);

  const handleResync = async () => {
    setResyncing(true);
    try {
      const token = localStorage.getItem("token") || localStorage.getItem("adminToken");
      await fetch(`${API_BASE}/admin/indexer/resync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ lookbackLedgers: 17000 }),
      });
      await fetchFeed();
    } finally {
      setResyncing(false);
    }
  };

  const shorten = (v?: string | null) =>
    v && v.length > 14 ? `${v.slice(0, 6)}...${v.slice(-6)}` : v || "—";

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-5 rounded-2xl border border-gray-200">
        <div>
          <div className="flex items-center gap-2">
            <Activity className="w-5 h-5 text-emerald-600" />
            <h2 className="text-lg font-bold text-gray-900">Soroban On-Chain Event Indexer</h2>
            <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 uppercase">
              {data?.network || "mainnet"} · {data?.indexer?.status || "syncing"}
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            Cursor Ledger: <span className="font-mono font-semibold text-gray-800">{data?.indexer?.lastLedger?.toLocaleString() || "—"}</span>
            {" · "}Lag: <span className="font-mono">{data?.indexer?.lagLedgers ?? 0} ledgers</span>
            {" · "}Tracked Vaults: <span className="font-mono">{data?.indexer?.trackedVaults ?? 0}</span>
          </p>
        </div>
        <button
          onClick={handleResync}
          disabled={resyncing}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl bg-gray-900 text-white hover:bg-gray-800 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${resyncing ? "animate-spin" : ""}`} />
          {resyncing ? "Backfilling RPC..." : "Resync 24h Ledgers"}
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { label: "EscrowCreated", val: data?.summary?.EscrowCreated ?? 0, icon: Layers },
          { label: "EscrowClaimed", val: data?.summary?.EscrowClaimed ?? 0, icon: CheckCircle2 },
          { label: "EscrowCancelled", val: data?.summary?.EscrowCancelled ?? 0, icon: XCircle },
          { label: "Reverted / Reclaimed", val: data?.summary?.Reverted ?? 0, icon: RotateCcw },
          { label: "ConfigUpdated", val: data?.summary?.ConfigUpdated ?? 0, icon: Settings },
        ].map((card) => (
          <div key={card.label} className="bg-white p-4 rounded-xl border border-gray-200">
            <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
              <span>{card.label}</span>
              <card.icon className="w-4 h-4 text-gray-400" />
            </div>
            <div className="text-2xl font-bold text-gray-900 tabular-nums">{card.val}</div>
          </div>
        ))}
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => setActiveFilter(f)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
              activeFilter === f
                ? "bg-gray-900 text-white border-gray-900"
                : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Events Table */}
      <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider">
              <tr>
                <th className="px-4 py-3">Event</th>
                <th className="px-4 py-3">Ledger</th>
                <th className="px-4 py-3">Contract / Claim</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3 text-right">Amount (USDC)</th>
                <th className="px-4 py-3 text-right">Fee (USDC)</th>
                <th className="px-4 py-3">Timestamp</th>
                <th className="px-4 py-3 text-right">Proof</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading && !data ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-gray-400">
                    Querying Soroban event subgraph...
                  </td>
                </tr>
              ) : !data?.events?.length ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-gray-400">
                    No indexed events match this filter yet.
                  </td>
                </tr>
              ) : (
                data.events.map((ev) => (
                  <tr key={ev.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-md font-semibold border ${badgeColor(ev.eventName)}`}>
                        {ev.eventName}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-gray-700">{ev.ledger.toLocaleString()}</td>
                    <td className="px-4 py-3">
                      <a
                        href={ev.contractExplorerUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-blue-600 hover:underline"
                      >
                        {shorten(ev.contractId)}
                      </a>
                      {ev.claimId && (
                        <span className="ml-1.5 text-[11px] text-gray-500 uppercase">({ev.claimId})</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-gray-600">{shorten(ev.actorAddress)}</td>
                    <td className="px-4 py-3 text-right font-mono font-semibold text-gray-900">
                      {ev.amountUsdc ? Number(ev.amountUsdc).toFixed(4) : "—"}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-emerald-700">
                      {ev.feeUsdc ? Number(ev.feeUsdc).toFixed(4) : "—"}
                    </td>
                    <td className="px-4 py-3 text-gray-500">
                      {new Date(ev.ledgerClosedAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {ev.txExplorerUrl ? (
                        <a
                          href={ev.txExplorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-emerald-700 font-semibold hover:underline"
                        >
                          Explorer <ExternalLink className="w-3 h-3" />
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default AdminIndexerFeed;