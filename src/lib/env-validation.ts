import "server-only";

import { z } from "zod";

import {
  isContractBackedRegistryMode,
  parseRegistryMode,
  VALID_REGISTRY_MODES,
  type RegistryMode,
} from "@/lib/registry-mode";

export const ENV_VALIDATION_REASON_CODES = {
  INVALID_REGISTRY_MODE: "INVALID_REGISTRY_MODE",
  OUTBOX_WORKER_URL_REQUIRED: "OUTBOX_WORKER_URL_REQUIRED",
  CONTRACT_ID_REQUIRED: "CONTRACT_ID_REQUIRED",
  SOROBAN_RPC_URL_REQUIRED: "SOROBAN_RPC_URL_REQUIRED",
  CSRF_SECRET_REQUIRED: "CSRF_SECRET_REQUIRED",
  CSRF_SECRET_TOO_SHORT: "CSRF_SECRET_TOO_SHORT",
  CSRF_SECRET_PLACEHOLDER: "CSRF_SECRET_PLACEHOLDER",
  GITHUB_WEBHOOK_SECRET_REQUIRED: "GITHUB_WEBHOOK_SECRET_REQUIRED",
  GITHUB_WEBHOOK_SECRET_TOO_SHORT: "GITHUB_WEBHOOK_SECRET_TOO_SHORT",
  GITHUB_WEBHOOK_SECRET_PLACEHOLDER: "GITHUB_WEBHOOK_SECRET_PLACEHOLDER",
  GITHUB_TEAM_INVALID: "GITHUB_TEAM_INVALID",
  ALLOWED_MAINTAINER_ORGS_INVALID: "ALLOWED_MAINTAINER_ORGS_INVALID",
} as const;

export type EnvValidationReasonCode =
  (typeof ENV_VALIDATION_REASON_CODES)[keyof typeof ENV_VALIDATION_REASON_CODES];

/**
 * Platform-provided environment variables that are injected by the runtime
 * (Node, Next.js, Vercel) rather than configured by operators. These are
 * intentionally excluded from the `.env.example` / `docs/ENVIRONMENT.md`
 * parity check.
 */
export const PLATFORM_ENV_VARS = ["NODE_ENV", "NEXT_RUNTIME", "VERCEL_ENV"] as const;

const MAX_HTTP_URL_LENGTH = 2048;

/**
 * Minimum length for signing secrets (CSRF_SECRET, GITHUB_WEBHOOK_SECRET).
 * 32 chars matches the entropy of a 256-bit random secret encoded as hex/base64.
 */
export const MIN_SIGNING_SECRET_LENGTH = 32;

/**
 * Common placeholder strings that must never be used as signing secrets.
 */
const PLACEHOLDER_SECRET_PATTERN =
  /^(changeme|change[-_ ]?me|example|your[-_ ]?(secret|key|token)|placeholder|replace[-_ ]?me|secret|test|todo|tbd|none|null|undefined|x+)$/i;

/**
 * Validates a signing secret (CSRF_SECRET / GITHUB_WEBHOOK_SECRET).
 * Returns a stable reason code + message when invalid, or null when valid.
 */
export function validateSigningSecret(
  name: "CSRF_SECRET" | "GITHUB_WEBHOOK_SECRET",
  value: string | undefined,
): { code: EnvValidationReasonCode; message: string } | null {
  const trimmed = (value ?? "").trim();
  const prefix = name === "CSRF_SECRET" ? "CSRF_SECRET" : "GITHUB_WEBHOOK_SECRET";
  if (!trimmed) {
    return {
      code: `${prefix}_REQUIRED` as EnvValidationReasonCode,
      message: `${name} is required in production`,
    };
  }
  if (PLACEHOLDER_SECRET_PATTERN.test(trimmed)) {
    return {
      code: `${prefix}_PLACEHOLDER` as EnvValidationReasonCode,
      message: `${name} must not be a placeholder value`,
    };
  }
  if (trimmed.length < MIN_SIGNING_SECRET_LENGTH) {
    return {
      code: `${prefix}_TOO_SHORT` as EnvValidationReasonCode,
      message: `${name} must be at least ${MIN_SIGNING_SECRET_LENGTH} characters`,
    };
  }
  return null;
}

