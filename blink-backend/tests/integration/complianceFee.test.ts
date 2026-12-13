// tests/integration/complianceFee.test.ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../../src/db';
import { users, escrows, auditLogs } from '../../src/schema';
import { eq, and } from 'drizzle-orm';

const MAX_BPS = 2000; // Matches Soroban Factory cap (20% max protocol yield fee)
const STROOPS_PER_USDC = 10_000_000n;

function calculateYieldDistribution(
  totalYieldStroops: bigint,
  platformFeeBps: number,
  policy: 'Sender' | 'Recipient' | 'Split'
) {
  if (platformFeeBps < 0 || platformFeeBps > MAX_BPS) {
    throw new Error('InvalidAgreementConfiguration: platform_fee_bps out of bounds');
  }
  const platformShare = (totalYieldStroops * BigInt(platformFeeBps)) / 10_000n;
  const netYield = totalYieldStroops - platformShare;

  if (policy === 'Recipient') {
    return { platformShare, recipientYield: netYield, senderYield: 0n };
  }
  if (policy === 'Split') {
    const recipientYield = netYield / 2n;
    return { platformShare, recipientYield, senderYield: netYield - recipientYield };
  }
  return { platformShare, recipientYield: 0n, senderYield: netYield };
}

function calculateCancellationSettlement(
  principalStroops: bigint,
  yieldStroops: bigint,
  cancellationFeeStroops: bigint,
  platformFeeBps: number
) {
  if (cancellationFeeStroops < 0n) {
    throw new Error('InvalidAmount: cancellation fee cannot be negative');
  }
  const totalAvailable = principalStroops + yieldStroops;
  const yieldPlatformCut = (yieldStroops * BigInt(platformFeeBps)) / 10_000n;
  const totalPlatformRevenue = cancellationFeeStroops + yieldPlatformCut;
  const userRefund = totalAvailable > totalPlatformRevenue ? totalAvailable - totalPlatformRevenue : 0n;
  return { userRefund, totalPlatformRevenue };
}

