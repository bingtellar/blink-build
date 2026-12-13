// src/index.ts
import 'dotenv/config';
import * as Sentry from "@sentry/node";
import { nodeProfilingIntegration } from "@sentry/profiling-node";
import {
  IS_MAINNET,
  NETWORK_PASSPHRASE,
  USDC_CONTRACT_ID,
  createHorizonServer,
  createSorobanServer,
  getUsdcAsset,
} from './config/stellar';

// 🚀 INITIALIZE SENTRY (After dotenv/config so SENTRY_DSN is populated)
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  integrations: [
    nodeProfilingIntegration(),
  ],
  tracesSampleRate: IS_MAINNET ? 0.2 : 1.0,
  profileSessionSampleRate: IS_MAINNET ? 0.2 : 1.0,
});

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import cookieParser from 'cookie-parser';
import { SequenceManager } from './services/SequenceManager';
import escrowRouter from './routes/escrows';
import { escrowWorker } from './workers/EscrowWorker';
import { cronWorker } from './workers/CronWorker';
import { startEnterpriseCronJobs } from './services/QueueService';

import { db } from './db';
import { users, escrows, transactions, subAccounts, recipients, adminNotifications, auditLogs } from './schema';
import { eq, desc, sql, or, and, ilike } from 'drizzle-orm';
import { logger } from './logger';
import { validate } from './validate';
import { authenticateToken, authenticateSseToken } from './middleware/auth';
import { authRateLimiter, pollingLimiter } from './middleware/rateLimiter';
import { extractTrueIp } from './utils/security.userIP';

import airdropRouter from './routes/airdrop';
import fiatRouter from './routes/fiat';
import authRouter from './routes/auth';
import webhookRouter from './routes/webhook';
import userRouter from './routes/users';
import cryptoRouter from './routes/crypto';
import treasuryRouter from './routes/treasury.routes';
import requestRouter from './routes/requests';
import { sseService } from './services/SSEService';

import { SorobanSweeper } from './cron/SorobanSweeper';
import {
  MuxedAccount, Keypair, Account,
  TransactionBuilder, Operation, Asset, rpc,
  Contract, nativeToScVal, scValToNative, Address
} from '@stellar/stellar-sdk';
import { NotificationService } from './services/NotificationService';
import { EmailService } from './services/EmailService';
import { SorobanEventListener } from './services/SorobanEventListener';
import { v2 as cloudinary } from 'cloudinary';
import { templates } from './utils/emailTemplates';
import { provisionAdmin, finalizeAdminSetup, upgradeAdminClearance, getAdminTeam, revokeAdminClearance } from './controllers/admin.controller';
import { YieldController } from './controllers/YieldController';
import { startYieldMonitor } from './workers/yieldMonitor';
import { EscrowEventIndexer } from './services/EscrowEventIndexer';
import { metricsMiddleware, metricsHandler, startMetricsRefreshLoop, stopMetricsRefreshLoop } from './metrics';
import { AnalyticsController } from './controllers/AnalyticsController';

// 🛡️ CRITICAL: Hard stop if JWT Secret is missing
if (!process.env.JWT_SECRET) {
  logger.error("FATAL ERROR: JWT_SECRET environment variable is missing.");
  process.exit(1);
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const app = express();

// 🛡️ ENTERPRISE GUARD: Trust upstream proxies (Cloudflare, Nginx, Load Balancers)
app.set('trust proxy', 1);

app.use(helmet());

// 🛡️ STRICT CORS: Dynamic Mainnet-safe origin allowlist
const allowedOrigins = [
  'https://app.ourblink.cash',
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL.replace(/\/+$/, '')] : []),
  ...(!IS_MAINNET ? ['http://localhost:5173'] : []),
];

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'x-idempotency-key']
}));

app.use(cookieParser());

// CRITICAL: Capture the raw body for Webhook HMAC validation
app.use(express.json({
  limit: '500kb',
  verify: (req: any, _res, buf) => {
    if (req.originalUrl.includes('/webhook/bingtellar')) {
      req.rawBody = buf;
    }
  }
}));

app.use(express.urlencoded({ extended: true, limit: '500kb' }));

// 🛡️ STRICT ADMIN ROLE GUARD
const requireAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const role = (req as any).user?.role;
  if (role !== 'admin' && role !== 'super_admin') {
    return res.status(403).json({ error: "Forbidden: Admin clearance required." });
  }
  return next();
};

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: IS_MAINNET ? 300 : 5000,
  skip: (req) => {
    const cleanPath = req.originalUrl.split('?')[0];
    return (
      req.path === '/admin/treasury/onchain-truth' ||
      cleanPath === '/api/admin/treasury/onchain-truth' ||
      req.path === '/analytics/onchain-events' ||
      cleanPath === '/api/analytics/onchain-events' ||
      req.path.startsWith('/webhook/') ||
      cleanPath.startsWith('/api/webhook/')
    );
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => extractTrueIp(req),
  message: { error: 'Too many requests, please try again later.' },
  handler: (req, res, _next, options) => {
    logger.warn({ ip: extractTrueIp(req) }, "Rate limit exceeded");
    res.status(options.statusCode).json(options.message);
  }
});

app.use('/api', limiter);

app.use(metricsMiddleware);
app.get('/metrics', metricsHandler);

app.get('/api/health', (_req, res) => res.json({
  message: 'Blink API is secure and aligned with Soroban state!',
  network: IS_MAINNET ? 'mainnet' : 'testnet',
}));

// =========================================================================
// 🚀 REAL-TIME EVENT STREAM (SSE ENDPOINT)
// =========================================================================
app.get('/api/events/stream', authenticateSseToken, (req, res) => {
  const userId = (req as any).user.userId || (req as any).user.id;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  sseService.addClient(userId, res);

  res.flushHeaders();
  res.write(`event: connected\ndata: ${JSON.stringify({ status: "streaming_live" })}\n\n`);
});

// =========================================================================
// 🚀 MOUNTED ROUTERS
// =========================================================================

app.use('/api/webhook', webhookRouter);
app.use('/api/fiat', fiatRouter);
if (!IS_MAINNET && process.env.NODE_ENV !== 'production') {
  app.use('/api/test', airdropRouter);
}
app.use('/api/auth', authRouter);
app.use('/api/escrows', escrowRouter);