/**
 * Maximum accepted length for a GitHub team identifier (`org/team-slug`).
 * GitHub org logins are capped at 39 chars and team slugs at 100 chars; the
 * combined bound keeps malformed/oversized env values from being matched.
 */
export const MAX_GITHUB_TEAM_LENGTH = 140;

/**
 * Maximum accepted length for the comma-separated ALLOWED_MAINTAINER_ORGS list.
 */
export const MAX_ALLOWED_MAINTAINER_ORGS_LENGTH = 1024;

/**
 * GitHub org login: alphanumeric with single hyphens, 1-39 chars, no leading or
 * trailing hyphen. Team slug: lowercase alphanumeric with single hyphens.
 */
const GITHUB_ORG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_TEAM_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/**
 * Parses a GitHub team identifier in `org/team-slug` format.
 * Returns null for any malformed, empty, or oversized value so callers fail
 * closed (no elevated role) instead of matching broadly.
 */
export function parseGithubTeamIdentifier(
  value: string | undefined,
): { org: string; teamSlug: string } | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed || trimmed.length > MAX_GITHUB_TEAM_LENGTH) return null;
  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const [org, teamSlug] = parts;
  if (!GITHUB_ORG_PATTERN.test(org)) return null;
  if (!GITHUB_TEAM_SLUG_PATTERN.test(teamSlug)) return null;
  return { org, teamSlug };
}

/**
 * Parses the comma-separated ALLOWED_MAINTAINER_ORGS list. Returns an empty
 * array when the value is empty or contains any malformed/oversized entry so
 * callers fail closed rather than granting maintainer access broadly.
 */
export function parseAllowedMaintainerOrgs(value: string | undefined): string[] {
  const trimmed = (value ?? "").trim();
  if (!trimmed || trimmed.length > MAX_ALLOWED_MAINTAINER_ORGS_LENGTH) return [];
  const entries = trimmed.split(",").map((entry) => entry.trim());
  if (entries.some((entry) => !GITHUB_ORG_PATTERN.test(entry))) return [];
  return entries;
}

/**
 * Validates GITHUB_ADMIN_TEAM / GITHUB_OPERATOR_TEAM at startup. Returns a
 * stable reason code + message when malformed, or null when valid or unset.
 */
export function validateGithubTeamEnv(
  name: "GITHUB_ADMIN_TEAM" | "GITHUB_OPERATOR_TEAM",
  value: string | undefined,
): { code: EnvValidationReasonCode; message: string } | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return null;
  if (!parseGithubTeamIdentifier(trimmed)) {
    return {
      code: ENV_VALIDATION_REASON_CODES.GITHUB_TEAM_INVALID,
      message: `${name} must be in org/team-slug format (e.g. acme/maintainers)`,
    };
  }
  return null;
}

/**
 * Validates ALLOWED_MAINTAINER_ORGS at startup. Returns a stable reason code +
 * message when malformed, or null when valid or unset.
 */
export function validateAllowedMaintainerOrgsEnv(
  value: string | undefined,
): { code: EnvValidationReasonCode; message: string } | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return null;
  if (parseAllowedMaintainerOrgs(trimmed).length === 0) {
    return {
      code: ENV_VALIDATION_REASON_CODES.ALLOWED_MAINTAINER_ORGS_INVALID,
      message:
        "ALLOWED_MAINTAINER_ORGS must be a comma-separated list of GitHub org logins",
    };
  }
  return null;
}

/**
 * Database connection pool configuration parsed from DATABASE_URL.
 */
export interface DatabasePoolConfig {
  connectionLimit?: number;
  poolTimeout?: number;
  idleInTransactionSessionTimeout?: number;
  pgbouncer?: boolean;
  schema?: string;
}

