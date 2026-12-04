# Security repair status — incomplete

This is an incremental repair, **not** a declaration that the application is safe for a public multi-tenant SaaS deployment. Do not deploy it as such until the critical outstanding work below has been completed and independently verified. The separate Arena.ai audit was not supplied: the request contained only a placeholder.

## Changes made

- `packages/notifications/src/router.ts`: scope route cache keys and invalidation by tenant and guild.
- `packages/notifications/src/channels.ts`: scope snapshots by tenant and guild, check the guild against the tenant record, refresh destination validation, fail closed if the bot member cannot be found, and calculate public visibility using the everyone role rather than the bot's roles.
- `packages/notifications/src/service.ts`: tenant-filter delivery lookup, retry, scheduled retries, and pruning; check active tenant status and resolve the channel in the tenant's guild before sending.
- `packages/permissions/src/entitlements.ts`: reject disabled Minecraft server slots even when their limit is null, and reject non-active tenants at these entitlement checks.
- `apps/bot/src/runtime.ts`: re-read tenant status before using a cached runtime and discard inactive runtimes.
- `apps/dashboard/src/server/auth.ts`: prevent a thrown token-revocation error from overriding the login outcome; log only a state identifier.
- `tests/integration/notification-tenant-regression.test.ts`: two-tenant routing, caching, destination and retry checks, suspension and slot tests. `tests/integration/auth.test.ts` adds a revocation-failure test. `tests/integration/notifications.test.ts` and `tests/integration/worker.test.ts` explicitly assign tenant IDs to delivery fixtures.
- No migrations were created; no data was intentionally deleted. No global-owner management controls were added.

### Compatibility note

Historical `notification_deliveries` rows with a null `tenant_id` are now excluded from tenant retries and pruning rather than being treated as belonging to any tenant. Migration 0004 did not backfill those rows. They are preserved, but a safe operator-reviewed attribution/backfill strategy is still needed; guessing a tenant would risk disclosure. Existing caches and live in-flight operations also require further concurrency testing.

## Resolution matrix

A status of **Partial** means the full acceptance criteria are not met. “—” means no change or issue-specific regression test was added in this pass. Test names refer to the files above.

