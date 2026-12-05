# Tenant Isolation Model

**Status: database boundary implemented and locally hostile-tested; overall repair remains incomplete and is not production-attested.** Migration 0008 replaces caller-asserted tenant/platform GUC policies with forced RLS and signed, transaction-scoped context. Production credentials/catalog access were not provided.

## Request and job context

- Dashboard routes and pages derive human identity and dashboard session UUID from server-side authentication, then enter `runWithTenant`. The session is signed into the assertion; PostgreSQL verifies that the user/session pair is active, unrevoked, unexpired, and that the actor has current verified membership in the active tenant.
- Bot and worker tenant paths use distinct service roles and service-purpose assertions. PostgreSQL checks the asserted role against `session_user`, validates the assertion HMAC, expiry, transaction-use token and active tenant. Tenant membership is re-read at assertion establishment, so revoked membership/session state is not cached in the database context.
- The database client establishes the signed assertion inside each transaction, wraps pool-level scoped statements in a transaction, and leaves context transaction-local. Commit/rollback returns the connection without a persistent tenant setting. Tests cover concurrent tenants, replay, expiry, rollback, revoked session, cross-tenant claims, and direct-login GUC forgery.
- `AsyncLocalStorage` carries trusted server-side scope to the assertion issuer; it is not itself the authorization boundary. A caller-set `app.tenant_id` or `app.platform` value is ignored by the new policies. A new transaction-local `guardian.context_assertion` setting carries only a signed assertion, which is verified in PostgreSQL and bound to a one-use transaction record.

## RLS and role behavior

Migration `0008_authenticated_tenant_context.sql` drops every prior public policy on every table with `tenant_id`, enables and forces RLS, and installs one authenticated policy. It separately protects `tenants`. Tenant visibility is derived from `guardian_private.current_tenant_id()`, not a caller-selected tenant GUC. `guardian_app`, `guardian_bot` and `guardian_worker` are separate non-owner `NOBYPASSRLS` logins; the `BYPASSRLS` guard role is non-login and owns only context-verification functions/private context data. Runtime roles are not members of it.

The signed human assertion is currently restricted to the dashboard app role and requires a live dashboard session. Service claims are explicit by role and purpose. Platform actions use an authenticated owner identity and target-tenant context; there is no general platform-wide RLS predicate or runtime `BYPASSRLS` membership.

## Remaining blockers and compatibility

- Dashboard authentication and tenant resolution are not yet fully migrated onto the signed boundary: `withServices()` calls `AuthService.authenticate()` and `resolveTenant()` before entering the request tenant scope. Those helpers update/read `dashboard_sessions`, `tenant_members` and `tenants`; the complete login/session lifecycle has not been tested through the direct restricted login and may fail closed under forced RLS. OAuth callback, owner bootstrap and identity mutations also include pre-tenant work. This is a production blocker, not a verified working route path.
- `runWithPlatformScope()` remains an application async-scope helper, not a database-wide authorization. Its unscoped queries fail closed against RLS; global worker cleanup, owner bootstrap and other identity/maintenance paths need explicit audited provenance or must be redesigned. Do not treat the helper name as an RLS bypass.
- Runtime DML grants over non-tenant tables remain broader than a final least-privilege matrix. The pg-boss internal schema and queue ownership/grants have not been independently designed or inspected.
- Service worker assertions prove a trusted worker role and active target tenant, but the complete pg-boss job/queue provenance chain and all global worker operations still need review. No transaction should be held across Discord or other external calls; maintain that boundary while migrating any remaining paths.
- Migration `0008` is tested on a fresh embedded PostgreSQL database and on a legacy-upgrade fixture. It has not been applied to a production copy; no production data-integrity scan, lock analysis, or catalog evidence is available.

## Verification

The full local suite has passed **601 tests across 38 files**. Direct hostile-tenant tests connected as `guardian_app` (not `SET ROLE`) and verified forged GUCs cannot read/write another tenant, signed context limits results, expired/replayed/unauthorized claims fail closed, and the runtime role is not owner/superuser/BYPASSRLS or a member of owner/guard roles. These results do not attest to deployed production roles, PostgreSQL catalogs, queue behavior or a live Ubuntu/Discord deployment.
