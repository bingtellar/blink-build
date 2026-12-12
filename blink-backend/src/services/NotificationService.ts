import { db } from '../db';
import { adminNotifications } from '../schema';
import { logger } from '../logger';

export type AlertType = 'kyc_alert' | 'escrow_alert' | 'fiat_alert' | 'system_alert';
export type AlertSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface AlertDispatchResult {
  db: boolean;
  telegram: 'sent' | 'skipped' | 'failed';
  discord: 'sent' | 'skipped' | 'failed';
  pagerduty: 'sent' | 'skipped' | 'failed';
}

export class NotificationService {
  /**
   * Broadcasts a system/compliance event to Postgres, Discord, PagerDuty v2, and Telegram.
   */
  public static async alertAdmin(
    type: AlertType,
    title: string,
    message: string,
    options?: { forceExternal?: boolean; severity?: AlertSeverity }
  ): Promise<AlertDispatchResult> {
    let dbSuccess = false;

    // 1. Primary Route: Database Persistence for the React UI
    try {
      await db.insert(adminNotifications).values({
        type,
        title,
        message,
      });
      dbSuccess = true;
    } catch (error) {
      logger.error({ err: error, title }, "🚨 CRITICAL: Failed to write admin notification to Postgres.");
    }

    const severity: AlertSeverity =
      options?.severity ||
      (!dbSuccess || type === 'system_alert' ? 'critical' : type === 'fiat_alert' ? 'warning' : 'info');

    const shouldFanOut = Boolean(options?.forceExternal || type === 'system_alert' || !dbSuccess);

    if (!shouldFanOut) {
      // Still send non-critical operational events to Discord if configured (low-noise ops feed)
      const discord = await this.dispatchDiscordAlert(type, title, message, severity, false);
      return { db: dbSuccess, telegram: 'skipped', discord, pagerduty: 'skipped' };
    }

    const [telegram, discord, pagerduty] = await Promise.all([
      this.dispatchTelegramAlert(type, title, message, !dbSuccess),
      this.dispatchDiscordAlert(type, title, message, severity, !dbSuccess),
      this.dispatchPagerDutyAlert(type, title, message, severity, !dbSuccess),
    ]);

    if (!dbSuccess && telegram === 'failed' && discord === 'failed' && pagerduty === 'failed') {
      logger.fatal({ title, message }, "TOTAL ALERT PIPELINE FAILURE across DB, Telegram, Discord, and PagerDuty.");
    }

    return { db: dbSuccess, telegram, discord, pagerduty };
  }

  private static async fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 5000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private static async dispatchDiscordAlert(
    type: AlertType,
    title: string,
    message: string,
    severity: AlertSeverity,
    isDbFailure: boolean
  ): Promise<'sent' | 'skipped' | 'failed'> {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) return 'skipped';

    const colorMap: Record<AlertSeverity, number> = {
      critical: 0xdc2626, // red
      error: 0xea580c,    // orange
      warning: 0xd97706,  // amber
      info: 0x059669,     // emerald
    };

    const description = isDbFailure
      ? `${message}\n\n⚠️ **WARNING:** Postgres persistence failed for this alert.`
      : message;

    try {
      const res = await this.fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'Blink Ops Sentinel',
          embeds: [
            {
              title: `[${severity.toUpperCase()}] ${title}`,
              description,
              color: colorMap[severity],
              fields: [
                { name: 'Category', value: type, inline: true },
                { name: 'Environment', value: process.env.STELLAR_NETWORK || 'mainnet', inline: true },
              ],
              timestamp: new Date().toISOString(),
            },
          ],
        }),
      });

      if (!res.ok) throw new Error(`Discord webhook returned ${res.status}`);
      return 'sent';
    } catch (err) {
      logger.error({ err, title }, "Failed to deliver Discord ops alert.");
      return 'failed';
    }
  }

  private static async dispatchPagerDutyAlert(
    type: AlertType,
    title: string,
    message: string,
    severity: AlertSeverity,
    isDbFailure: boolean
  ): Promise<'sent' | 'skipped' | 'failed'> {
    const routingKey = process.env.PAGERDUTY_ROUTING_KEY;
    if (!routingKey) return 'skipped';

    try {
      const res = await this.fetchWithTimeout('https://events.pagerduty.com/v2/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routing_key: routingKey,
          event_action: 'trigger',
          dedup_key: `blink-${type}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`,
          payload: {
            summary: `[Blink Mainnet] ${title}`,
            source: 'api.ourblink.cash',
            severity,
            component: type,
            custom_details: {
              message,
              dbPersistenceFailed: isDbFailure,
              network: process.env.STELLAR_NETWORK || 'mainnet',
            },
          },
        }),
      });

      if (!res.ok) throw new Error(`PagerDuty Events v2 returned ${res.status}`);
      return 'sent';
    } catch (err) {
      logger.error({ err, title }, "Failed to trigger PagerDuty incident.");
      return 'failed';
    }
  }

  private static async dispatchTelegramAlert(
    type: string,
    title: string,
    message: string,
    isDbFailure: boolean
  ): Promise<'sent' | 'skipped' | 'failed'> {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
      return 'skipped';
    }

    const emoji = type === 'system_alert' ? '🚨' : type === 'fiat_alert' ? '🏦' : type === 'kyc_alert' ? '🛡️' : '🔔';
    const dbWarning = isDbFailure
      ? `\n\n⚠️ *WARNING:* This alert could not be saved to the database. The Postgres connection may be compromised.`
      : '';

    const telegramMsg = `${emoji} *BLINK ADMIN ALERT*\n\n*${title}*\n${message}${dbWarning}`;

    try {
      const response = await this.fetchWithTimeout(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: telegramMsg,
          parse_mode: 'Markdown',
        }),
      });

      if (!response.ok) {
        throw new Error(`Telegram API rejected request with status: ${response.status}`);
      }
      return 'sent';
    } catch (telegramErr) {
      logger.error({ err: telegramErr, title }, "Failed to deliver Telegram alert.");
      return 'failed';
    }
  }
}