// Secure Treasury Router with both JWT + Admin clearance
app.use('/api/admin/treasury', authenticateToken, requireAdmin, treasuryRouter);

// Explicitly intercept '/api/users/me' BEFORE the userRouter catches it
app.get('/api/users/me', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId || (req as any).user.id;

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    const [result, userSubAccounts, activeEscrowResult] = await Promise.all([
      db.select().from(users).where(eq(users.id, userId)).limit(1),
      db.select().from(subAccounts).where(eq(subAccounts.parentId, userId)),
      db.select({
        totalLocked: sql<string>`COALESCE(SUM(CAST(${escrows.amountLocked} AS NUMERIC)), 0)`
      })
        .from(escrows)
        .where(
          and(
            eq(escrows.creatorId, userId),
            or(eq(escrows.status, 'Active'), eq(escrows.status, 'Ready'))
          )
        )
    ]);

    if (result.length === 0) return res.status(404).json({ error: "User not found" });

    const user = result[0];
    const { passwordHash: _ph, resetToken: _rt, resetOtp: _ro, ...safeUser } = user;

    const availableBalance = parseFloat(user.balance || "0");
    const activeEscrowAmount = parseFloat(activeEscrowResult[0]?.totalLocked || "0");
    const trueLedgerBalance = availableBalance + activeEscrowAmount;
    const totalSubAccountLiquidity = userSubAccounts.reduce((sum, sub) => sum + parseFloat(sub.balance || "0"), 0);

    const formattedUser = {
      ...safeUser,
      name: `${user.firstName} ${user.lastName}`,
      type: user.accountType === "business" ? "Business" : "Individual",
      balances: {
        available: availableBalance,
        lockedInEscrows: activeEscrowAmount,
        ledger: trueLedgerBalance,
        totalSubAccounts: totalSubAccountLiquidity,
        globalPlatformLiquidity: trueLedgerBalance + totalSubAccountLiquidity
      },
      balance: availableBalance,
      subAccounts: userSubAccounts.map(sub => ({
        id: sub.id,
        name: sub.name,
        muxedId: sub.muxedId,
        muxedAddress: sub.muxedAddress,
        balance: parseFloat(sub.balance || "0")
      }))
    };

    return res.status(200).json({ success: true, user: formattedUser });
  } catch (error) {
    logger.error({ err: error }, "Failed to fetch /users/me profile");
    return res.status(500).json({ error: "Internal server error" });
  }
});

app.use('/api/users', userRouter);
app.use('/api/crypto', cryptoRouter);

// =========================================================================
// 🚀 USERS & PROFILES (WEB2)
// =========================================================================

app.get('/api/users', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const allUsers = await db.select().from(users);
    const safeUsers = allUsers.map(({ passwordHash: _ph, resetToken: _rt, resetOtp: _ro, encryptedWalletKey: _ewk, ...safe }) => safe);
    res.json(safeUsers);
  } catch { res.status(500).json({ error: 'Failed to fetch users' }); }
});

app.get('/api/users/:id', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.id as string;

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: You cannot access another user's data." });
    }

    const result = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (result.length === 0) return res.status(404).json({ error: "User not found" });

    const userEscrows = await db.select().from(escrows).where(eq(escrows.creatorId, userId));
    const activeEscrowAmount = userEscrows.filter(e => e.status === 'Active' || e.status === 'Ready').reduce((sum, e) => sum + parseFloat(e.amountLocked || "0"), 0);

    const user = result[0];
    const { passwordHash: _ph, resetToken: _rt, resetOtp: _ro, ...safeUser } = user;

    const formattedUser = {
      ...safeUser,
      name: `${user.firstName} ${user.lastName}`,
      type: user.accountType === "business" ? "Business" : "Individual",
      balance: parseFloat(user.balance || "0") + activeEscrowAmount
    };

    res.status(200).json({ success: true, user: formattedUser });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

app.put('/api/users/:id/profile', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.id as string;

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: You cannot modify another user's profile." });
    }

    const { firstName, lastName, country } = req.body;
    const updatedUser = await db.update(users).set({ firstName, lastName, country }).where(eq(users.id, userId)).returning();
    if (updatedUser.length === 0) return res.status(404).json({ error: "User not found" });

    const { passwordHash: _ph, resetToken: _rt, resetOtp: _ro, ...safeUser } = updatedUser[0];
    res.json({ success: true, user: safeUser });
  } catch { res.status(500).json({ error: "Failed to update profile" }); }
});

// =========================================================================
// 🚀 TRANSACTIONS & RECIPIENTS (UUID STRICT + AUTH)
// =========================================================================

app.get('/api/transactions/:userId', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.userId as string;

    if (!userId) return res.status(400).json({ error: "Invalid User ID" });

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: Access denied to transaction history." });
    }

    const userTransactions = await db.select().from(transactions)
      .where(or(eq(transactions.userId, userId), eq(transactions.subAccountId, userId)))
      .orderBy(desc(transactions.createdAt));
    res.status(200).json(userTransactions);
  } catch { res.status(500).json({ error: "Internal server error." }); }
});

app.patch('/api/transactions/:id', authenticateToken, async (req, res) => {
  try {
    const transactionId = req.params.id as string;
    const { note } = req.body;

    const existingTx = await db.select().from(transactions).where(eq(transactions.id, transactionId)).limit(1);

    if (existingTx.length === 0) return res.status(404).json({ error: "Transaction not found" });

    if ((req as any).user.userId !== existingTx[0].userId) {
      return res.status(403).json({ error: "Forbidden: You cannot modify this transaction." });
    }

    await db.update(transactions).set({ note: note }).where(eq(transactions.id, transactionId));
    res.status(200).json({ success: true, message: "Note updated" });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get('/api/users/:userId/recipients', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.userId as string;

    if (!userId) return res.status(400).json({ error: "Invalid User ID" });

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: Cannot view recipients for this account." });
    }

    const userRecipients = await db.select().from(recipients).where(eq(recipients.userId, userId)).orderBy(desc(recipients.createdAt));
    res.status(200).json(userRecipients);
  } catch { res.status(500).json({ error: "Internal server error" }); }
});

