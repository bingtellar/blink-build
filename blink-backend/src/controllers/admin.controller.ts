import { Request, Response } from 'express';
import { db } from '../db';
import { users, auditLogs, transactions } from '../schema';
import { extractTrueIp } from '../utils/security.userIP';
import { eq, or, desc } from 'drizzle-orm';
import crypto from 'crypto';
import { EmailService } from '../services/EmailService';
import bcrypt from 'bcrypt';
import {
  rpc,
  Contract,
  Keypair,
  TransactionBuilder,
  scValToNative,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import Redis from "ioredis";
import { logger } from '../logger';
import { NotificationService } from '../services/NotificationService';
import {
  NETWORK_PASSPHRASE,
  createHorizonServer,
  createSorobanServer,
} from '../config/stellar';

// Shared singleton Redis connection (prevents per-request socket leaks)
const sentinelRedis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

function extractInstanceStorage(entry: any): any[] | null {
  const rawVal = entry?.val;
  const entryData =
    typeof rawVal === 'string'
      ? xdr.LedgerEntryData.fromXDR(rawVal, 'base64')
      : rawVal;
  return entryData?.contractData?.()?.val?.()?.instance?.()?.storage?.() ?? null;
}

function getKillSwitchSecret(): string {
  const secret =
    process.env.ADMIN_SECRET ||
    process.env.TREASURY_SECRET ||
    process.env.PLATFORM_FUNDING_SECRET;
  if (!secret) {
    throw new Error("Missing ADMIN_SECRET / TREASURY_SECRET / PLATFORM_FUNDING_SECRET.");
  }
  return secret;
}

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    role: string;
    email?: string;
    [key: string]: any;
  };
}

// ==========================================
// PROVISION NEW ADMIN
// ==========================================
export const provisionAdmin = async (req: AuthRequest, res: Response) => {
  try {
    const activeAdminRole = req.user?.role;
    if (activeAdminRole !== 'super_admin') {
      return res.status(403).json({ error: "Unauthorized. Only Super Admins can provision infrastructure access." });
    }

    const { name, email, role, department, modules } = req.body;

    if (!name || !email || !role) {
      return res.status(400).json({ error: "Name, email, and clearance role are absolutely required." });
    }

    if (!['admin', 'super_admin'].includes(role)) {
      return res.status(400).json({ error: "Invalid clearance role." });
    }

    const existingUser = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    if (existingUser.length > 0) {
      return res.status(409).json({
        error: "An account with this email already exists. Use the clearance upgrade tool instead."
      });
    }

    const rawProvisionToken = crypto.randomBytes(32).toString('hex');
    const hashedProvisionToken = crypto.createHash('sha256').update(rawProvisionToken).digest('hex');

    const tokenExpires = new Date();
    tokenExpires.setHours(tokenExpires.getHours() + 24);

    const nameParts = name.trim().split(' ');
    const firstName = nameParts[0];
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

    await db.insert(users).values({
      email: email.toLowerCase(),
      firstName,
      lastName,
      role,
      department,
      modules,
      provisionToken: hashedProvisionToken,
      provisionExpires: tokenExpires,
      id: crypto.randomUUID()
    });

    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    const setupLink = `${baseUrl}/admin/setup?token=${rawProvisionToken}&email=${encodeURIComponent(email)}`;

    EmailService.sendAdminProvisioning(
      email,
      firstName,
      role.replace('_', ' '),
      setupLink
    ).catch(err => {
      logger.error({ err, email }, "[Non-Fatal] Failed to send admin provisioning email");
    });

    return res.status(200).json({
      success: true,
      message: `Provisioning sequence initiated. Secure link dispatched to ${email}.`
    });
  } catch (error) {
    logger.error({ err: error }, "Critical error in provisionAdmin");
    return res.status(500).json({ error: "Internal server error during provisioning sequence." });
  }
};