| Request | Severity | Status | Files changed | Regression test / missing work |
|---|---|---|---|---|
| 3. NotificationRouter cache | Critical | Partial | `packages/notifications/src/router.ts`, `packages/notifications/src/service.ts` | `routes two tenants independently through cache hits, changes and expiration`; broader dispatch and concurrent invalidation audit still needed |
| 4. ChannelDirectory cache / routing | Critical | Partial | `packages/notifications/src/channels.ts`, `packages/notifications/src/service.ts` | `isolates snapshots and rejects foreign or deleted channels even after caching`; `does not send an override to a different guild or let another tenant retry it`. Full live permission/sensitive-content revalidation at dispatch and all stale cases remain |
| 5. Discord installation / OAuth | Critical | Not fixed | — | Full lifecycle and session-bound state tests needed; `listBotGuilds` uses a bot token against the user guild endpoint and the authorization-code flow remains unresolved |
| 6. Minecraft monitoring SSRF | Critical | Not fixed | — | DNS, IPv4/IPv6, SRV, rebinding and public server tests needed; existing Java and Bedrock monitoring remain capable of network connections without the requested boundary |
| 7. Cross-entry-point entitlements | Critical | Partial | `packages/permissions/src/entitlements.ts` | Non-active tenant checks improved for specific methods only; central dashboard/bot/event/worker/notification enforcement and tests remain |
| 8. Guild ownership synchronization | High | Not fixed | — | Ownership-transfer, stale-session, audit, and unverifiable-owner tests needed |
| 9. PostgreSQL RLS and database roles | High | Not fixed | — | Migration 0005 documents that the application connects as table owner; ordinary custom session variables are not a secure privilege boundary. Role separation, transaction context, repository audit and adversarial tests remain |
| 10. Suspended tenant operation | High | Partial | `apps/bot/src/runtime.ts`, `packages/notifications/src/service.ts`, `packages/permissions/src/entitlements.ts` | `stops returning a cached bot runtime after suspension and resumes after reactivation`; `does not deliver pending notifications while suspended`. All paths, concurrent in-flight work and owner workflow remain unverified |
| 11. Disabled Minecraft slots | High | Fixed for the tested check | `packages/permissions/src/entitlements.ts` | `rejects disabled server slots regardless of limit and respects enabled limits`; other limit-based feature usages have not been comprehensively audited |
| 12. Concurrent quota bypass | High | Not fixed | — | Transactional quota enforcement and concurrent creation tests needed |
| 13. Tenant-specific Minecraft retention | High | Not fixed | — | Worker still uses 90 days; per-tenant retention tests needed |
| 14. Complete tenant export | High | Not fixed | — | Inventory, redaction, scalability and cross-tenant tests needed |
| 15. Deletion-request processing | High | Not fixed | — | Owner queue, review, authorization, confirmation, data handling and tests needed |
| 16. Tenant-aware rate limits | Medium | Not fixed | — | Route-by-route implementation and multi-tenant tests needed |
| 17. OAuth token revocation | Medium | Partial | `apps/dashboard/src/server/auth.ts` | `preserves a successful login when token revocation throws`; the current OAuth client itself swallows network failures, so real revocation failures are not reliably logged |
| 18. Dashboard host / port | Medium | Not fixed | — | Configuration, native proxy deployment documentation and tests needed |
| 19. Automated CI | Medium | Not fixed | — | Workflow not added or run |
| 20. Documentation / Java-only scope | Medium | Not fixed | — | Existing Bedrock functionality and claims remain; compatibility, deployment, owner and security documentation need review |
| 21–23. Owner overview and tenant management | High | Not fixed | — | Existing console remains read-only; management, confirmation and cross-path suspension tests needed |
| 24. Owner subscription management | High | Not fixed | — | Manual changes, history, confirmation and tests needed |
| 25. Owner plan management | High | Not fixed | — | Plan editing and tests needed |
| 26. Tenant entitlement overrides UI / operations | High | Not fixed | — | Existing storage/resolution is not the requested owner management workflow; history, expiry and end-to-end tests needed |
| 27. Owner administrative security | Critical | Not fixed | — | New privileged routes and independent authorization, CSRF, rate-limit and stale-session tests needed |
| 28. Owner platform audit log | High | Not fixed | — | Dedicated audit for restored mutations and tamper-resistance tests needed |
| 29. Global-owner acceptance tests | High | Not fixed | — | Full acceptance scenarios not implemented or verified |
| 30. Additional Arena.ai audit | Unknown | Not assessed | — | Audit text not supplied |

## Verification

Commands were executed from the repository root using `PATH=/home/user/.local/bin:$PATH` for the Corepack pnpm shim.

| Command | Result |
|---|---|
| `corepack pnpm install --frozen-lockfile` | Passed, pnpm 12.26.0. |
| `pnpm typecheck` | Passed after the final code changes. No test count. |
| `pnpm test:unit` | Passed: 190 tests, 0 failed. Run before the last ChannelDirectory changes. |
| `pnpm test:integration` | Passed: 345 tests, 0 failed, including migrated embedded PostgreSQL and legacy-upgrade tests. Run before the last ChannelDirectory changes. An earlier run failed 3 worker tests due to null-tenant test fixtures; fixtures were corrected and the full suite rerun. |
| `pnpm exec vitest run --project integration tests/integration/notification-tenant-regression.test.ts tests/integration/dashboard-routes.test.ts` | Passed after the last ChannelDirectory changes: 64 tests, 0 failed. |
| `pnpm build` | Passed before the last ChannelDirectory changes; dashboard production build completed. This does not establish production readiness. |
| `pnpm format:check` | Failed: Prettier reported 123 files; the repository has widespread pre-existing formatting differences as well as modified files. |
| `pnpm exec prettier --check tests/integration/notification-tenant-regression.test.ts` | Passed before the last test edit; the test was formatted again after that edit. |
| `git diff --check` | Passed before the last ChannelDirectory edit. |

No lint command is configured. No live Discord installation, Ubuntu VPS, actual non-owner application database role, payment integration, or external security test was exercised. Existing migration tests use embedded PostgreSQL and do not prove the requested RLS boundary or every production upgrade scenario.

## Global-owner capabilities

The existing authenticated owner console remains read-only. Its existing overview, tenant and plan viewing, and audit viewing were not restored into the requested mutation workflows. Suspension/reactivation, plan/subscription assignment, plan editing, overrides, and deletion processing are **not** operational through the requested owner management interface.
