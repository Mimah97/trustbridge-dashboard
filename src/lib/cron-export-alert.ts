import "server-only";

import { StructuredLogger } from "@/lib/logger";
import type { CronExportResult } from "@/lib/cron-export";

const logger = new StructuredLogger("cron-export-alert");

const ALERT_TIMEOUT_MS = 5_000;

/** Maximum accepted length for CRON_EXPORT_EMAIL (RFC 5321 path limit). */
const MAX_EMAIL_LENGTH = 254;

/** Stable reason codes for cron export alert env validation failures. */
export type CronExportAlertEnvErrorCode =
  | "CRON_EXPORT_ALERT_WEBHOOK_URL_INVALID"
  | "CRON_EXPORT_ALERT_WEBHOOK_URL_INSECURE"
  | "CRON_EXPORT_PING_URL_INVALID"
  | "CRON_EXPORT_PING_URL_INSECURE"
  | "CRON_EXPORT_EMAIL_INVALID"
  | "CRON_EXPORT_EMAIL_TOO_LONG"
  | "CRON_EXPORT_ALERT_PAGERDUTY_KEY_INVALID";

export interface CronExportAlertEnvError {
  code: CronExportAlertEnvErrorCode;
  variable: string;
  message: string;
}

export interface CronExportAlertEnvValidationResult {
  ok: boolean;
  errors: CronExportAlertEnvError[];
}

export interface CronExportAlertPayload {
  source: "trustbridge-cron-export";
  status: "error";
  error: string;
  startedAt: string;
  durationMs: number;
  /** NODE_ENV value at dispatch time — helps triage staging vs production alerts. */
  environment: string;
  /** Optional: PagerDuty routing key from CRON_EXPORT_ALERT_PAGERDUTY_KEY. */
  routing_key?: string;
  /** Formatted text for Slack-style webhooks. */
  text?: string;
  /** PagerDuty event action (always "trigger" for failures). */
  event_action?: "trigger";
}

/**
 * Redact PII and secrets from alert text before it leaves the process.
 *
 * Masks:
 *   - Stellar G-addresses (`G` + 55 base32 chars) → `G...<last4>`
 *   - API-key-style secrets (`tb_…`, `sk-…`/`sk_…`, Slack `xox…` tokens)
 *     → `[redacted-secret]`
 *   - `Bearer <token>` credential values → `Bearer [redacted]`
 *
 * Pure function — safe to unit test and reuse in other alert paths.
 */
export function redactAlertText(value: string): string {
  return value
    .replace(/\bG[A-Z2-7]{55}\b/g, (address) => `${address.slice(0, 5)}...${address.slice(-4)}`)
    .replace(
      /\b(tb_[A-Za-z0-9_-]{8,}|sk[-_][A-Za-z0-9_-]{8,}|xox[bap]-[A-Za-z0-9-]+)\b/g,
      "[redacted-secret]"
    )
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*\b/g, "Bearer [redacted]");
}

/**
 * Validate that a URL env var is a well-formed absolute HTTPS URL.
 * Plaintext HTTP and malformed values are rejected with stable reason codes.
 */
function validateHttpsUrl(
  raw: string,
  variable: string,
  invalidCode: CronExportAlertEnvErrorCode,
  insecureCode: CronExportAlertEnvErrorCode
): CronExportAlertEnvError | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      code: invalidCode,
      variable,
      message: `${variable} must be a valid absolute URL`,
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      code: insecureCode,
      variable,
      message: `${variable} must use the https:// scheme`,
    };
  }
  return null;
}

/**
 * Validate the optional cron export alert environment variables.
 *
 * - `CRON_EXPORT_ALERT_WEBHOOK_URL` / `CRON_EXPORT_PING_URL`: must be HTTPS URLs.
 * - `CRON_EXPORT_EMAIL`: must be a well-formed, non-oversized email address.
 * - `CRON_EXPORT_ALERT_PAGERDUTY_KEY`: must be a plausible PagerDuty routing key.
 *   The key value is never included in error messages or logs.
 *
 * Unset/empty variables are treated as disabled and are not errors.
 */