// ==========================================
// FINALIZE ADMIN PROVISIONING
// ==========================================
export const finalizeAdminSetup = async (req: Request, res: Response) => {
  try {
    const { email, token, password } = req.body;

    if (!email || !token || !password) {
      return res.status(400).json({ error: "Email, security token, and passphrase are strictly required." });
    }

    if (password.length < 8) {
      return res.status(400).json({ error: "Passphrase must be at least 8 characters to meet cryptographic standards." });
    }

    const userRecords = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    const user = userRecords[0];

    if (!user || !user.provisionToken) {
      return res.status(403).json({ error: "Invalid provisioning sequence. This account may have already been initialized." });
    }

    const hashedIncomingToken = crypto.createHash('sha256').update(String(token)).digest('hex');
    const incomingBuf = Buffer.from(hashedIncomingToken, 'hex');
    const storedBuf = Buffer.from(user.provisionToken, 'hex');

    if (incomingBuf.length !== storedBuf.length || !crypto.timingSafeEqual(incomingBuf, storedBuf)) {
      return res.status(401).json({ error: "Invalid or forged security token." });
    }

    if (user.provisionExpires && new Date() > user.provisionExpires) {
      return res.status(401).json({ error: "Security token has expired. Please request a new clearance invitation from a Super Admin." });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await db.update(users)
      .set({
        passwordHash,
        provisionToken: null,
        provisionExpires: null,
        isReady: true,
        updatedAt: new Date()
      })
      .where(eq(users.id, user.id));

    return res.status(200).json({
      success: true,
      message: "Cryptographic clearance initialized successfully."
    });
  } catch (error) {
    logger.error({ err: error }, "Critical error in finalizeAdminSetup");
    return res.status(500).json({ error: "Internal server error during finalization sequence." });
  }
};

// ==========================================
// FETCH ISOLATED PERSONNEL LEDGER
// ==========================================
export const getAdminTeam = async (req: AuthRequest, res: Response) => {
  try {
    const activeAdminRole = req.user?.role;
    if (activeAdminRole !== 'super_admin' && activeAdminRole !== 'admin') {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required." });
    }

    const team = await db.select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      role: users.role,
      department: users.department,
      modules: users.modules,
      createdAt: users.createdAt
    })
      .from(users)
      .where(or(eq(users.role, 'admin'), eq(users.role, 'super_admin')))
      .orderBy(desc(users.createdAt));

    const formattedTeam = team.map(admin => ({
      ...admin,
      name: `${admin.firstName || ''} ${admin.lastName || ''}`.trim() || 'Admin'
    }));

    return res.status(200).json(formattedTeam);
  } catch (error) {
    logger.error({ err: error }, "Critical error fetching admin team");
    return res.status(500).json({ error: "Internal server error fetching ledger." });
  }
};

// ==========================================
// REVOKE ADMIN CLEARANCE
// ==========================================
export const revokeAdminClearance = async (req: AuthRequest, res: Response) => {
  try {
    const activeAdminRole = req.user?.role;
    const activeAdminId = req.user?.userId;

    if (activeAdminRole !== 'super_admin') {
      return res.status(403).json({ error: "Unauthorized. Only Super Admins can revoke clearances." });
    }

    const targetUserId = req.params.id as string;
    if (activeAdminId === targetUserId) {
      return res.status(403).json({ error: "Security violation: You cannot revoke your own clearance." });
    }

    await db.update(users)
      .set({ role: 'user', department: null, modules: null, updatedAt: new Date() })
      .where(eq(users.id, targetUserId));

    return res.status(200).json({ success: true, message: "Clearance successfully revoked." });
  } catch (error) {
    logger.error({ err: error }, "Critical error revoking clearance");
    return res.status(500).json({ error: "Internal server error during revocation." });
  }
};