app.post('/api/users/:userId/recipients', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.userId as string;
    const { name, type, details, email, walletAddress, beneficiaryType, bankCountry, bankName, accountTypeOption, routingNumber, momoCountry, momoNetwork, token, network } = req.body;

    if (!userId) return res.status(400).json({ error: "Invalid User ID" });
    if (!name || !type || !details) return res.status(400).json({ error: "Missing required fields" });

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: Cannot add recipients to this account." });
    }

    const existing = await db.select().from(recipients).where(and(eq(recipients.userId, userId), eq(recipients.details, details), eq(recipients.type, type))).limit(1);
    if (existing.length > 0) return res.status(200).json(existing[0]);

    const newRecipient = await db.insert(recipients).values({
      userId, name, type, details, email, walletAddress, beneficiaryType, bankCountry, bankName, accountTypeOption, routingNumber, momoCountry, momoNetwork, token, network
    }).returning();
    res.status(201).json(newRecipient[0]);
  } catch { res.status(500).json({ error: "Internal server error" }); }
});

app.delete('/api/users/:userId/recipients/:recipientId', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.userId as string;
    const recipientId = req.params.recipientId as string;

    if (!userId || !recipientId) {
      return res.status(400).json({ error: "Invalid User or Recipient ID" });
    }

    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: Cannot delete recipients from this account." });
    }

    const deletedRecipient = await db.delete(recipients)
      .where(
        and(
          eq(recipients.id, recipientId),
          eq(recipients.userId, userId)
        )
      )
      .returning();

    if (deletedRecipient.length === 0) {
      return res.status(404).json({ error: "Recipient not found or already deleted." });
    }

    res.status(200).json({ success: true, message: "Recipient securely removed from address book." });
  } catch (error) {
    logger.error({ err: error }, "Failed to delete recipient");
    res.status(500).json({ error: "Internal server error" });
  }
});

app.post('/api/upload/cloudinary-signature', authenticateToken, (_req, res) => {
  try {
    const timestamp = Math.round(new Date().getTime() / 1000);
    const paramsToSign = { timestamp, folder: 'bingtellar_kyc_docs', type: 'authenticated' };
    const signature = cloudinary.utils.api_sign_request(paramsToSign, process.env.CLOUDINARY_API_SECRET!);
    res.json({ timestamp, signature, cloudName: process.env.CLOUDINARY_CLOUD_NAME, apiKey: process.env.CLOUDINARY_API_KEY });
  } catch { res.status(500).json({ error: "Failed to generate upload signature" }); }
});

// =========================================================================
// 🚀 KYC & ADMIN PROVISIONING
// =========================================================================

app.post('/api/admin/team/provision', authenticateToken, requireAdmin, provisionAdmin);
app.post('/api/admin/team/upgrade', authenticateToken, requireAdmin, upgradeAdminClearance);
app.get('/api/admin/team', authenticateToken, requireAdmin, getAdminTeam);
app.post('/api/admin/team/:id/revoke', authenticateToken, requireAdmin, revokeAdminClearance);
app.post('/api/admin/team/finalize-setup', authRateLimiter, finalizeAdminSetup);

app.get('/api/admin/notifications', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const alerts = await db.select().from(adminNotifications).orderBy(desc(adminNotifications.createdAt)).limit(50);
    res.json(alerts);
  } catch {
    res.status(500).json({ error: "Failed to fetch notifications" });
  }
});

app.patch('/api/admin/notifications/read', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    await db.update(adminNotifications)
      .set({ isRead: true })
      .where(eq(adminNotifications.isRead, false));

    res.json({ success: true });
  } catch {
    res.status(500).json({ error: "Failed to clear notifications" });
  }
});

app.post('/api/admin/alerts/test', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const note = typeof req.body?.message === 'string' && req.body.message.trim()
      ? req.body.message.trim()
      : 'Manual SRE alerting verification triggered from Blink Mainnet Ops.';
    const result = await NotificationService.alertAdmin(
      'system_alert',
      'SRE Alert Pipeline Verification',
      note,
      { forceExternal: true, severity: 'warning' }
    );
    res.json({ success: true, delivery: result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Alert test failed' });
  }
});

const horizonServer = createHorizonServer();

async function awakenStellarWallet(destinationAddress: string, startingBalance: string = "2.5") {
  const funderSecret = process.env.PLATFORM_FUNDING_SECRET;
  if (!funderSecret) throw new Error("Missing PLATFORM_FUNDING_SECRET");
  const funderKeypair = Keypair.fromSecret(funderSecret);

  let accountExists = false;
  try { await horizonServer.loadAccount(destinationAddress); accountExists = true; } catch { accountExists = false; }

  const seqNum = await SequenceManager.getNextSequence(funderKeypair.publicKey(), horizonServer);
  const funderAccount = new Account(funderKeypair.publicKey(), seqNum);

  const classicTxBuilder = new TransactionBuilder(funderAccount, { fee: "10000", networkPassphrase: NETWORK_PASSPHRASE });
  if (!accountExists) classicTxBuilder.addOperation(Operation.createAccount({ destination: destinationAddress, startingBalance }));
  else classicTxBuilder.addOperation(Operation.payment({ destination: destinationAddress, asset: Asset.native(), amount: startingBalance }));

  const classicTx = classicTxBuilder.setTimeout(60).build();
  classicTx.sign(funderKeypair);
  const response = await horizonServer.submitTransaction(classicTx);
  return response.hash;
}

app.post('/api/users/:id/kyc', authenticateToken, async (req, res) => {
  const userId = req.params.id as string;
  const { businessName, registrationNumber, country, bvn, nin, documentUrl } = req.body;
  try {
    if ((req as any).user.userId !== userId) {
      return res.status(403).json({ error: "Forbidden: Cannot submit KYC for another user." });
    }

    const updatedUser = await db.update(users).set({ businessName, registrationNumber, country, bvn, nin, documentUrl, kycStatus: 'pending' }).where(eq(users.id, userId)).returning();
    if (updatedUser.length === 0) return res.status(404).json({ error: "User not found" });

    await NotificationService.alertAdmin('kyc_alert', 'Action Required: KYC Submission', `A new verification application was just submitted. Awaiting compliance review.`);
    const { passwordHash: _ph, resetToken: _rt, resetOtp: _ro, ...safeUser } = updatedUser[0];
    res.json({ success: true, user: safeUser });
  } catch { res.status(500).json({ error: "Failed to save KYC data" }); }
});

