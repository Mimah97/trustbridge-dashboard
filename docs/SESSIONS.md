# Sessions

This document describes session rotation, org switching, and CSRF handling for the TrustBridge dashboard.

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

## Testing

Automated tests for `rotateSession` cover:

1. **Happy path**: old session id is rejected after rotation, the new session carries the new org, and a new CSRF token is issued.
2. **Rotation failure**: a failure during rotation aborts the org switch and leaves no half-switched state.
3. **Invalid/expired session or org mismatch**: rotation is rejected with a stable error and no session mutation occurs.

Run the targeted tests with the repository's standard test command (for example `npm test -- api-auth` or the project's configured runner) and include the output in the PR description.

## Operator notes

- Rotating sessions invalidates existing tokens for the affected user; clients must use the newly returned session and CSRF token.
- No new environment variables or secrets are introduced by session rotation.