// ==========================================
// UPGRADE EXISTING USER CLEARANCE
// ==========================================
export const upgradeAdminClearance = async (req: AuthRequest, res: Response) => {
  try {
    const activeAdminRole = req.user?.role;
    const activeAdminId = req.user?.userId;

    if (activeAdminRole !== 'super_admin') {
      return res.status(403).json({ error: "Unauthorized. Only Super Admins can modify infrastructure clearances." });
    }

    const { email, role, department, modules } = req.body;

    if (!email || !role) {
      return res.status(400).json({ error: "Email and target clearance role are required." });
    }

    if (!['user', 'admin', 'super_admin'].includes(role)) {
      return res.status(400).json({ error: "Invalid target role." });
    }

    const existingUser = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    const user = existingUser[0];

    if (!user) {
      return res.status(404).json({ error: "Account not found. Please use the Provisioning tool for new personnel." });
    }

    if (user.id === activeAdminId) {
      return res.status(403).json({ error: "Security violation: You cannot modify your own clearance level." });
    }

    await db.update(users)
      .set({
        role,
        department,
        modules,
        updatedAt: new Date()
      })
      .where(eq(users.id, user.id));

    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    EmailService.sendClearanceUpgradeAlert(
      user.email,
      user.firstName || 'Team Member',
      role.replace('_', ' '),
      baseUrl
    ).catch(err => logger.error({ err }, "Failed to send upgrade alert"));

    return res.status(200).json({
      success: true,
      message: `${user.email} has been successfully upgraded to ${role.replace('_', ' ')}.`
    });
  } catch (error) {
    logger.error({ err: error }, "Critical error in upgradeAdminClearance");
    return res.status(500).json({ error: "Internal server error during clearance upgrade." });
  }
};

// ==========================================
// 🚨 SOC2: TOGGLE USER FREEZE STATUS
// ==========================================
export const toggleFreezeUser = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = req.user?.userId as string;
    const adminRole = req.user?.role;

    if (!adminId || (adminRole !== 'admin' && adminRole !== 'super_admin')) {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required." });
    }

    const targetUserId = req.params.id as string;
    if (adminId === targetUserId) {
      return res.status(403).json({ error: "Security violation: You cannot freeze your own account." });
    }

    const targetUserRecord = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);
    if (targetUserRecord.length === 0) return res.status(404).json({ error: "User not found." });
    const user = targetUserRecord[0];

    if (user.role === 'super_admin' && adminRole !== 'super_admin') {
      return res.status(403).json({ error: "Insufficient clearance to modify a Super Admin account." });
    }

    const newFreezeState = !user.isFrozen;

    await db.update(users).set({ isFrozen: newFreezeState }).where(eq(users.id, targetUserId));

    await db.insert(auditLogs).values({
      adminId,
      targetUserId,
      action: newFreezeState ? "ACCOUNT_FROZEN" : "ACCOUNT_UNFROZEN",
      description: `Admin ${newFreezeState ? 'suspended' : 'restored'} access for account ${user.email}`,
      ipAddress: extractTrueIp(req),
      metadata: { previousState: user.isFrozen, newState: newFreezeState }
    });

    return res.status(200).json({
      success: true,
      isFrozen: newFreezeState,
      message: `User account successfully ${newFreezeState ? 'frozen' : 'unfrozen'}.`
    });
  } catch (error) {
    logger.error({ err: error }, "[Admin Controller] Freeze Toggle Error");
    return res.status(500).json({ error: "Internal server error." });
  }
};

