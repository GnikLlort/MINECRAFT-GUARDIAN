# Database Role Model

**Status: implemented in source and embedded-PostgreSQL tested; not production-verified.** The checked-in code and migrations now define role separation and signed transaction context. Production role catalogs, ownership, memberships and ACLs have not been inspected because no production database access was supplied.

## Roles

Provision with `pnpm db:security-provision-roles`, using a trusted PostgreSQL administrator and five distinct passwords (`GUARDIAN_MIGRATOR_PASSWORD`, `GUARDIAN_APP_PASSWORD`, `GUARDIAN_AUTH_PASSWORD`, `GUARDIAN_BOT_PASSWORD`, and `GUARDIAN_WORKER_PASSWORD`):

- `guardian_schema_owner`: `NOLOGIN`, non-superuser, no `BYPASSRLS`; owns application schema objects.
- `guardian_migrator`: dedicated login for one-shot migrations; may assume `guardian_schema_owner` and assign the private guard as a function owner. It is not a runtime credential.
- `guardian_app`, `guardian_bot`, `guardian_worker`: separate logins; no ownership, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, or membership in the owner/guard roles.
- `guardian_auth`: dashboard-only identity broker. It has `BYPASSRLS` because login/session and membership discovery happen before tenant context exists, but it is **not** a tenant-data login: direct table grants are limited to users (read/insert plus column-limited update), dashboard sessions, OAuth state, tenant catalog (read-only), membership rows (read plus narrowly column-limited owner-sync inserts; no updates or deletes), legacy role/permission reads, and append-only audit inserts. Table-level INSERT is required by the current Drizzle repository statements, which include default-valued columns; review this capability as part of the trusted dashboard boundary. It has no grants on tenant business tables or write access to tenant catalog status/profile. Keep this credential only in the dashboard service environment.
- `guardian_rls_guard`: `NOLOGIN`, `BYPASSRLS`, narrowly used as owner of signed-context verifier functions and private context tables. Runtime roles have no membership in it.

The provisioning script installs `pgcrypto`, sets database/schema ownership and grants, transfers existing application objects (including enum/domain types and dependent sequences), revokes default runtime grants on newly created public tables/sequences, and installs or rotates the signed-context key after migration. It also revokes direct runtime access to globally scoped users, dashboard sessions, and OAuth state; these records are available only through `guardian_auth` and the private RLS verifier. New tables now fail closed unless their migration explicitly grants the intended roles. Object transfer is non-destructive but requires a reviewed maintenance window. It must be run by a trusted administrator; do not run it against production without a verified backup, restore test and catalog/data review.

## Runtime grants and known limitations

Migration `0008_authenticated_tenant_context.sql` replaces the old caller-GUC policies on every public table with a `tenant_id` plus the `tenants` root table. It enables and forces RLS and grants runtime DML so existing application paths continue to work under those policies. The role provisioner configures separate URLs for dashboard, bot and worker, with a shared issuer key in each trusted service process.

This is not yet a least-privilege matrix for every non-tenant table. Some global/identity tables still have broad runtime DML grants, and pg-boss's internal schema is outside the Drizzle inventory and has no separately verified role/ownership design. First-tenant creation (`TenantInstallService.complete` and bot `GuildCreate` provisioning), owner bootstrap, and most global worker/platform operations do not yet have reviewed narrow database capabilities; under restricted roles they are expected to fail closed and must not be advertised as supported. Expired session/OAuth-state cleanup is now an exception: worker can execute fixed-window security-definer prune functions but cannot directly read or mutate those identity tables. Those grants and queue privileges require a complete query-path/catalog review before production approval.

| Operation                      | Role / enforcement                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema changes and migrations  | `guardian_migrator` via explicit migration URL, assuming the non-login schema owner                                                                     |
| Tenant-scoped dashboard        | `guardian_app`, transaction-scoped signed human assertion bound to an active dashboard session and membership                                           |
| Pre-tenant dashboard identity  | `guardian_auth`, limited direct ACLs for OAuth/session/user and membership discovery; bypass is table-grant constrained, never used for business tables |
| Tenant-scoped bot work         | `guardian_bot`, signed service assertion tied to active tenant                                                                                          |
| Tenant-scoped worker work      | `guardian_worker`, signed service assertion tied to active tenant                                                                                       |
| Context verification           | `guardian_rls_guard` security-definer functions; not a runtime login or runtime membership                                                              |
| Cross-tenant/global operations | No general RLS bypass is granted. Existing startup/maintenance/backup paths still need explicit, reviewed provenance and compatibility work             |

The direct restricted-login tests query catalogs to verify `guardian_app` is not superuser, table owner, `BYPASSRLS`, or a member of the owner/guard roles. They also verify forged `app.tenant_id`, `app.platform` and an unsigned context cannot expose tenant data. These are embedded-PostgreSQL results only, not evidence of production catalog state.

## Credentials and operation

Production dashboard configuration requires direct `guardian_app` and `guardian_auth` URLs; bot and worker require their matching direct logins. The migration URL is validated by migration commands only, so it need not be present in runtime services. Production systemd units use common settings plus separate dashboard, bot, worker, and migration environment files. Never put every role URL in a shared environment file. The signed context key belongs only to services that issue assertions and to the migration/provisioning procedure when needed; never pass it through SQL or user-controlled input.

The migration depends on role provisioning and the `pgcrypto` extension being installed before `0008`. Validate current table, sequence, type, function, schema and queue ownership; role memberships; direct ACLs/default ACLs; and data integrity on a production-like copy before any live rollout. No production migration or catalog query has been performed in this worktree.