app.get('/api/admin/kyc-applications', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const pending = await db.select({
      id: users.id, firstName: users.firstName, lastName: users.lastName, email: users.email, businessName: users.businessName,
      registrationNumber: users.registrationNumber, country: users.country, bvn: users.bvn, nin: users.nin,
      documentUrl: users.documentUrl, kycStatus: users.kycStatus, createdAt: users.createdAt
    }).from(users).where(eq(users.kycStatus, 'pending')).orderBy(desc(users.createdAt));
    res.json(pending);
  } catch { res.status(500).json({ error: "Failed to fetch applications" }); }
});

app.post('/api/admin/kyc/:id/approve', authenticateToken, requireAdmin, async (req, res) => {
  const userId = req.params.id as string;
  try {
    const result = await db.update(users)
      .set({ kycStatus: 'approved', isReady: true })
      .where(and(eq(users.id, userId), eq(users.kycStatus, 'pending')))
      .returning();
    if (result.length === 0) {
      return res.status(409).json({ error: "KYC application not found or already processed." });
    }
    const user = result[0];

    if (user.walletAddress) await awakenStellarWallet(user.walletAddress, "2.5");

    const emailResponse = await EmailService.sendKYCApproved(user.email, user.firstName || 'Blink User');
    if (emailResponse && emailResponse.error) logger.error({ err: emailResponse.error }, "Resend API rejected the KYC approval email.");

    await NotificationService.alertAdmin('kyc_alert', 'KYC Application Approved', `User ${user.email} was successfully verified and provisioned on-chain.`);

    await db.insert(auditLogs).values({
      adminId: (req as any).user.userId,
      targetUserId: userId,
      action: "KYC_APPROVED",
      description: `Admin approved KYC for user ${user.email}`,
      ipAddress: extractTrueIp(req),
      metadata: { previousState: "pending", newState: "approved" }
    });

    res.json({ success: true, message: "User Approved & Provisioned" });
  } catch (error) {
    logger.error({ err: error }, "Failed to approve KYC");
    res.status(500).json({ error: "Failed to approve" });
  }
});

app.post('/api/admin/kyc/:id/reject', authenticateToken, requireAdmin, async (req, res) => {
  const userId = req.params.id as string;
  const { reason } = req.body;
  try {
    const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (userRecord.length === 0) return res.status(404).json({ error: "User not found" });
    const user = userRecord[0];

    const finalReason = reason || "Your identity documents did not meet our compliance standards. Please ensure the documents are clear, valid, and match the provided details.";

    await db.update(users).set({ kycStatus: 'rejected', kycRejectionReason: finalReason, isReady: false }).where(eq(users.id, userId));

    const emailResponse = await EmailService.sendKycRejectedAlert(user.email, user.firstName || 'Blink User', finalReason);
    if (emailResponse && emailResponse.error) logger.error({ err: emailResponse.error }, "Resend API actively rejected the KYC rejection email.");

    await NotificationService.alertAdmin('kyc_alert', 'KYC Application Rejected', `User ${user.email} was rejected. Reason: ${finalReason}`);

    await db.insert(auditLogs).values({
      adminId: (req as any).user.userId,
      targetUserId: userId,
      action: "KYC_REJECTED",
      description: `Admin rejected KYC for user ${user.email}`,
      ipAddress: extractTrueIp(req),
      metadata: { reason: finalReason }
    });

    res.json({ success: true, message: "User Rejected & Email Dispatched" });
  } catch (error) {
    logger.error({ err: error }, "Failed to process KYC rejection");
    res.status(500).json({ error: "Failed to reject application" });
  }
});