/**
 * Upper bounds for DATABASE_URL pool parameters (documented in docs/ENVIRONMENT.md).
 * - connection_limit: Postgres ships with max_connections=100; a single app
 *   instance asking for more would starve every other client.
 * - pool_timeout: seconds Prisma waits for a free connection.
 * - idle_in_transaction_session_timeout: milliseconds, capped at 24h.
 */
export const DATABASE_POOL_LIMITS = {
  connection_limit: { min: 1, max: 100 },
  pool_timeout: { min: 0, max: 300 },
  idle_in_transaction_session_timeout: { min: 0, max: 86_400_000 },
} as const;

/**
 * Strictly parses a base-10 integer pool parameter. Unlike `parseInt`, values
 * such as "5.5", "10abc", "1e3" or "" are rejected instead of truncated.
 */
function parsePoolInt(
  name: keyof typeof DATABASE_POOL_LIMITS,
  raw: string,
  kind: string,
): number {
  const { min, max } = DATABASE_POOL_LIMITS[name];
  const trimmed = raw.trim();
  const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be ${kind} between ${min} and ${max}`);
  }
  return parsed;
}

/**
 * Parses and validates PostgreSQL connection pool and PgBouncer parameters from DATABASE_URL.
 */
export function parseDatabasePoolConfig(urlStr: string): DatabasePoolConfig {
  try {
    const parsedUrl = new URL(urlStr);
    const params = parsedUrl.searchParams;

    const config: DatabasePoolConfig = {};

    const connectionLimitStr = params.get("connection_limit");
    if (connectionLimitStr !== null) {
      config.connectionLimit = parsePoolInt("connection_limit", connectionLimitStr, "a positive integer");
    }

    const poolTimeoutStr = params.get("pool_timeout");
    if (poolTimeoutStr !== null) {
      config.poolTimeout = parsePoolInt("pool_timeout", poolTimeoutStr, "a non-negative integer");
    }

    const idleTimeoutStr = params.get("idle_in_transaction_session_timeout");
    if (idleTimeoutStr !== null) {
      config.idleInTransactionSessionTimeout = parsePoolInt(
        "idle_in_transaction_session_timeout",
        idleTimeoutStr,
        "a non-negative integer",
      );
    }

    const pgbouncerStr = params.get("pgbouncer");
    if (pgbouncerStr !== null) {
      config.pgbouncer = pgbouncerStr === "true" || pgbouncerStr === "1";
    }

    const schemaStr = params.get("schema");
    if (schemaStr !== null) {
      config.schema = schemaStr;
    }

    return config;
  } catch {
    return {};
  }
}

/**
 * Extracts the set of environment variable names read via `process.env.X`
 * (dot or bracket notation) from a source file's contents. Used by the env
 * parity test to keep `.env.example` and `docs/ENVIRONMENT.md` in sync with
 * actual reads across `src/` and `scripts/`.
 */
export function extractProcessEnvReads(source: string): string[] {
  const names = new Set<string>();
  const dotPattern = /process\.env\.([A-Z][A-Z0-9_]*)/g;
  const bracketPattern = /process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
  let match: RegExpExecArray | null;
  while ((match = dotPattern.exec(source)) !== null) {
    names.add(match[1]);
  }
  while ((match = bracketPattern.exec(source)) !== null) {
    names.add(match[1]);
  }
  return Array.from(names).sort();
}

/**
 * Extracts the set of environment variable names declared in a `.env.example`
 * file (lines of the form `NAME=...`, ignoring comments and blank lines).
 */
export function extractEnvExampleVars(contents: string): string[] {
  const names = new Set<string>();
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(trimmed);
    if (match) names.add(match[1]);
  }
  return Array.from(names).sort();
}

/**
 * Extracts the set of environment variable names documented in
 * `docs/ENVIRONMENT.md` (backticked or bare uppercase identifiers).
 */
export function extractDocumentedEnvVars(contents: string): string[] {
  const names = new Set<string>();
  const pattern = /\b([A-Z][A-Z0-9_]{2,})\b/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(contents)) !== null) {
    names.add(match[1]);
  }
  return Array.from(names).sort();
}

/**
 * Computes env vars that are read in code but missing from either
 * `.env.example` or `docs/ENVIRONMENT.md`, excluding platform-provided vars.
 */
export function findUndocumentedEnvVars(params: {
  reads: string[];
  envExample: string[];
  docs: string[];
  allowlist?: readonly string[];
}): { missingFromEnvExample: string[]; missingFromDocs: string[] } {
  const allow = new Set(params.allowlist ?? PLATFORM_ENV_VARS);
  const envExampleSet = new Set(params.envExample);
  const docsSet = new Set(params.docs);
  const relevant = params.reads.filter((name) => !allow.has(name));
  return {
    missingFromEnvExample: relevant.filter((name) => !envExampleSet.has(name)).sort(),
    missingFromDocs: relevant.filter((name) => !docsSet.has(name)).sort(),
  };
}

/**
 * Zod schema for the runtime environment validated at startup.
 */
export const envSchema = z.object({
  REGISTRY_MODE: z.string().optional(),
  OUTBOX_WORKER_URL: z.string().url().max(MAX_HTTP_URL_LENGTH).optional(),
  CONTRACT_ID: z.string().optional(),
  SOROBAN_RPC_URL: z.string().url().max(MAX_HTTP_URL_LENGTH).optional(),
  CSRF_SECRET: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_ADMIN_TEAM: z.string().optional(),
  GITHUB_OPERATOR_TEAM: z.string().optional(),
  ALLOWED_MAINTAINER_ORGS: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validates the runtime environment. Returns a list of stable reason codes +
 * messages for any invalid configuration, or an empty array when valid.
 */
export function validateEnv(
  env: Record<string, string | undefined> = process.env,
): Array<{ code: EnvValidationReasonCode; message: string }> {
  const errors: Array<{ code: EnvValidationReasonCode; message: string }> = [];

  const registryMode = env.REGISTRY_MODE;
  if (registryMode !== undefined && registryMode !== "") {
    const parsed = parseRegistryMode(registryMode);
    if (!parsed || !VALID_REGISTRY_MODES.includes(parsed as RegistryMode)) {
      errors.push({
        code: ENV_VALIDATION_REASON_CODES.INVALID_REGISTRY_MODE,
        message: `REGISTRY_MODE must be one of: ${VALID_REGISTRY_MODES.join(", ")}`,
      });
    } else if (isContractBackedRegistryMode(parsed as RegistryMode)) {
      if (!env.CONTRACT_ID?.trim()) {
        errors.push({
          code: ENV_VALIDATION_REASON_CODES.CONTRACT_ID_REQUIRED,
          message: "CONTRACT_ID is required when REGISTRY_MODE is contract-backed",
        });
      }
      if (!env.SOROBAN_RPC_URL?.trim()) {
        errors.push({
          code: ENV_VALIDATION_REASON_CODES.SOROBAN_RPC_URL_REQUIRED,
          message: "SOROBAN_RPC_URL is required when REGISTRY_MODE is contract-backed",
        });
      }
    }
  }

  if (env.NODE_ENV === "production") {
    const csrfError = validateSigningSecret("CSRF_SECRET", env.CSRF_SECRET);
    if (csrfError) errors.push(csrfError);
    const webhookError = validateSigningSecret(
      "GITHUB_WEBHOOK_SECRET",
      env.GITHUB_WEBHOOK_SECRET,
    );
    if (webhookError) errors.push(webhookError);
  }

  const adminTeamError = validateGithubTeamEnv("GITHUB_ADMIN_TEAM", env.GITHUB_ADMIN_TEAM);
  if (adminTeamError) errors.push(adminTeamError);
  const operatorTeamError = validateGithubTeamEnv(
    "GITHUB_OPERATOR_TEAM",
    env.GITHUB_OPERATOR_TEAM,
  );
  if (operatorTeamError) errors.push(operatorTeamError);

  const orgsError = validateAllowedMaintainerOrgsEnv(env.ALLOWED_MAINTAINER_ORGS);
  if (orgsError) errors.push(orgsError);

  return errors;
}