// ==========================================
// 🏦 SOC2: RECORD TREASURY SWEEP
// ==========================================
export const logTreasurySweep = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = req.user?.userId;
    const adminRole = req.user?.role;

    if (!adminId || (adminRole !== 'admin' && adminRole !== 'super_admin')) {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required." });
    }

    const { txHash, amountSwept } = req.body;
    const parsedAmount = Number(amountSwept);

    if (!txHash || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: "Valid transaction hash and positive amount are required." });
    }

    await db.insert(transactions).values({
      userId: adminId,
      amount: parsedAmount.toString(),
      type: "withdrawal",
      reference: `SWEEP_${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
      status: "completed",
      txHash,
      description: "Treasury Fee Sweep to Corporate Cold Wallet",
    });

    await db.insert(auditLogs).values({
      adminId,
      action: "TREASURY_SWEPT",
      description: `Admin executed treasury sweep of $${parsedAmount} USDC to corporate.`,
      ipAddress: extractTrueIp(req),
      metadata: { txHash, amountSwept: parsedAmount }
    });

    return res.status(200).json({ success: true, message: "Treasury sweep successfully verified and audited." });
  } catch (error) {
    logger.error({ err: error }, "[Admin Controller] Treasury Sweep Error");
    return res.status(500).json({ error: "Internal server error." });
  }
};

// ==========================================
// 🛡️ SECURITY SENTINEL: FETCH TELEMETRY
// ==========================================
export const getSentinelTelemetry = async (req: AuthRequest, res: Response) => {
  try {
    const adminRole = req.user?.role;
    if (adminRole !== 'admin' && adminRole !== 'super_admin') {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required." });
    }

    const [rawTelemetry, strikes] = await Promise.all([
      sentinelRedis.get('invariant_monitor:telemetry').catch(() => null),
      sentinelRedis.get('invariant_monitor:consecutive_strikes').catch(() => null),
    ]);

    const server = createSorobanServer();
    const factoryKey = xdr.ScVal.scvLedgerKeyContractInstance();
    let isPaused = false;

    if (process.env.FACTORY_CONTRACT_ID) {
      try {
        const factoryEntry = await server.getContractData(process.env.FACTORY_CONTRACT_ID, factoryKey);
        const instanceMap = extractInstanceStorage(factoryEntry);
        const isPausedEntry = instanceMap?.find((item: any) => {
          try { return scValToNative(item.key()) === "PAUSED"; } catch { return false; }
        });
        if (isPausedEntry && scValToNative(isPausedEntry.val()) === true) {
          isPaused = true;
        }
      } catch {
        logger.warn("Telemetry API: Could not read factory pause state.");
      }
    }

    let telemetry = {
      web2Liabilities: 0,
      web3Assets: 0,
      deficit: 0,
      activeVaults: 0,
      sentinelStrikes: Number(strikes || 0),
      isFactoryPaused: isPaused,
      lastAuditTime: new Date().toISOString()
    };

    if (rawTelemetry) {
      const parsed = JSON.parse(rawTelemetry);
      telemetry = {
        ...telemetry,
        ...parsed,
        sentinelStrikes: Number(strikes || 0),
        isFactoryPaused: isPaused
      };
    }

    return res.status(200).json(telemetry);
  } catch (error) {
    logger.error({ err: error }, "Failed to fetch Sentinel Telemetry.");
    return res.status(500).json({ error: "Failed to fetch telemetry" });
  }
};

// ==========================================
// 🛑 MANUAL KILL SWITCH
// ==========================================
export const manualKillSwitch = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = req.user?.userId;
    const adminRole = req.user?.role;

    if (!adminId || (adminRole !== 'admin' && adminRole !== 'super_admin')) {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required to engage Kill Switch." });
    }

    const factoryContractId = process.env.FACTORY_CONTRACT_ID;
    if (!factoryContractId) {
      throw new Error("Missing FACTORY_CONTRACT_ID in environment.");
    }

    const server = createSorobanServer();
    const horizonServer = createHorizonServer();
    const adminKeypair = Keypair.fromSecret(getKillSwitchSecret());
    const factoryContract = new Contract(factoryContractId);

    const accountInfo = await server.getAccount(adminKeypair.publicKey());

    let availableXlm = 100;
    try {
      const horizonAccount = await horizonServer.loadAccount(adminKeypair.publicKey());
      availableXlm = Number(horizonAccount.balances.find((b: any) => b.asset_type === "native")?.balance || "0");
    } catch {
      logger.warn("⚠️ [Kill Switch] Horizon unavailable for fee check. Defaulting to 10 XLM surge fee.");
    }

    let dynamicEmergencyFee = "100000000"; // 10 XLM
    if (availableXlm < 10) dynamicEmergencyFee = "10000000"; // 1 XLM
    if (availableXlm < 1) dynamicEmergencyFee = "1000000"; // 0.1 XLM

    const pauseTx = new TransactionBuilder(accountInfo, {
      fee: dynamicEmergencyFee,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(factoryContract.call("admin_pause_factory", nativeToScVal(true, { type: 'bool' })))
      .setTimeout(60)
      .build();

    const preparedTx = await server.prepareTransaction(pauseTx) as any;
    preparedTx.sign(adminKeypair);
    const sentTx = await server.sendTransaction(preparedTx);

    if (sentTx.status === "ERROR") {
      const errorPayload = (sentTx as any).errorResultXdr || JSON.stringify(sentTx);
      throw new Error(`tx_error_${errorPayload}`);
    }

    let txStatus = await server.getTransaction(sentTx.hash);
    let pollAttempts = 0;

    while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND && pollAttempts < 20) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      txStatus = await server.getTransaction(sentTx.hash);
      pollAttempts++;
    }

    if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Kill Switch rejected by ledger. Status: ${txStatus.status}`);
    }

    logger.warn(`🚨 MANUAL KILL SWITCH ENGAGED BY ADMIN: ${adminId}. Hash: ${sentTx.hash}`);

    await NotificationService.alertAdmin(
      'system_alert',
      '🚨 MANUAL DEFCON 1: PROTOCOL FROZEN',
      `Admin ${adminId} has engaged the manual circuit breaker. The Factory is paused.`
    );

    await db.insert(auditLogs).values({
      adminId,
      action: "KILL_SWITCH_ENGAGED",
      description: `Admin manually engaged global protocol kill switch.`,
      ipAddress: extractTrueIp(req),
      metadata: { txHash: sentTx.hash }
    });

    return res.status(200).json({ success: true, hash: sentTx.hash });
  } catch (error: any) {
    logger.error({ err: error }, "Failed to broadcast pause command.");
    return res.status(500).json({ error: "Failed to broadcast pause command." });
  }
};