// 🛡️ MAINNET-SAFE USDC TRUSTLINE ACTIVATION (Zero free USDC drain; uses Circle USDC issuer)
app.post('/api/wallet/activate-usdc', authenticateToken, async (req, res) => {
  try {
    const { userPublicKey } = req.body;
    const tokenUserId = (req as any).user.userId || (req as any).user.id;

    if (!userPublicKey || typeof userPublicKey !== 'string') {
      return res.status(400).json({ error: "Missing userPublicKey." });
    }

    const userRecord = await db.select({ walletAddress: users.walletAddress }).from(users).where(eq(users.id, tokenUserId)).limit(1);
    if (userRecord.length === 0 || userRecord[0].walletAddress !== userPublicKey) {
      return res.status(403).json({ error: "Forbidden: Public key does not match your registered wallet." });
    }

    const userAccount = await horizonServer.loadAccount(userPublicKey);
    const usdcAsset = getUsdcAsset();

    const tx = new TransactionBuilder(userAccount, { fee: "10000", networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.changeTrust({ asset: usdcAsset }))
      .setTimeout(180)
      .build();

    res.json({ transactionXdr: tx.toXDR() });
  } catch (error: any) {
    logger.error({ err: error?.message }, "Failed to generate USDC trustline activation payload");
    res.status(500).json({ error: "Failed to generate activation payload." });
  }
});

// =========================================================================
// 🚀 SUB-ACCOUNTS
// =========================================================================

app.get('/api/accounts/:parentId/sub-accounts', authenticateToken, async (req, res) => {
  try {
    const parentId = req.params.parentId as string;
    if (!parentId) return res.status(400).json({ error: "Invalid ID" });

    if ((req as any).user.userId !== parentId) return res.status(403).json({ error: "Forbidden: Cannot access these sub-accounts." });

    const accounts = await db.select().from(subAccounts).where(eq(subAccounts.parentId, parentId)).orderBy(desc(subAccounts.createdAt));
    res.status(200).json(accounts);
  } catch { res.status(500).json({ error: "Internal server error" }); }
});

const createSubAccountSchema = z.object({ body: z.object({ parentId: z.string(), name: z.string().min(2).max(100) }) });

app.post('/api/accounts/sub-account', authenticateToken, validate(createSubAccountSchema), async (req, res) => {
  try {
    const { parentId, name } = req.body;

    if ((req as any).user.userId !== parentId) return res.status(403).json({ error: "Forbidden: Cannot create sub-account for this parent." });

    const userResult = await db.select().from(users).where(eq(users.id, parentId));
    if (userResult.length === 0) return res.status(404).json({ error: "Main account not found" });

    const mainAccount = userResult[0];
    if (!mainAccount.walletAddress) return res.status(400).json({ error: "User has no wallet" });

    const uniqueMuxedId = (BigInt(Date.now()) + BigInt(Math.floor(Math.random() * 1000))).toString();
    let muxedAddress: string;
    try {
      const baseAccount = new Account(mainAccount.walletAddress, "0");
      const muxed = new MuxedAccount(baseAccount, uniqueMuxedId);
      muxedAddress = muxed.accountId();
    } catch { return res.status(500).json({ error: "Stellar SDK Cryptography failed" }); }

    const newSubAccount = await db.insert(subAccounts).values({ parentId, name, muxedId: uniqueMuxedId, muxedAddress, balance: '0.00' }).returning();
    res.status(201).json(newSubAccount[0]);
  } catch { res.status(500).json({ error: "Internal server error" }); }
});

app.get('/api/platform/info', (_req, res) => {
  try {
    const funderSecret = process.env.PLATFORM_FUNDING_SECRET;
    if (!funderSecret) throw new Error("Missing");
    res.json({ platformPublicKey: Keypair.fromSecret(funderSecret).publicKey() });
  } catch { res.status(500).json({ error: "Platform key not configured." }); }
});

// =========================================================================
// 🚀 DEFI ORACLE (LIVE YIELD METRICS)
// =========================================================================
app.get('/api/yield-metrics', YieldController.getMetrics);

// =========================================================================
// 📡 SOROBAN ESCROW EVENT INDEXER SUBGRAPH (SCF DELIVERABLE 4)
// =========================================================================
app.get('/api/analytics/onchain-events', pollingLimiter, AnalyticsController.getOnChainEvents);
app.get('/api/analytics/pilot-sla', pollingLimiter, AnalyticsController.getPilotSla);
app.post('/api/admin/indexer/resync', authenticateToken, requireAdmin, AnalyticsController.resyncOnChainEvents);

// =========================================================================
// 🚀 P2P PAYMENT REQUESTS
// =========================================================================
app.use('/api/requests', requestRouter);

// =========================================================================
// 🚀 FRONTEND SYNCING & ESCROW MANAGEMENT
// =========================================================================

app.get('/api/users/:id/wallet-sync', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.id as string;

    if ((req as any).user.userId !== userId) return res.status(403).json({ error: "Forbidden: Cannot sync another user's wallet." });

    const userResult = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (userResult.length === 0) return res.status(404).json({ error: "User not found" });

    const userEscrows = await db.select().from(escrows).where(eq(escrows.creatorId, userId));
    const activeEscrowAmount = userEscrows.filter(e => e.status === 'Active' || e.status === 'Ready').reduce((sum, e) => sum + parseFloat(e.amountLocked || "0"), 0);

    const trueAvailable = parseFloat(userResult[0].balance || "0");
    const visualLedgerBalance = trueAvailable + activeEscrowAmount;

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({ availableBalance: visualLedgerBalance, escrowBalance: activeEscrowAmount });
  } catch { res.status(500).json({ error: "Failed to sync wallet balances" }); }
});

app.get('/api/users/:id/transactions', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.id as string;

    if ((req as any).user.userId !== userId) return res.status(403).json({ error: "Forbidden: Cannot view another user's transactions." });

    const userTxs = await db.select().from(transactions).where(eq(transactions.userId, userId)).orderBy(desc(transactions.createdAt));
    res.json(userTxs);
  } catch { res.status(500).json({ error: "Failed to fetch transactions" }); }
});

// =========================================================================
// 🚀 ADMIN COMMAND CENTER: GLOBAL SEARCH ENGINE
// =========================================================================
app.get('/api/admin/search', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const query = req.query.q as string;

    if (!query || query.trim().length < 2) {
      return res.json({ users: [], escrows: [], transactions: [] });
    }

    const searchTerm = `%${query.trim()}%`;
    const isNumeric = !isNaN(Number(query.trim()));

    const matchedUsers = await db.select({
      id: users.id,
      name: users.firstName,
      email: users.email,
      businessName: users.businessName
    })
      .from(users)
      .where(
        or(
          ilike(users.email, searchTerm),
          ilike(users.firstName, searchTerm),
          ilike(users.businessName, searchTerm),
          ilike(sql`CAST(${users.id} AS TEXT)`, searchTerm)
        )
      )
      .limit(5);

    const escrowConditions: any[] = [
      ilike(escrows.claimId, searchTerm),
      ilike(sql`CAST(${escrows.id} AS TEXT)`, searchTerm),
      ilike(sql`CAST(${escrows.creatorId} AS TEXT)`, searchTerm)
    ];
    if (isNumeric) escrowConditions.push(eq(escrows.amountLocked, query.trim()));

    const matchedEscrows = await db.select({
      id: escrows.id,
      claimId: escrows.claimId,
      status: escrows.status,
      amount: escrows.amountLocked
    })
      .from(escrows)
      .where(or(...escrowConditions))
      .limit(5);

    const txConditions: any[] = [
      ilike(transactions.reference, searchTerm),
      ilike(sql`CAST(${transactions.id} AS TEXT)`, searchTerm),
      ilike(sql`CAST(${transactions.userId} AS TEXT)`, searchTerm),
      ilike(sql`CAST(${transactions.subAccountId} AS TEXT)`, searchTerm)
    ];
    if (isNumeric) txConditions.push(eq(transactions.amount, query.trim()));

    const matchedTxs = await db.select({
      id: transactions.id,
      reference: transactions.reference,
      type: transactions.type,
      amount: transactions.amount
    })
      .from(transactions)
      .where(or(...txConditions))
      .limit(5);

    res.json({
      users: matchedUsers,
      escrows: matchedEscrows,
      transactions: matchedTxs
    });
  } catch (error) {
    logger.error({ err: error }, "Global Admin Search Failed");
    res.status(500).json({ error: "Search engine failure." });
  }
});

