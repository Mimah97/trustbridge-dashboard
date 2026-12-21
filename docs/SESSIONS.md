# Sessions

This document describes how Trustbridge issues, stores, and validates user
sessions. It is the reference for the session-related surfaces referenced from
the project README.

## Overview

Sessions are used to keep a user authenticated across requests. A session is
created on successful sign-in, persisted server-side, and referenced from the
client via an HTTP-only cookie. Session state is never trusted from the client
beyond the opaque session identifier.

## Lifecycle

1. **Creation** — On successful authentication a new session record is created
   with a random, high-entropy identifier. The identifier is set as an
   HTTP-only, `SameSite=Lax`, `Secure` (in production) cookie.
2. **Validation** — Each authenticated request resolves the cookie to a stored
   session, checks expiry, and attaches the associated user to the request
   context.
3. **Refresh** — Active sessions are extended on use up to a configured maximum
   lifetime. Idle sessions expire after the configured idle timeout.
4. **Revocation** — Sign-out, password changes, and explicit revocation delete
   the server-side session record so the cookie can no longer be resolved.

## Rotation

Session identifiers are rotated on every privilege change so that an identifier
an attacker may have pre-set (fixated) before authentication cannot be reused
after the privilege change.

- **On login** — A successful sign-in always issues a fresh session identifier.
  Any pre-authentication session referenced by the incoming cookie is
  invalidated (deleted server-side) before the new identifier is issued. The
  new cookie is set on the same response that completes the login.
- **On org-switch** — Switching the active organization rotates the session
  identifier as well, invalidating the previous identifier. The new session
  carries the same user but the newly selected organization scope.

Rotation is atomic with respect to the privilege change: if the new session
cannot be persisted, the login/org-switch fails and the previous session is
left invalidated rather than silently continuing with a stale identifier.

### Reason codes

Rotation failures surface stable reason codes so callers and operators can
react consistently:

- `session_rotation_failed` — the new session record could not be persisted.
  The request fails; no privileged state is established.
- `session_invalid` — the incoming session identifier is missing, malformed, or
  no longer resolvable (e.g. already rotated or revoked).
- `org_membership_required` — an org-switch was requested for an organization
  the user is not a member of. The session is not rotated.

## Storage

- Session records are stored server-side; the client only ever holds the opaque
  identifier.
- Records include the owning user, creation time, last-seen time, and expiry.
- Expired records are pruned so they cannot be replayed.

## Security properties

- **HTTP-only cookies** prevent JavaScript access to the session identifier.
- **`Secure` cookies** in production prevent transmission over plaintext.
- **`SameSite`** mitigates cross-site request forgery; see `docs/CSRF.md` for
  the CSRF strategy used alongside sessions.
- **Rotation** on privilege change (sign-in, org-switch, password change)
  prevents session fixation by invalidating the pre-rotation identifier.
- **Server-side revocation** ensures sign-out is effective immediately.

## Configuration

Session behavior is controlled by environment configuration (idle timeout,
absolute lifetime, cookie flags). Feature-gated behavior is documented in
`docs/FEATURE_FLAGS.md`.

## Testing

Session flows are exercised by the end-to-end suite. See `docs/E2E_TESTING.md`
for how to run the E2E tests that cover sign-in, session persistence, and
sign-out. Rotation is additionally covered by unit tests for the login and
org-switch paths, including the happy path (old identifier rejected after
rotation) and failure paths (invalid pre-auth session, rotation persistence
failure, org-switch without valid membership).

## Related documentation

- [`docs/FEATURE_FLAGS.md`](./FEATURE_FLAGS.md) — feature flag configuration.
- [`docs/CSRF.md`](./CSRF.md) — CSRF protection used with sessions.
- [`docs/E2E_TESTING.md`](./E2E_TESTING.md) — end-to-end test guide.

## Session info

`GET /api/auth/session-info` returns the authenticated user, the active organization, and the CSRF token for the current session. Clients must send the returned CSRF token in the `x-csrf-token` header on state-changing requests.