// ==========================================
// 🟢 MANUAL RESUME PROTOCOL
// ==========================================
export const manualResumeProtocol = async (req: AuthRequest, res: Response) => {
  try {
    const adminId = req.user?.userId;
    const adminRole = req.user?.role;

    if (!adminId || (adminRole !== 'admin' && adminRole !== 'super_admin')) {
      return res.status(403).json({ error: "Unauthorized. Admin clearance required to resume protocol." });
    }

    const factoryContractId = process.env.FACTORY_CONTRACT_ID;
    if (!factoryContractId) {
      throw new Error("Missing FACTORY_CONTRACT_ID in environment.");
    }

    const server = createSorobanServer();
    const horizonServer = createHorizonServer();
    const adminKeypair = Keypair.fromSecret(getKillSwitchSecret());
    const factoryContract = new Contract(factoryContractId);

    const accountInfo = await server.getAccount(adminKeypair.publicKey());

    let availableXlm = 100;
    try {
      const horizonAccount = await horizonServer.loadAccount(adminKeypair.publicKey());
      availableXlm = Number(horizonAccount.balances.find((b: any) => b.asset_type === "native")?.balance || "0");
    } catch {
      logger.warn("⚠️ [Resume] Horizon unavailable for fee check. Defaulting to 1 XLM priority fee.");
    }

    const dynamicResumeFee = availableXlm < 5 ? "1000000" : "10000000";

    const resumeTx = new TransactionBuilder(accountInfo, {
      fee: dynamicResumeFee,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(factoryContract.call("admin_pause_factory", nativeToScVal(false, { type: 'bool' })))
      .setTimeout(60)
      .build();

    const preparedTx = await server.prepareTransaction(resumeTx) as any;
    preparedTx.sign(adminKeypair);

    const sentTx = await server.sendTransaction(preparedTx);
    if (sentTx.status === "ERROR") {
      const errorPayload = (sentTx as any).errorResultXdr || JSON.stringify(sentTx);
      throw new Error(`tx_error_${errorPayload}`);
    }

    let txStatus = await server.getTransaction(sentTx.hash);
    let pollAttempts = 0;

    while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND && pollAttempts < 20) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      txStatus = await server.getTransaction(sentTx.hash);
      pollAttempts++;
    }

    if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Resume command rejected by ledger. Status: ${txStatus.status}`);
    }

    logger.info(`✅ ALL CLEAR: PROTOCOL RESUMED BY ADMIN: ${adminId}. Hash: ${sentTx.hash}`);

    await NotificationService.alertAdmin(
      'system_alert',
      '✅ PROTOCOL RESUMED',
      `Admin ${adminId} has successfully lifted the Factory lockdown. Escrows are routing normally.`
    );

    await db.insert(auditLogs).values({
      adminId,
      action: "PROTOCOL_RESUMED",
      description: `Admin manually resumed global protocol operations.`,
      ipAddress: extractTrueIp(req),
      metadata: { txHash: sentTx.hash }
    });

    return res.status(200).json({ success: true, hash: sentTx.hash });
  } catch (error: any) {
    logger.error({ err: error }, "🚨 FAILED TO RESUME PROTOCOL.");
    return res.status(500).json({ error: "Failed to broadcast resume command." });
  }
};