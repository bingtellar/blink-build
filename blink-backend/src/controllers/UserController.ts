import { Request, Response } from 'express';
import { db } from '../db';
import { users } from '../schema';
import { eq } from 'drizzle-orm';
import { logger } from '../logger';

/**
 * 🌟 HIGH-INTEGRITY BALANCE SYNC
 * The PostgreSQL Virtual Ledger is the absolute source of truth for platform availability.
 */
export const syncAndGetWalletBalance = async (userId: string): Promise<number> => {
  const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (userRecord.length === 0) return 0;

  const user = userRecord[0];
  const safeDbBalance = user.balance || "0";
  return parseFloat(safeDbBalance);
};

/**
 * 🌟 FETCH DASHBOARD PROFILE
 */
export const getUserProfile = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized request." });
    }

    await syncAndGetWalletBalance(userId);

    const userRecord = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (userRecord.length === 0) {
      return res.status(404).json({ error: "User profile not found." });
    }

    const user = userRecord[0];
    const { passwordHash: _ph, resetToken: _rt, resetOtp: _ro, ...safeUser } = user;

    const formattedUser = {
      ...safeUser,
      name: `${user.firstName} ${user.lastName}`,
      type: user.accountType === "business" ? "Business" : "Individual",
      balance: parseFloat(user.balance || "0")
    };

    return res.status(200).json({ success: true, user: formattedUser });
  } catch (error) {
    logger.error({ err: error }, "Failed to fetch user profile.");
    return res.status(500).json({ error: "Internal server error fetching profile." });
  }
};

/**
 * FETCH USER IDENTITY
 */
export const lookupUserIdentity = async (req: Request, res: Response) => {
  try {
    const email = (req.query.email as string)?.toLowerCase().trim();
    if (!email) return res.status(400).json({ error: "Email query parameter required." });

    const targetUser = await db.select({
      firstName: users.firstName,
      lastName: users.lastName,
      businessName: users.businessName,
    }).from(users).where(eq(users.email, email)).limit(1);

    if (targetUser.length > 0) {
      const user = targetUser[0];
      const displayName = user.businessName || `${user.firstName} ${user.lastName || ''}`.trim();
      return res.json({ isBlinkUser: true, name: displayName });
    }

    return res.json({ isBlinkUser: false });
  } catch {
    return res.status(500).json({ error: "Identity resolution failed." });
  }
};

/**
 * 🌟 UPDATE USER PROFILE (Finalize Google Auth / Account Setup)
 */
export const updateUser = async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const sessionUserId = (req as any).user.userId;
    if (sessionUserId !== id) {
      return res.status(403).json({ error: "Forbidden: You cannot modify a different user's account." });
    }

    const {
      accountType,
      country,
      services,
      walletAddress,
      encryptedWalletKey,
      timezone
    } = req.body;

    if (!walletAddress || !encryptedWalletKey) {
      return res.status(400).json({ error: "Cryptographic wallet keys are strictly required to finalize this account." });
    }

    const updatedUsers = await db.update(users)
      .set({
        accountType,
        country,
        services,
        walletAddress,
        encryptedWalletKey,
        timezone,
        updatedAt: new Date()
      })
      .where(eq(users.id, id))
      .returning();

    const updatedUser = updatedUsers[0];
    if (!updatedUser) {
      return res.status(404).json({ error: "User not found." });
    }

    const formattedUser = {
      id: updatedUser.id,
      email: updatedUser.email,
      firstName: updatedUser.firstName,
      lastName: updatedUser.lastName,
      name: `${updatedUser.firstName || ''} ${updatedUser.lastName || ''}`.trim(),
      type: updatedUser.accountType === "business" ? "Business" : "Individual",
      walletAddress: updatedUser.walletAddress,
      encryptedWalletKey: updatedUser.encryptedWalletKey,
      balance: parseFloat(updatedUser.balance || '0'),
      isReady: updatedUser.isReady,
      kycStatus: updatedUser.kycStatus
    };

    return res.status(200).json({
      message: "Account setup finalized successfully.",
      user: formattedUser
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to update user profile.");
    return res.status(500).json({ error: "Failed to update user profile." });
  }
};