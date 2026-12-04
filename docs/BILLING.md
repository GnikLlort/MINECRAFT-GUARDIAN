# Plans, entitlements and the billing integration boundary

This document describes what exists today and where a real payment provider
plugs in. **No payment provider is integrated and no money can move.** There is
no checkout, no invoice, no proration, no tax handling and no dunning in this
codebase, and there are no prices in code.

## 1. What is implemented

| Piece                         | Where                                                                                                             | State                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Plans with price and interval | `plans` (`price_cents`, `currency`, `billing_interval`, `is_public`, `self_service`, `sort_order`, `archived_at`) | Implemented             |
| Feature toggles and limits    | `plan_entitlements` (`feature`, `enabled`, `limit_value`)                                                         | Implemented             |
| Per-tenant overrides          | `tenant_feature_entitlements`                                                                                     | Implemented             |
| Subscription per tenant       | `tenant_subscriptions` (`status`, `period`, `source`, `external_reference`)                                       | Implemented             |
| Resolution and enforcement    | `EntitlementService` + `guard({feature})` + limits                                                                | Implemented and tested  |
| Platform plan matrix (read)   | `GET /api/platform/plans`, `/platform/plans`                                                                      | Read-only monitoring    |
| Plan / override / re-plan     | SQL: `plan_entitlements`, `tenant_feature_entitlements`, `tenant_subscriptions`                                   | Operator only (no HTTP) |
| Free plan on install          | `TenantInstallService`, migration `0004`                                                                          | Implemented and tested  |
| Plan and override audit       | `tenant_audit_logs`, `writeTenantAuditLog`                                                                        | Implemented             |
| Provider checkout / webhooks  | —                                                                                                                 | **Not implemented**     |

Prices live only in `plans.price_cents` / `plans.currency`. Nothing in
TypeScript compares a plan code to a price, and no route returns a price that
is not read from the database. The seeded plans (`free`, `pro`, `business`,
`enterprise`) ship with `price_cents = NULL`.

The platform console is **read-only**: `/platform/plans` shows the feature
matrix, but there is no HTTP endpoint that edits a plan, re-plans a tenant,
grants a per-tenant override, suspends or purges a tenant. Those are operator
actions performed from the server shell against the tables above (the
`packages/database` helpers are usable there); the running product never
changes a tenant on its own.

## 2. Resolution order

`EntitlementService.resolve(tenantId)`:

1. The tenant's active subscription (`trialing`, `active`, `past_due`) joins
   its plan. `canceled`/`suspended`/expired subscriptions fall back to the
   `free` plan; a suspended tenant is refused earlier by `guard()`.
2. `plan_entitlements` for that plan become the baseline: `enabled` plus an
   optional `limit_value` (`NULL` = unlimited).
3. `tenant_feature_entitlements` overrides them feature by feature — used for
   trials, grandfathered accounts and support exceptions. An override cannot
   grant a feature that does not exist in the `FEATURES` list.
4. `hasFeature(feature)` and `limit(feature)` are the only public reads.
   Routes pass `guard({feature: "tickets.support"})`; limits are checked by the
   service before it creates the resource (Minecraft servers, history days).

`FEATURES` (17 keys) is the closed vocabulary: `moderation.basic`,
`moderation.advanced`, `moderation.automod`, `security.anti_raid`,
`security.anti_raid_advanced`, `security.verification`,
`minecraft.monitoring`, `minecraft.servers`, `minecraft.history_days`,
`notifications.advanced`, `community.basic`, `community.advanced`,
`tickets.support`, `analytics.advanced`, `automation`, `support.priority`,
`branding.custom`. Adding a feature is a data change plus a permission/route
that names it — never a code change to a price.

## 3. What a provider integration has to do

The intended shape, so that a future provider does not need schema changes:

1. Add a `tenant_integrations` row of kind `billing` with the provider's
   customer/subscription identifier. The table already stores `kind`, `name`,
   `config` and a per-tenant unique `(tenant_id, kind, name)`.
2. Store the provider's subscription id in
   `tenant_subscriptions.external_reference` and set `source = 'billing'`.
3. Serve a webhook Route Handler that:
   - verifies the provider signature **before** parsing the body,
   - maps the event to a tenant by `external_reference`, never by a
     client-supplied guild id,
   - writes `status`/`period_start`/`period_end` with an idempotency key
     (the provider's event id) so replays do not double-apply,
   - writes `tenant_audit_logs` with `actor_type = 'billing'`.
4. Keep the `tenant_subscriptions_active_uniq` partial index in mind: exactly
   one `trialing`/`active`/`past_due` subscription per tenant. Changing plan
   means updating that row (or closing it and opening another) inside one
   transaction.

A hosted checkout is then a redirect that carries the tenant id in
provider-side metadata; the webhook remains the only writer.

## 4. Deliberate limitations

- No self-service checkout: `plans.self_service` and `is_public` are stored and
  the subscription page lists what the plan includes, but no button starts a
  purchase.
- No plan creation/archival UI: `createPlan`/`updatePlan` exist in the
  repository, but the console only edits the feature matrix and prices remain
  a SQL operation.
- No invoices, receipts, tax, currency conversion, proration or refunds.
- No trial automation: a `trialing` status can be set by the platform owner,
  but nothing expires it automatically.
- No seat counting: `limit_value` counts resources the services check
  (Minecraft servers, history days), not Discord members.
- Suspension is a tenant status (`tenants.status = 'suspended'`), not a
  provider state; restoring a tenant does not change its plan.
