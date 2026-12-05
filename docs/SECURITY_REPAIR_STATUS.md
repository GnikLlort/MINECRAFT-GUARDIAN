# Security repair status — incomplete, not production-ready

This is a partial repair, not an assurance that the application is safe for a public multi-tenant SaaS. Do not deploy it as such until the blockers below are fixed and independently verified. The additional Arena.ai audit was not supplied.

## Resolution matrix

| Area | Status | Implemented and remaining work |
|---|---|---|
| Global owner identity and actions | Partial | Platform mutation handlers compare the authenticated Discord ID with server-side `OWNER_DISCORD_ID`. Status, manual subscription/trial and overrides require confirmation, reason, same-origin, CSRF and a process-local rate limit. Both audit entries and the change share a transaction. Wider entry-point and stale-session verification remains. |
| Tenant and database isolation / RLS | **Blocker** | Some notification and Minecraft operations now carry tenant predicates. Migration 0005 is not an effective hostile-tenant boundary: the documented application role owns tables and bypasses RLS, while policies trust caller-settable custom settings. Role separation, trustworthy context, repository audit, non-owner application-role tests and safe upgrade are still required. |
| Discord installation / OAuth | **Blocker** | Installation state is not adequately bound to the initiating user; the OAuth installation flow and guild authority validation still need repair and real lifecycle tests. The separate installation-status refresh now looks up the target guild, bot membership and guild roles directly; it is mocked in tests, not verified against live Discord. Revocation failures are surfaced safely and logged without blocking login. |
| Notifications | Partial | Route and channel caches are keyed by tenant and guild; retries, pruning, destination resolution and send-time tenant status are constrained. Broader races, cached data and live permission checks remain to be audited. Null-tenant historical deliveries are preserved but excluded from retries and pruning; they need operator-reviewed attribution. |
| Suspension and entitlement enforcement | Partial | Cached bot runtime and notification delivery recheck status; Minecraft dispatch, queued execution and creation recheck relevant entitlements. Other bot, worker, events, dashboard and in-flight actions still need comprehensive enforcement and race testing. Suspension is not a complete security boundary. |
| Java monitoring and outbound connections | Partial | New monitoring is Java-only; legacy Bedrock records remain stored and are skipped, not reinterpreted. Java lookup validates hosts/ports and all DNS answers, rejects special-use addresses, pins the selected numeric IP and bounds DNS/socket waits. Broader adversarial testing and network-layer egress controls are still required; legacy protocol code remains in the repository. |
| Minecraft quota and history | Partial | Server quota check and insertion serialize per tenant with an advisory transaction lock, also used by the new owner mutations. Due selection and retention are tenant-scoped; history retention uses plan entitlements. Check all other writers and concurrent paths before treating this as a universal quota guarantee. |
| Guild ownership synchronization | Not fixed | Transfers, stale sessions and unverifiable guild ownership remain to be secured and tested. |
| Owner console | Partial | Tenant detail UI can suspend/reactivate, manually assign an existing plan/trial, and set/remove feature overrides. It records platform and tenant audit entries; no payment is processed. Member management, plan editing, deletion processing, comprehensive history and full acceptance tests remain incomplete. |
| Export and deletion | Not fixed | Complete export inventory/redaction, owner review queue, authorization and deletion processing remain. |
| Rate limiting | Partial | New platform action limiter is per-process. Tenant-aware/distributed coverage across entry points remains incomplete. |
| Deployment, operations and CI | Not fixed | Dashboard start script hardcodes `0.0.0.0:3000`; native Ubuntu deployment needs a restricted network boundary and a tested role/migration design. CI and real VPS/Discord tests have not been completed. Documentation elsewhere may still describe legacy Bedrock or prior behavior. |
| Additional Arena.ai audit | Not assessed | The audit text was not supplied. |

## Verification in this worktree

Commands run from the repository root using the Corepack pnpm 12.26.0 shim. These are local results, not CI results.

- `pnpm typecheck`: passed after the tenant selection form security fix.
- `pnpm test:unit`: **227 passed**, 14 files, after the page scoping and installation-status changes.
- `pnpm test:integration`: **359 passed**, 23 files, including direct installation-status mocks and nested guild-scope checks. An earlier run had 358 passed and 1 failed because a backup test compared a fixed fixture time to the changing wall clock. Its assertion and file mtime were made deterministic, and the full suite reran successfully. Tests use embedded PostgreSQL and do not prove the actual application role or protect against forged custom settings.
- `pnpm build`: passed after the tenant selection form security fix.
- Latest targeted integration: `pnpm exec vitest run --project integration tests/integration/dashboard-routes.test.ts` passed **66 tests**, including authenticated tenant selection, form CSRF and origin/Fetch Metadata rejection. Latest targeted HTTP/request unit tests: **31 passed**. The full unit and integration suites above were run before the tenant selection form change; the form has not been tested against a live browser.
- Earlier targeted Java/network tests: **52 passed**; earlier Minecraft/worker/auth integration run: **55 passed**, before owner endpoint changes.
- Earlier `pnpm format:check`: failed on 123 files, including widespread pre-existing differences. No repository-wide reformat was applied.
- No live Discord installation, network penetration test, payment integration, real Ubuntu deployment, restricted production application role, or independently reviewed security assessment was exercised.

No migrations were created in this pass and no stored data was intentionally deleted. Review all code and test changes and re-run verification on the exact revision being deployed. There is no billing integration implied by manual subscriptions.