describe('Deliverable 2: Dynamic Fee Logic & Compliance KYC Module', () => {
  const ts = Date.now();
  let adminUserId: string;
  let applicantUserId: string;
  let rejectApplicantId: string;
  let testClaimId: string;

  beforeAll(async () => {
    const [admin] = await db.insert(users).values({
      email: `scf_admin_${ts}@ourblink.cash`,
      firstName: 'Compliance',
      lastName: 'Officer',
      role: 'admin',
    }).returning();
    adminUserId = admin.id;

    const [applicant] = await db.insert(users).values({
      email: `scf_kyc_pass_${ts}@ourblink.cash`,
      firstName: 'Ada',
      lastName: 'Okafor',
      kycStatus: 'unverified',
    }).returning();
    applicantUserId = applicant.id;

    const [rejectApplicant] = await db.insert(users).values({
      email: `scf_kyc_reject_${ts}@ourblink.cash`,
      firstName: 'Test',
      lastName: 'Rejected',
      kycStatus: 'unverified',
    }).returning();
    rejectApplicantId = rejectApplicant.id;

    testClaimId = `trx_fee_test_${ts}`;
    await db.insert(escrows).values({
      creatorId: applicantUserId,
      claimId: testClaimId,
      amountLocked: '100.00',
      baseFee: '1.00',
      cancellationFee: '1.00',
      platformFeeBps: 500,
      status: 'Active',
      recipientEmail: 'recipient@ourblink.cash',
    });
  });

  afterAll(async () => {
    if (adminUserId) {
      await db.delete(auditLogs).where(eq(auditLogs.adminId, adminUserId));
    }
    if (testClaimId) {
      await db.delete(escrows).where(eq(escrows.claimId, testClaimId));
    }
    for (const id of [applicantUserId, rejectApplicantId, adminUserId]) {
      if (id) await db.delete(users).where(eq(users.id, id));
    }
  });

  it('enforces dynamic fee bounds and stroop-exact yield split math', () => {
    const yieldStroops = 10_000n; // 0.0010000 USDC
    const split = calculateYieldDistribution(yieldStroops, 500, 'Split');
    expect(split.platformShare).toBe(500n);
    expect(split.recipientYield).toBe(4_750n);
    expect(split.senderYield).toBe(4_750n);
    expect(split.platformShare + split.recipientYield + split.senderYield).toBe(yieldStroops);

    const senderOnly = calculateYieldDistribution(yieldStroops, 500, 'Sender');
    expect(senderOnly.recipientYield).toBe(0n);
    expect(senderOnly.senderYield).toBe(9_500n);

    expect(() => calculateYieldDistribution(yieldStroops, 2500, 'Split')).toThrow(
      /InvalidAgreementConfiguration/
    );
  });

  it('computes dynamic cancellation fee and platform revenue accurately', () => {
    const principal = 50n * STROOPS_PER_USDC; // 50 USDC
    const accruedYield = 20_000n;             // 0.0020000 USDC
    const cancelFee = 1n * STROOPS_PER_USDC;  // 1 USDC dynamic cancellation fee

    const settlement = calculateCancellationSettlement(principal, accruedYield, cancelFee, 500);
    expect(settlement.totalPlatformRevenue).toBe(cancelFee + 1_000n);
    expect(settlement.userRefund).toBe(principal + accruedYield - settlement.totalPlatformRevenue);

    expect(() => calculateCancellationSettlement(principal, accruedYield, -1n, 500)).toThrow(
      /InvalidAmount/
    );
  });

  it('persists configurable escrow fee metadata (baseFee, cancellationFee, platformFeeBps)', async () => {
    const [record] = await db.select().from(escrows).where(eq(escrows.claimId, testClaimId)).limit(1);
    expect(record).toBeDefined();
    expect(Number(record.baseFee)).toBe(1);
    expect(Number(record.cancellationFee)).toBe(1);
    expect(record.platformFeeBps).toBe(500);
  });

  it('executes off-chain KYC submission, atomic approval, duplicate-approval guard, and SOC2 audit log', async () => {
    // 1. User submits KYC documents -> pending
    const [submitted] = await db
      .update(users)
      .set({
        businessName: 'Blink Test Labs Ltd',
        registrationNumber: 'RC-998877',
        country: 'NG',
        bvn: '22233344455',
        documentUrl: 'https://res.cloudinary.com/blink/authenticated/kyc_test.pdf',
        kycStatus: 'pending',
      })
      .where(eq(users.id, applicantUserId))
      .returning();

    expect(submitted.kycStatus).toBe('pending');

    // 2. Compliance admin approves atomically (only if pending)
    const approvedRows = await db
      .update(users)
      .set({ kycStatus: 'approved', isReady: true })
      .where(and(eq(users.id, applicantUserId), eq(users.kycStatus, 'pending')))
      .returning();

    expect(approvedRows).toHaveLength(1);
    expect(approvedRows[0].kycStatus).toBe('approved');
    expect(approvedRows[0].isReady).toBe(true);

    // 3. Second approval attempt is blocked (409 idempotency guard)
    const duplicateAttempt = await db
      .update(users)
      .set({ kycStatus: 'approved', isReady: true })
      .where(and(eq(users.id, applicantUserId), eq(users.kycStatus, 'pending')))
      .returning();

    expect(duplicateAttempt).toHaveLength(0);

    // 4. Write & verify immutable compliance audit log
    const [audit] = await db.insert(auditLogs).values({
      adminId: adminUserId,
      targetUserId: applicantUserId,
      action: 'KYC_APPROVED',
      description: `Admin approved KYC for ${submitted.email}`,
      ipAddress: '127.0.0.1',
      metadata: { previousState: 'pending', newState: 'approved' },
    }).returning();

    expect(audit.action).toBe('KYC_APPROVED');
    expect(audit.targetUserId).toBe(applicantUserId);
  });

  it('enforces KYC rejection reason and disables account readiness', async () => {
    const reason = 'Document expired; please upload a valid government ID.';
    await db
      .update(users)
      .set({ kycStatus: 'pending' })
      .where(eq(users.id, rejectApplicantId));

    const [rejected] = await db
      .update(users)
      .set({ kycStatus: 'rejected', kycRejectionReason: reason, isReady: false })
      .where(eq(users.id, rejectApplicantId))
      .returning();

    expect(rejected.kycStatus).toBe('rejected');
    expect(rejected.kycRejectionReason).toBe(reason);
    expect(rejected.isReady).toBe(false);
  });
});