app.get('/api/admin/metrics', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const allEscrows = await db.select().from(escrows);
    const metrics = {
      totalVolume: allEscrows.reduce((sum, e) => sum + parseFloat(e.amountLocked || "0"), 0),
      activeEscrowVolume: allEscrows.filter(e => e.status === 'Active' || e.status === 'Ready').reduce((sum, e) => sum + parseFloat(e.amountLocked || "0"), 0),
      totalRevenue: allEscrows.reduce((sum, e) => sum + parseFloat(e.baseFee || "0") + parseFloat(e.cancellationFee || "0"), 0),
      activeCount: allEscrows.filter(e => e.status === 'Active').length,
      pendingCount: allEscrows.filter(e => e.status === 'Ready').length,
    };
    res.json(metrics);
  } catch { res.status(500).json({ error: "Failed to fetch metrics" }); }
});

app.get('/api/admin/ledger', authenticateToken, requireAdmin, async (_req, res) => {
  try {
    const globalLedger = await db.select().from(transactions).orderBy(desc(transactions.createdAt));

    const rawGlobalPayments = await db.select({
      escrow: escrows,
      senderFirstName: users.firstName,
      senderLastName: users.lastName,
      senderBusinessName: users.businessName,
      senderEmail: users.email
    })
      .from(escrows)
      .leftJoin(users, eq(escrows.creatorId, users.id))
      .orderBy(desc(escrows.createdAt));

    const globalPayments = rawGlobalPayments.map((row: any) => {
      const { otp: _redactedOtp, tokenHash: _redactedTokenHash, ...safeItem } = row.escrow;

      const feeBps = safeItem.platformFeeBps || 500;
      const amount = parseFloat(safeItem.amountLocked as string || "0");
      const platformFee = (amount * feeBps) / 10000;
      const netAmount = amount - platformFee;

      const resolvedSenderName = row.senderBusinessName ||
        (row.senderFirstName ? `${row.senderFirstName} ${row.senderLastName || ''}`.trim() : null) ||
        "Unknown Client";

      return {
        ...safeItem,
        platformFee,
        netAmount,
        senderEmail: row.senderEmail || "No Email Provided",
        senderName: resolvedSenderName
      };
    });

    res.json({ transactions: globalLedger, payments: globalPayments });
  } catch { res.status(500).json({ error: "Internal server error" }); }
});

app.get('/api/dev/preview-email', (_req, res) => {
  if (IS_MAINNET || process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: "Developer routes disabled in production." });
  }

  const html = templates.escrowClaimCode(
    "150.00",
    "849201",
    "recipient@email.com"
  );

  res.send(html);
});

