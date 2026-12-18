import "server-only";

import type { NextAuthOptions } from "next-auth";
import GitHubProvider from "next-auth/providers/github";

import type { AppRole } from "@/types";
import { prisma } from "@/lib/prisma";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/session-info";
import { decryptToken, encryptToken } from "@/lib/token-crypto";
import { recordTokenAudit } from "@/lib/token-audit";
import { recordAuditLog } from "@/lib/audit";
import { generateCsrfToken } from "@/lib/csrf";

/**
 * Parse an `org/team-slug` env value into its parts.
 * Returns null when the value is malformed so callers fail closed
 * (no elevated role) instead of matching broadly.
 */
export function parseTeamRef(
  raw: string | undefined | null
): { org: string; teamSlug: string } | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 200) return null;
  const parts = value.split("/");
  if (parts.length !== 2) return null;
  const [org, teamSlug] = parts.map((p) => p.trim());
  if (!org || !teamSlug) return null;
  // GitHub org logins and team slugs: alphanumerics and hyphens.
  const valid = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
  if (!valid.test(org) || !valid.test(teamSlug)) return null;
  return { org, teamSlug };
}

async function isOrgMember(accessToken: string, org: string): Promise<boolean> {
  try {
    const response = await fetch("https://api.github.com/user/orgs?per_page=100", {
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    if (!response.ok) return false;

    const orgs = (await response.json()) as { login: string }[];
    return orgs.some(
      (entry) => entry.login.toLowerCase() === org.toLowerCase()
    );
  } catch {
    return false;
  }
}

async function isTeamMember(
  accessToken: string,
  org: string,
  teamSlug: string,
  username: string
): Promise<boolean> {
  try {
    const response = await fetch(
      "https://api.github.com/orgs/" + encodeURIComponent(org) + "/teams/" + encodeURIComponent(teamSlug) + "/memberships/" + encodeURIComponent(username),
      {
        headers: {
          Authorization: "Bearer " + accessToken,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );

    if (!response.ok) return false;

    const membership = (await response.json()) as { state?: string };
    return membership.state === "active";
  } catch {
    return false;
  }
}

export function getAllowedMaintainerOrgs(): string[] {
  const envOrgs = process.env.ALLOWED_MAINTAINER_ORGS || process.env.GITHUB_MAINTAINER_ORG || "";
  return envOrgs
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
}

/**
 * Returns every org from ALLOWED_MAINTAINER_ORGS that the user is a member of.
 * Used at sign-in to populate the token's `availableOrgs` list.
 * Never throws — API errors are treated as non-membership (fail closed).
 */
export async function resolveAvailableOrgs(
  accessToken: string
): Promise<string[]> {
  const allowedOrgs = getAllowedMaintainerOrgs();
  if (allowedOrgs.length === 0 || !accessToken) return [];

  const results = await Promise.all(
    allowedOrgs.map(async (org) => {
      const member = await isOrgMember(accessToken, org);
      return member ? org : null;
    })
  );

  return results.filter((org): org is string => org !== null);
}

export function verifyTenantAccess(targetOrgId: string, currentOrgId: string): boolean {
  if (!targetOrgId || !currentOrgId) return false;
  return targetOrgId.toLowerCase() === currentOrgId.toLowerCase();
}

/**
 * Resolve a user's RBAC role from GitHub team membership across allowed orgs.
 * Team env vars use the `org/team-slug` format; malformed values fail closed
 * (no elevated role) rather than matching broadly.
 */
async function resolveRole(
  accessToken: string,
  username: string
): Promise<AppRole | null> {
  const allowedOrgs = getAllowedMaintainerOrgs();
  if (allowedOrgs.length === 0 || !accessToken) return null;

  let matchedOrg: string | null = null;
  for (const org of allowedOrgs) {
    const isMember = await isOrgMember(accessToken, org);
    if (isMember) {
      matchedOrg = org;
      break;
    }
  }

  if (!matchedOrg) return null;

  const adminTeam = parseTeamRef(process.env.GITHUB_ADMIN_TEAM);
  if (adminTeam) {
    const isAdmin = await isTeamMember(
      accessToken,
      adminTeam.org,
      adminTeam.teamSlug,
      username
    );
    if (isAdmin) return "admin";
  }

  const operatorTeam = parseTeamRef(process.env.GITHUB_OPERATOR_TEAM);
  if (operatorTeam) {
    const isOperator = await isTeamMember(
      accessToken,
      operatorTeam.org,
      operatorTeam.teamSlug,
      username
    );
    if (isOperator) return "operator";
  }

  return "viewer";
}

export const authOptions: NextAuthOptions = {
  providers: [
    GitHubProvider({
      clientId: process.env.GITHUB_CLIENT_ID ?? "",
      clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "",
      authorization: {
        params: {
          scope: "read:user user:email read:org",
        },
      },
    }),
  ],
  session: {
    strategy: "jwt",
    // Stated explicitly rather than inherited, because the account panel
    // reports this number back to the user. `SESSION_MAX_AGE_SECONDS` in
    // `src/lib/session-info.ts` must stay in step — a test asserts it does.
    maxAge: SESSION_MAX_AGE_SECONDS,
  },
  callbacks: {
    async jwt({ token, account, profile }) {
      if (account?.provider === "github" && profile) {
        // next-auth's base Profile only declares sub/name/email/image; the
        // GitHub provider also returns numeric `id` and `login`.
        const githubProfile = profile as typeof profile & {
          id?: string | number | null;
          login?: string | null;
        };
        const githubId = githubProfile.id?.toString();
        const githubUsername = githubProfile.login;

        if (githubId && githubUsername) {
          let encryptedAccessToken: string | null = null;
          if (account.access_token) {
            try {
              encryptedAccessToken = encryptToken(account.access_token);
            } catch (error) {
              console.error("Failed to encrypt GitHub access token", error);
            }
          }

          const user = await prisma.user.upsert({
            where: { githubId },
            create: {
              githubId,
              githubUsername,
              name: profile.name ?? null,
              email: profile.email ?? null,
              image: profile.image ?? null,
              accessToken: encryptedAccessToken,
            },
            update: {
              githubUsername,
              name: profile.name ?? null,
              email: profile.email ?? null,
              image: profile.image ?? null,
              accessToken: encryptedAccessToken,
            },
          });

          await recordTokenAudit(
            user.id,
            encryptedAccessToken
              ? "token_encrypted_at_signin"
              : "token_encryption_skipped",
            Boolean(encryptedAccessToken)
          );

          token.sub = user.id;
          token.githubUsername = githubUsername;

          const maintainerOrg = process.env.GITHUB_MAINTAINER_ORG?.trim();
          if (maintainerOrg && account.access_token) {
            let isMaintainer = await isOrgMember(
              account.access_token,
              maintainerOrg
            );

            const maintainerTeam = process.env.GITHUB_MAINTAINER_TEAM?.trim();
            if (isMaintainer && maintainerTeam) {
              const isOnTeam = await isTeamMember(
                account.access_token,
                maintainerOrg,
                maintainerTeam,
                githubUsername
              );

              if (!isOnTeam) {
                isMaintainer = false;
                await recordAuditLog({
                  action: "maintainer_access_denied_team",
                  actorId: user.id,
                  actorLogin: githubUsername,
                  metadata: { team: maintainerTeam },
                });
              }
            }

            token.isMaintainer = isMaintainer;

            // Resolve fine-grained RBAC role (best-effort; never blocks
            // sign-in). `account.access_token` is narrowed to string by the
            // branch condition above.
            const role = await resolveRole(
              account.access_token,
              githubUsername
            );
            token.role = role ?? undefined;

            // Audit role denial for non-org members who attempt sign-in.
            if (!role && !isMaintainer) {
              await recordAuditLog({
                action: "rbac_role_denied",
                actorId: user.id,
                actorLogin: githubUsername,
                metadata: { reason: "not_org_member" },
              });
            }
          }
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.sub ?? "";
        session.user.githubUsername = token.githubUsername;
        session.user.isMaintainer = token.isMaintainer ?? false;
        session.user.role = token.role;
      }
      return session;
    },
  },
  events: {
    async signIn({ user }) {
      // Generate a CSRF token for the session on sign-in.
      await generateCsrfToken();
      void user;
    },
  },
};