export function validateCronExportAlertEnv(
  env: NodeJS.ProcessEnv = process.env
): CronExportAlertEnvValidationResult {
  const errors: CronExportAlertEnvError[] = [];

  const webhookUrl = env.CRON_EXPORT_ALERT_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    const err = validateHttpsUrl(
      webhookUrl,
      "CRON_EXPORT_ALERT_WEBHOOK_URL",
      "CRON_EXPORT_ALERT_WEBHOOK_URL_INVALID",
      "CRON_EXPORT_ALERT_WEBHOOK_URL_INSECURE"
    );
    if (err) errors.push(err);
  }

  const pingUrl = env.CRON_EXPORT_PING_URL?.trim();
  if (pingUrl) {
    const err = validateHttpsUrl(
      pingUrl,
      "CRON_EXPORT_PING_URL",
      "CRON_EXPORT_PING_URL_INVALID",
      "CRON_EXPORT_PING_URL_INSECURE"
    );
    if (err) errors.push(err);
  }

  const email = env.CRON_EXPORT_EMAIL?.trim();
  if (email) {
    if (email.length > MAX_EMAIL_LENGTH) {
      errors.push({
        code: "CRON_EXPORT_EMAIL_TOO_LONG",
        variable: "CRON_EXPORT_EMAIL",
        message: `CRON_EXPORT_EMAIL must be at most ${MAX_EMAIL_LENGTH} characters`,
      });
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push({
        code: "CRON_EXPORT_EMAIL_INVALID",
        variable: "CRON_EXPORT_EMAIL",
        message: "CRON_EXPORT_EMAIL must be a valid email address",
      });
    }
  }

  const pdKey = env.CRON_EXPORT_ALERT_PAGERDUTY_KEY?.trim();
  if (pdKey && !/^[A-Za-z0-9_-]{16,64}$/.test(pdKey)) {
    // Never echo the key value — only report that it is malformed.
    errors.push({
      code: "CRON_EXPORT_ALERT_PAGERDUTY_KEY_INVALID",
      variable: "CRON_EXPORT_ALERT_PAGERDUTY_KEY",
      message: "CRON_EXPORT_ALERT_PAGERDUTY_KEY must be a 16-64 character routing key",
    });
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Fire an outbound failure-alert webhook when the cron export fails.
 *
 * Destination: `CRON_EXPORT_ALERT_WEBHOOK_URL` env var.
 * If the var is not set the function is a no-op.
 *
 * The POST is fire-and-forget with a 5-second abort timeout.
 * A delivery failure is logged but never re-throws — the alert mechanism must
 * not interfere with the export result or the caller's error handling.
 *
 * @param result  The failed CronExportResult from runCronExport().
 */
export async function sendCronExportAlert(
  result: CronExportResult
): Promise<void> {
  const webhookUrl = process.env.CRON_EXPORT_ALERT_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;

  const webhookError = validateHttpsUrl(
    webhookUrl,
    "CRON_EXPORT_ALERT_WEBHOOK_URL",
    "CRON_EXPORT_ALERT_WEBHOOK_URL_INVALID",
    "CRON_EXPORT_ALERT_WEBHOOK_URL_INSECURE"
  );
  if (webhookError) {
    logger.warn("cron_export_alert_invalid_config", {
      code: webhookError.code,
      variable: webhookError.variable,
    });
    return;
  }

  const error = redactAlertText(result.error ?? "Unknown export failure");
  const environment = process.env.NODE_ENV ?? "unknown";

  const payload: CronExportAlertPayload = {
    source: "trustbridge-cron-export",
    status: "error",
    error,
    startedAt: result.startedAt,
    durationMs: result.durationMs,
    environment,
    // Slack incoming webhooks use the `text` field for the message body.
    text: `🚨 TrustBridge cron export failed (${environment})\nError: ${error}\nStarted: ${result.startedAt} — took ${result.durationMs}ms`,
  };

  // PagerDuty Events API v2 requires a routing_key and event_action.
  const pdKey = process.env.CRON_EXPORT_ALERT_PAGERDUTY_KEY?.trim();
  if (pdKey) {
    if (/^[A-Za-z0-9_-]{16,64}$/.test(pdKey)) {
      payload.routing_key = pdKey;
      payload.event_action = "trigger";
    } else {
      // Never log the key value — only the reason code.
      logger.warn("cron_export_alert_invalid_config", {
        code: "CRON_EXPORT_ALERT_PAGERDUTY_KEY_INVALID",
        variable: "CRON_EXPORT_ALERT_PAGERDUTY_KEY",
      });
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);

  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.warn("cron_export_alert_non_ok", {
        webhookUrl,
        status: response.status,
      });
    } else {
      logger.info("cron_export_alert_sent", { webhookUrl, status: response.status });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // AbortError = timeout; log as warn, not error — the alert delivery
    // failure is secondary to the original export failure.
    logger.warn("cron_export_alert_failed", { webhookUrl, error: message });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Ping a dead-man's-switch / healthcheck URL after a successful export run.
 *
 * Destination: `CRON_EXPORT_PING_URL` env var (e.g. healthchecks.io check-in URL).
 * A missed ping on the external service triggers an alert there.
 * No-op when the var is not set.
 */
export async function pingCronExportSuccess(): Promise<void> {
  const pingUrl = process.env.CRON_EXPORT_PING_URL?.trim();
  if (!pingUrl) return;

  const pingError = validateHttpsUrl(
    pingUrl,
    "CRON_EXPORT_PING_URL",
    "CRON_EXPORT_PING_URL_INVALID",
    "CRON_EXPORT_PING_URL_INSECURE"
  );
  if (pingError) {
    logger.warn("cron_export_ping_invalid_config", {
      code: pingError.code,
      variable: pingError.variable,
    });
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);

  try {
    const response = await fetch(pingUrl, {
      method: "GET",
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.warn("cron_export_ping_non_ok", { pingUrl, status: response.status });
    } else {
      logger.info("cron_export_ping_sent", { pingUrl });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("cron_export_ping_failed", { pingUrl, error: message });
  } finally {
    clearTimeout(timeoutId);
  }
}
