/* ------------------------------------------------------------------------- */
/* Row level security as a second isolation layer.                            */
/*                                                                            */
/* The application always connects as the database owner, which bypasses RLS, */
/* so the repositories' tenant scoping is the primary control. These policies */
/* protect every *other* connection (reporting users, ad-hoc psql sessions,   */
/* future read replicas): without `app.platform = 'on'` or a matching         */
/* `app.tenant_id`, no tenant row is visible or writable.                     */
/* ------------------------------------------------------------------------- */

DO $rls$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema
     AND tb.table_name = c.table_name
     AND tb.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'
    ORDER BY c.table_name
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I FOR ALL USING (current_setting(''app.platform'', true) = ''on'' OR tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (current_setting(''app.platform'', true) = ''on'' OR tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
        t
      );
    END IF;
  END LOOP;
END
$rls$;
--> statement-breakpoint

ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $tenants$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' AND policyname = 'tenants_isolation'
  ) THEN
    CREATE POLICY tenants_isolation ON "tenants"
      USING (
        current_setting('app.platform', true) = 'on'
        OR id = nullif(current_setting('app.tenant_id', true), '')::uuid
      )
      WITH CHECK (
        current_setting('app.platform', true) = 'on'
        OR id = nullif(current_setting('app.tenant_id', true), '')::uuid
      );
  END IF;
END
$tenants$;
--> statement-breakpoint
