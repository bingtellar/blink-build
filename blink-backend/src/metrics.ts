// Exposes Node runtime metrics, HTTP latency/error histograms, and live Blink protocol gauges 
// (active escrows, TVL, Soroban indexer lag, and Bingtellar fiat settlement success rate):

import type { Request, Response, NextFunction } from "express";
import client from "prom-client";
import { sql, eq } from "drizzle-orm";
import { db } from "./db";
import { escrows, transactions, indexerCursors, onchainEscrowEvents } from "./schema";
import { EscrowEventIndexer } from "./services/EscrowEventIndexer";
import { IS_MAINNET } from "./config/stellar";

export const metricsRegistry = new client.Registry();

metricsRegistry.setDefaultLabels({
  service: "blink-backend",
  network: IS_MAINNET ? "mainnet" : "testnet",
});

client.collectDefaultMetrics({ register: metricsRegistry });

export const httpRequestsTotal = new client.Counter({
  name: "blink_http_requests_total",
  help: "Total HTTP requests handled by Blink API",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new client.Histogram({
  name: "blink_http_request_duration_seconds",
  help: "HTTP request latency in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export const activeEscrowsGauge = new client.Gauge({
  name: "blink_active_escrows_count",
  help: "Number of active/ready escrows locked on Stellar",
  registers: [metricsRegistry],
});

export const activeEscrowTvlGauge = new client.Gauge({
  name: "blink_active_escrow_tvl_usdc",
  help: "Total USDC principal locked in active escrows",
  registers: [metricsRegistry],
});

export const indexerLastLedgerGauge = new client.Gauge({
  name: "blink_indexer_last_ledger",
  help: "Latest Stellar ledger processed by EscrowEventIndexer",
  registers: [metricsRegistry],
});

export const indexerLagLedgersGauge = new client.Gauge({
  name: "blink_indexer_lag_ledgers",
  help: "Ledger lag between Soroban RPC tip and EscrowEventIndexer cursor",
  registers: [metricsRegistry],
});

export const indexerEventsTotalGauge = new client.Gauge({
  name: "blink_indexer_events_indexed_total",
  help: "Total Soroban escrow events indexed in Postgres",
  labelNames: ["event_name"] as const,
  registers: [metricsRegistry],
});

export const fiatSuccessRateGauge = new client.Gauge({
  name: "blink_fiat_settlement_success_rate",
  help: "Percentage (0-100) of non-pending fiat on/off-ramp transactions settled",
  registers: [metricsRegistry],
});

export const dbHealthGauge = new client.Gauge({
  name: "blink_postgres_up",
  help: "1 if Postgres responds to health query, 0 otherwise",
  registers: [metricsRegistry],
});

const normalizeRoute = (req: Request): string => {
  if (req.route?.path) {
    return `${req.baseUrl || ""}${req.route.path}`;
  }
  const clean = (req.originalUrl || req.path || "/").split("?")[0];
  return clean
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":uuid")
    .replace(/trx[a-z0-9]{8,}/gi, ":claimId")
    .replace(/[CG][A-Z2-7]{55}/g, ":address");
};

export const metricsMiddleware = (req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/metrics") return next();
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
    const labels = {
      method: req.method,
      route: normalizeRoute(req),
      status_code: String(res.statusCode),
    };
    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, durationSec);
  });
  next();
};

export const refreshProtocolMetrics = async (): Promise<void> => {
  try {
    const [escrowStats, cursorRows, eventCounts, fiatStats] = await Promise.all([
      db
        .select({
          activeCount: sql<number>`COUNT(*)::int`,
          tvlUsdc: sql<number>`COALESCE(SUM(CAST(${escrows.amountLocked} AS NUMERIC)), 0)::float`,
        })
        .from(escrows)
        .where(sql`LOWER(${escrows.status}) IN ('active', 'ready', 'in_escrow')`),
      db
        .select()
        .from(indexerCursors)
        .where(eq(indexerCursors.indexerName, "blink_escrow_indexer"))
        .limit(1),
      db
        .select({
          eventName: onchainEscrowEvents.eventName,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(onchainEscrowEvents)
        .groupBy(onchainEscrowEvents.eventName),
      db
        .select({
          completed: sql<number>`COUNT(*) FILTER (WHERE LOWER(${transactions.status}) IN ('completed', 'settled', 'successful'))::int`,
          failed: sql<number>`COUNT(*) FILTER (WHERE LOWER(${transactions.status}) IN ('failed', 'reversed'))::int`,
        })
        .from(transactions)
        .where(sql`${transactions.type} IN ('withdrawal', 'fiat_deposit', 'deposit')`),
    ]);

    dbHealthGauge.set(1);
    activeEscrowsGauge.set(escrowStats[0]?.activeCount || 0);
    activeEscrowTvlGauge.set(escrowStats[0]?.tvlUsdc || 0);

    const cursor = cursorRows[0];
    const latestRpc = EscrowEventIndexer.getLatestRpcLedger();
    if (cursor) {
      indexerLastLedgerGauge.set(cursor.lastLedger);
      indexerLagLedgersGauge.set(latestRpc > 0 ? Math.max(0, latestRpc - cursor.lastLedger) : 0);
    }

    for (const row of eventCounts) {
      indexerEventsTotalGauge.set({ event_name: row.eventName }, row.count);
    }

    const completed = fiatStats[0]?.completed || 0;
    const failed = fiatStats[0]?.failed || 0;
    const totalTerminal = completed + failed;
    fiatSuccessRateGauge.set(totalTerminal > 0 ? Number(((completed / totalTerminal) * 100).toFixed(2)) : 100);
  } catch {
    dbHealthGauge.set(0);
  }
};

let metricsTimer: NodeJS.Timeout | null = null;

export const startMetricsRefreshLoop = () => {
  refreshProtocolMetrics().catch(() => {});
  if (metricsTimer) clearInterval(metricsTimer);
  metricsTimer = setInterval(() => {
    refreshProtocolMetrics().catch(() => {});
  }, 30_000);
};

export const stopMetricsRefreshLoop = () => {
  if (metricsTimer) {
    clearInterval(metricsTimer);
    metricsTimer = null;
  }
};

export const metricsHandler = async (_req: Request, res: Response) => {
  try {
    res.set("Content-Type", metricsRegistry.contentType);
    res.end(await metricsRegistry.metrics());
  } catch (err: any) {
    res.status(500).end(err?.message || "Failed to render metrics");
  }
};