// =========================================================================
// 🚀 SOCIAL MEDIA BOT INTERCEPTOR (DYNAMIC OG META TAGS — XSS SAFE)
// =========================================================================
app.get('/api/og/claim/:id', async (req, res) => {
  try {
    const claimId = req.params.id;
    if (!/^[a-zA-Z0-9_-]{3,64}$/.test(claimId)) {
      return res.status(400).send('Invalid claim identifier.');
    }

    const escrowRecord = await db.select().from(escrows).where(eq(escrows.claimId, claimId)).limit(1);
    const amount = escrowRecord.length > 0 ? escrowRecord[0].amountLocked : "funds";
    const formattedAmount = amount !== "funds" ? `$${parseFloat(amount).toFixed(2)}` : "funds";

    const html = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>Blink Payment</title>
        <meta property="og:title" content="You have received ${formattedAmount} on Blink" />
        <meta property="og:description" content="Click here to securely claim your funds via your preferred cashout method." />
        <meta property="og:type" content="website" />
        <meta property="og:url" content="https://app.ourblink.cash/claim/${claimId}" />
        <meta property="og:image" content="https://app.ourblink.cash/og-image.png" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="You have received ${formattedAmount} on Blink" />
        <meta name="twitter:description" content="Click here to securely claim your funds via your preferred cashout method." />
        <meta name="twitter:image" content="https://app.ourblink.cash/og-image.png" />
      </head>
      <body>
        <p>Redirecting to OurBlink...</p>
        <script>window.location.replace(${JSON.stringify(`/claim/${claimId}`)});</script>
      </body>
      </html>
    `;

    res.set('Content-Type', 'text/html');
    res.send(html);
  } catch {
    res.send(`<html><head><meta property="og:title" content="You have received a payment on Blink" /></head><body></body></html>`);
  }
});

// =========================================================================
// 🛡️ 404 CATCH-ALL (Prevents HTML responses on invalid routes)
// =========================================================================
app.use((_req: express.Request, res: express.Response) => {
  res.status(404).json({ error: "API endpoint not found." });
});

// =========================================================================
// 🚨 SENTRY ERROR CATCHER
// =========================================================================
Sentry.setupExpressErrorHandler(app);

// =========================================================================
// 🛡️ GLOBAL ERROR HANDLER (Prevents Stack Trace Leaks)
// =========================================================================
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error({
    err: err.message,
    path: req.path,
    method: req.method
  }, 'Unhandled exception caught by global handler');

  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large. Maximum size is 500kb.' });
  }

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload format.' });
  }

  res.status(500).json({ error: 'An unexpected internal server error occurred.' });
});

// =========================================================================
// ⏱️ SERVER-SIDE CRON JOB: Automated Expirations, On-Chain Reclaims & Nudges
// =========================================================================
let isExpiryCronRunning = false;

const expiryCron = setInterval(async () => {
  if (isExpiryCronRunning) return;
  isExpiryCronRunning = true;

  try {
    const now = new Date();
    const activeEscrows = await db.select().from(escrows).where(
      or(
        eq(escrows.status, 'Active'),
        eq(escrows.status, 'Ready'),
        eq(escrows.status, 'active'),
        eq(escrows.status, 'ready')
      )
    );

    for (const escrow of activeEscrows) {
      if (!escrow.dueDate) continue;

      const timeDiffMs = new Date(escrow.dueDate).getTime() - now.getTime();
      const hoursLeft = timeDiffMs / (1000 * 60 * 60);
      const timeline = (escrow.timeline as any[]) || [];

      // ==========================================
      // 🚨 SCENARIO 1: VAULT HAS EXPIRED (ON-CHAIN RECLAIM + DB REFUND)
      // ==========================================
      if (hoursLeft <= 0) {
        let netYield = 0;

        if (escrow.contractId && escrow.contractId.startsWith("C") && !escrow.contractId.includes("MOCK")) {
          try {
            const sorobanServer = createSorobanServer();
            const relayerSecret = process.env.SPONSOR_SECRET_KEY || process.env.PLATFORM_FUNDING_SECRET;
            if (!relayerSecret) throw new Error("Missing SPONSOR_SECRET_KEY / PLATFORM_FUNDING_SECRET");

            const relayerKeypair = Keypair.fromSecret(relayerSecret);
            const simAccount = new Account(relayerKeypair.publicKey(), "0");
            const usdc = new Contract(USDC_CONTRACT_ID);

            const balTx = new TransactionBuilder(simAccount, {
              fee: "100",
              networkPassphrase: NETWORK_PASSPHRASE
            })
              .addOperation(usdc.call("balance", Address.fromString(escrow.contractId).toScVal()))
              .setTimeout(30)
              .build();

            const simResult = await sorobanServer.simulateTransaction(balTx);
            if (rpc.Api.isSimulationSuccess(simResult) && simResult.result) {
              const rawBalance = Number(scValToNative(simResult.result.retval));
              const totalBalance = rawBalance / 10_000_000;
              const principal = parseFloat(escrow.amountLocked || "0");

              if (totalBalance > principal) {
                const totalYield = totalBalance - principal;
                const platformFeeBps = Number((escrow as any).platformFeeBps || 500);
                const platformShare = (totalYield * platformFeeBps) / 10_000;
                netYield = totalYield - platformShare;
              }
            }

            const relayerAccount = await sorobanServer.getAccount(relayerKeypair.publicKey());
            const vault = new Contract(escrow.contractId);
            const reclaimTx = new TransactionBuilder(relayerAccount, {
              fee: "100000",
              networkPassphrase: NETWORK_PASSPHRASE
            })
              .addOperation(vault.call("reclaim"))
              .setTimeout(120)
              .build();

            const preparedReclaim = await sorobanServer.prepareTransaction(reclaimTx);
            preparedReclaim.sign(relayerKeypair);
            const sentReclaim = await sorobanServer.sendTransaction(preparedReclaim);

            if (sentReclaim.status === "ERROR") {
              throw new Error(`Reclaim pre-flight rejected: ${JSON.stringify(sentReclaim)}`);
            }

            let reclaimStatus = await sorobanServer.getTransaction(sentReclaim.hash);
            let attempts = 0;
            while (reclaimStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND && attempts < 20) {
              await new Promise(r => setTimeout(r, 3000));
              reclaimStatus = await sorobanServer.getTransaction(sentReclaim.hash);
              attempts++;
            }

            if (reclaimStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
              throw new Error(`On-chain reclaim did not finalize: ${reclaimStatus.status}`);
            }
          } catch (reclaimErr: any) {
            const msg = String(reclaimErr?.message || "");
            logger.warn({ err: msg, claimId: escrow.claimId }, "Skipping DB expiry credit until on-chain reclaim succeeds.");
            continue;
          }
        }

        const principal = parseFloat(escrow.amountLocked || "0");
        const refundAmount = Number((principal + netYield).toFixed(4));

        const expiryResult = await db.transaction(async (tx) => {
          const newTimeline = [...timeline, { state: "claim_expired", timestamp: now.toISOString(), metadata: { notes: "Lock period ended. Principal and Accrued Yield returned to Sender." } }];

          const expiredUpdateRes = await tx.update(escrows).set({
            status: 'claim_expired',
            timeline: newTimeline
          }).where(
            and(
              eq(escrows.id, escrow.id),
              or(
                eq(escrows.status, 'Active'),
                eq(escrows.status, 'Ready'),
                eq(escrows.status, 'active'),
                eq(escrows.status, 'ready')
              )
            )
          ).returning();

          if (expiredUpdateRes.length === 0) {
            logger.warn(`⏳ Cron Collision: Vault ${escrow.claimId} was claimed right before expiry. Sweeper aborting refund.`);
            return { didExpire: false as const, senderEmail: null as string | null, updatedBalanceStr: "0.00" };
          }

          let updatedBalanceStr = "0.00";
          let senderEmail: string | null = null;

          if (escrow.subAccountId) {
            const updatedSub = await tx.update(subAccounts)
              .set({ balance: sql`CAST(${subAccounts.balance} AS NUMERIC) + ${refundAmount}` })
              .where(eq(subAccounts.id, escrow.subAccountId))
              .returning({ balance: subAccounts.balance });

            const parentUser = await tx.select({ email: users.email })
              .from(users)
              .where(eq(users.id, escrow.creatorId))
              .limit(1);

            if (updatedSub.length > 0) {
              updatedBalanceStr = parseFloat(updatedSub[0].balance || "0").toFixed(2);
            }
            senderEmail = parentUser[0]?.email || null;

            if (netYield > 0) {
              await tx.insert(transactions).values({
                userId: escrow.creatorId,
                subAccountId: escrow.subAccountId,
                amount: netYield.toFixed(4),
                type: "deposit",
                reference: `${escrow.claimId}_yield`,
                status: "completed",
                description: `Yield Harvest: Expired Vault Refund`
              });
            }
          } else {
            const updatedSender = await tx.update(users)
              .set({ balance: sql`CAST(${users.balance} AS NUMERIC) + ${refundAmount}` })
              .where(eq(users.id, escrow.creatorId))
              .returning({ email: users.email, balance: users.balance });

            if (updatedSender.length > 0) {
              updatedBalanceStr = parseFloat(updatedSender[0].balance || "0").toFixed(2);
              senderEmail = updatedSender[0].email;

              if (netYield > 0) {
                await tx.insert(transactions).values({
                  userId: escrow.creatorId,
                  amount: netYield.toFixed(4),
                  type: "deposit",
                  reference: `${escrow.claimId}_yield`,
                  status: "completed",
                  description: `Yield Harvest: Expired Vault Refund`
                });
              }
            }
          }

          const originalTx = await tx.select().from(transactions).where(eq(transactions.reference, escrow.claimId)).limit(1);
          if (originalTx.length > 0) {
            const currentMetadata = (originalTx[0].metadata as any) || {};
            await tx.update(transactions).set({
              status: 'expired',
              metadata: { ...currentMetadata, yieldDistributed: netYield }
            }).where(eq(transactions.id, originalTx[0].id));
          } else {
            await tx.update(transactions).set({ status: 'expired' }).where(eq(transactions.reference, escrow.claimId));
          }

          return { didExpire: true as const, senderEmail, updatedBalanceStr };
        });

        if (expiryResult.didExpire) {
          if (expiryResult.senderEmail) {
            try {
              await EmailService.sendEscrowExpiredRefund(
                expiryResult.senderEmail,
                principal.toFixed(2),
                netYield.toFixed(4),
                escrow.recipientEmail
              );
            } catch (emailErr) {
              logger.error(
                { err: emailErr, email: expiryResult.senderEmail },
                "Failed to send expiry refund email"
              );
            }

            sseService.emitToUser(escrow.creatorId, 'escrow_updated', {
              claimId: escrow.claimId,
              status: 'claim_expired',
              action: 'refund_processed'
            });
            sseService.emitToUser(escrow.creatorId, 'balance_updated', {
              availableBalance: expiryResult.updatedBalanceStr
            });
          }

          logger.info(`⏳ Cron: Expired Vault ${escrow.claimId}. Reclaimed on-chain & refunded Principal + ${netYield.toFixed(4)} USDC yield.`);
        }
      } else {
        // ==========================================
        // ⚠️ SCENARIO 2: PRE-EXPIRY NUDGES
        // ==========================================
        let nudgeNeeded = false;
        let hoursToDisplay = 0;
        let nudgeStateMarker = "";

        const hasNudge72h = timeline.some(t => t.state === 'nudge_72h_sent');
        const hasNudge24h = timeline.some(t => t.state === 'nudge_24h_sent');

        if (hoursLeft <= 72 && hoursLeft > 24 && !hasNudge72h) {
          nudgeNeeded = true;
          hoursToDisplay = 72;
          nudgeStateMarker = 'nudge_72h_sent';
        } else if (hoursLeft <= 24 && hoursLeft > 0 && !hasNudge24h) {
          nudgeNeeded = true;
          hoursToDisplay = 24;
          nudgeStateMarker = 'nudge_24h_sent';
        }

        if (nudgeNeeded) {
          try {
            const sender = await db.select({ businessName: users.businessName, firstName: users.firstName, lastName: users.lastName })
              .from(users).where(eq(users.id, escrow.creatorId)).limit(1);

            const senderName = sender[0]?.businessName ||
              (sender[0]?.firstName ? `${sender[0].firstName} ${sender[0].lastName || ''}`.trim() : "A Blink User");

            const FRONTEND_URL = (
              process.env.FRONTEND_URL ||
              (IS_MAINNET ? "https://app.ourblink.cash" : "http://localhost:5173")
            ).replace(/\/+$/, '');
            const claimLink = `${FRONTEND_URL}/claim/${escrow.claimId}`;

            await EmailService.sendEscrowExpiryWarning(
              escrow.recipientEmail,
              escrow.amountLocked as string,
              hoursToDisplay,
              claimLink,
              senderName
            );

            const newTimelineEvent = {
              state: nudgeStateMarker,
              timestamp: new Date().toISOString(),
              metadata: { notes: `Automated ${hoursToDisplay}h expiry reminder dispatched.` }
            };

            await db.update(escrows).set({
              timeline: [...timeline, newTimelineEvent]
            }).where(eq(escrows.id, escrow.id));

            logger.info(`📧 Sent ${hoursToDisplay}h expiry nudge to ${escrow.recipientEmail} for claim ${escrow.claimId}`);
          } catch (e) {
            logger.error({ err: e }, "Failed to send expiry nudge");
          }
        }
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Cron Job Error");
  } finally {
    isExpiryCronRunning = false;
  }
}, 5 * 60 * 1000);

const PORT = process.env.PORT || 3001;

let depositSweeperInterval: NodeJS.Timeout;

const server = app.listen(PORT, () => {
  logger.info(`🚀 Secure Blink Backend running on port ${PORT} (${IS_MAINNET ? 'MAINNET' : 'TESTNET'})`);
  try {
    SorobanEventListener.startListening();
    startYieldMonitor();
    EscrowEventIndexer.start();
    startMetricsRefreshLoop();
    startEnterpriseCronJobs();

    const sweeper = new SorobanSweeper();
    depositSweeperInterval = setInterval(() => {
      sweeper.pollForDeposits();
    }, 10000);
  } catch (err) {
    logger.error({ err }, "Background services failed to start");
  }
});

// =========================================================================
// 🛡️ THE GRACEFUL SHUTDOWN ENGINE (SIGTERM / SIGINT / EXCEPTIONS)
// =========================================================================
let isShuttingDown = false;

const gracefulShutdown = async (signal: string, err?: any) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (err) logger.error({ err }, `[System] Fatal error triggering shutdown: ${signal}`);
  logger.info(`[System] Received ${signal}. Initiating graceful shutdown sequence...`);

  const shutdownTimeout = setTimeout(() => {
    logger.error('[System] 🚨 Graceful shutdown timed out. Forcing process exit.');
    process.exit(1);
  }, 15000);

  try {
    clearInterval(expiryCron);
    if (depositSweeperInterval) clearInterval(depositSweeperInterval);
    EscrowEventIndexer.stop();
    stopMetricsRefreshLoop();
    logger.info('[System] Local intervals and sweepers cleared.');

    server.close(() => logger.info('[System] HTTP server closed.'));
    if (server.closeAllConnections) {
      server.closeAllConnections();
    }

    await Promise.all([
      escrowWorker.close(),
      cronWorker.close()
    ]);

    logger.info(`[System] All active workers finished their tasks and closed safely.`);

    clearTimeout(shutdownTimeout);
    process.exit(err ? 1 : 0);
  } catch (error) {
    logger.error({ err: error }, `[System] Error during graceful shutdown.`);
    clearTimeout(shutdownTimeout);
    process.exit(1);
  }
};

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => gracefulShutdown('uncaughtException', err));
process.on('unhandledRejection', (reason) => gracefulShutdown('unhandledRejection', reason));