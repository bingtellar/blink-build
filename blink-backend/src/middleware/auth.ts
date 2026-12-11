import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

function extractHeaderOrCookieToken(req: Request): string | undefined {
  const cookieToken = req.cookies?.bingtellar_jwt;
  if (cookieToken) return cookieToken;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  return undefined;
}

function verifyAndAttachUser(token: string, req: Request, res: Response, next: NextFunction) {
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("JWT_SECRET is missing");

    const decoded = jwt.verify(token, secret);
    (req as any).user = decoded;
    return next();
  } catch {
    return res.status(403).json({ error: "Session expired or invalid. Please log in again." });
  }
}

/**
 * Standard REST authentication middleware.
 * Accepts ONLY HttpOnly cookies (`bingtellar_jwt`) or `Authorization: Bearer` headers.
 * NEVER accepts query-string tokens.
 */
export const authenticateToken = (req: Request, res: Response, next: NextFunction) => {
  const token = extractHeaderOrCookieToken(req);

  if (!token) {
    return res.status(401).json({ error: "Access denied. No session token provided." });
  }

  return verifyAndAttachUser(token, req, res, next);
};

/**
 * Dedicated SSE authentication middleware.
 * Mount ONLY on EventSource stream endpoints (e.g., GET /api/events/stream).
 */
export const authenticateSseToken = (req: Request, res: Response, next: NextFunction) => {
  const token =
    extractHeaderOrCookieToken(req) ||
    (typeof req.query.token === 'string' ? req.query.token : undefined);

  if (!token) {
    return res.status(401).json({ error: "Access denied. No stream token provided." });
  }

  return verifyAndAttachUser(token, req, res, next);
};