## Switching organizations

`POST /api/auth/switch-org` switches the active organization for the current session. It requires a valid session cookie and a matching `x-csrf-token` header. Requests without a valid CSRF token are rejected with `403`.

## Internal routes

- `/api/cron/*` requires the shared cron secret via the `Authorization` header.
- `/api/webhooks/github-org-membership*` requires a valid HMAC-SHA256 signature in the `x-hub-signature-256` header.

These routes are internal and are not part of the public client contract.

# Sessions & Org Resolution

This document describes how the dashboard resolves which organizations a maintainer
may act on, and how that list is stored on the session JWT.

## `resolveAvailableOrgs` (`src/lib/auth.ts`)

`resolveAvailableOrgs` builds the org list stored on the JWT at sign-in and token
refresh. It is the single source of truth for org-scoped authorization in the
dashboard.

### Inputs

- The authenticated GitHub user's org memberships (fetched from the GitHub API).
- `ALLOWED_MAINTAINER_ORGS` — the allowlist of orgs permitted to act on Waves.

### Outputs

- An array of org names the user may switch between via `OrgSwitcher` and
  `POST /api/auth/switch-org`.

### Behavior

- **Single org:** a maintainer in one allowed org receives a one-element list.
- **Multiple orgs:** a maintainer in several allowed orgs receives all of them.
- **Orgs outside `ALLOWED_MAINTAINER_ORGS`:** excluded from the returned list.
- **GitHub API failure:** fails closed — returns an empty list rather than a
  stale or over-broad set.
- **Revoked membership:** membership is re-resolved on token refresh, so a
  maintainer removed from an org since the last refresh no longer sees or can
  switch to that org.

### Security notes

A stale or over-broad org list would let a removed maintainer keep acting on
another org's Wave. Resolution therefore fails closed on API errors and is
recomputed on every token refresh.

## Tests

`resolveAvailableOrgs` is covered by automated tests for the happy path (single
and multiple orgs) and failure paths (disallowed orgs excluded, GitHub API
failure returning an empty list, and revoked membership after the last token
refresh).

## Session rotation (`rotateSession`)

`rotateSession` in `src/lib/api-auth.ts` is the single entry point for rotating a user's session when their privilege scope changes (for example, switching organizations).

### Contract

- **Old session invalidation**: After a successful rotation, the previous session id/token MUST be rejected by all authenticated endpoints. Session fixation across a privilege change is not permitted.
- **New session scope**: The newly issued session MUST carry the new organization id (and any updated privilege claims) from the moment it is returned.
- **CSRF reissue**: A fresh CSRF token MUST be issued alongside the rotated session. The previous CSRF token is no longer valid for the new session.
- **Atomicity**: If rotation fails at any step (storage error, invalid/expired session, org mismatch, CSRF issuance failure), the org switch MUST abort and leave the user on their original session. No half-switched state (new org with old session, or old session invalidated without a replacement) may be persisted.
- **Idempotency**: Repeating a rotation for an already-rotated session is rejected with a stable error rather than silently succeeding.

### Failure modes

| Condition | Behavior |
| --- | --- |
| Session missing, expired, or malformed | Rotation fails; switch aborted; original state untouched. |
| Requested org does not match the user's membership | Rotation fails; switch aborted; no session mutation. |
| Persistence/CSRF issuance error mid-rotation | Rotation fails; switch aborted; old session remains valid. |
| Old session id presented after rotation | Rejected as unauthenticated. |

### Call sites

- `src/app/api/auth/switch-org/route.ts` — invokes `rotateSession` as part of the org switch flow and surfaces rotation failures as actionable errors.
- `src/lib/session-info.ts` — reads the active session's org scope and must reflect the rotated session immediately after a successful switch.

## Operator notes

- Rotating sessions invalidates existing tokens for the affected user; clients must use the newly returned session and CSRF token.
- No new environment variables or secrets are introduced by session rotation.
