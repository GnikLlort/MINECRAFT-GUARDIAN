-- Composite ownership constraints for Minecraft history and maintenance rows.
-- Preflight first: never reassign an existing row to make this migration pass.
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM server_checks child
    JOIN minecraft_servers parent ON parent.id = child.server_id
    WHERE child.tenant_id <> parent.tenant_id
  ) THEN
    RAISE EXCEPTION '0007 blocked: server_checks contains cross-tenant server references';
  END IF;
  IF EXISTS (
    SELECT 1 FROM server_incidents child
    JOIN minecraft_servers parent ON parent.id = child.server_id
    WHERE child.tenant_id <> parent.tenant_id
  ) THEN
    RAISE EXCEPTION '0007 blocked: server_incidents contains cross-tenant server references';
  END IF;
  IF EXISTS (
    SELECT 1 FROM maintenance_windows child
    JOIN minecraft_servers parent ON parent.id = child.server_id
    WHERE child.tenant_id <> parent.tenant_id
  ) THEN
    RAISE EXCEPTION '0007 blocked: maintenance_windows contains cross-tenant server references';
  END IF;
  IF EXISTS (
    SELECT 1 FROM uptime_aggregates child
    JOIN minecraft_servers parent ON parent.id = child.server_id
    WHERE child.tenant_id <> parent.tenant_id
  ) THEN
    RAISE EXCEPTION '0007 blocked: uptime_aggregates contains cross-tenant server references';
  END IF;
END
$migration$;
--> statement-breakpoint

-- The unique pair is the referenced key required by PostgreSQL for each
-- composite FK. `id` is already globally unique; this additional index makes
-- tenant ownership part of referential integrity.
ALTER TABLE minecraft_servers
  ADD CONSTRAINT minecraft_servers_tenant_id_id_uniq UNIQUE (tenant_id, id);
--> statement-breakpoint

ALTER TABLE server_checks
  ADD CONSTRAINT server_checks_server_tenant_fk
  FOREIGN KEY (tenant_id, server_id)
  REFERENCES minecraft_servers (tenant_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE server_incidents
  ADD CONSTRAINT server_incidents_server_tenant_fk
  FOREIGN KEY (tenant_id, server_id)
  REFERENCES minecraft_servers (tenant_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE maintenance_windows
  ADD CONSTRAINT maintenance_windows_server_tenant_fk
  FOREIGN KEY (tenant_id, server_id)
  REFERENCES minecraft_servers (tenant_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE uptime_aggregates
  ADD CONSTRAINT uptime_aggregates_server_tenant_fk
  FOREIGN KEY (tenant_id, server_id)
  REFERENCES minecraft_servers (tenant_id, id) ON DELETE CASCADE NOT VALID;
--> statement-breakpoint

ALTER TABLE server_checks VALIDATE CONSTRAINT server_checks_server_tenant_fk;
ALTER TABLE server_incidents VALIDATE CONSTRAINT server_incidents_server_tenant_fk;
ALTER TABLE maintenance_windows VALIDATE CONSTRAINT maintenance_windows_server_tenant_fk;
ALTER TABLE uptime_aggregates VALIDATE CONSTRAINT uptime_aggregates_server_tenant_fk;
--> statement-breakpoint

-- Retain exactly one ownership-enforcing FK per relationship. The validated
-- composite constraints replace, rather than weaken, the prior id-only FKs.
ALTER TABLE server_checks DROP CONSTRAINT server_checks_server_id_minecraft_servers_id_fk;
ALTER TABLE server_incidents DROP CONSTRAINT server_incidents_server_id_minecraft_servers_id_fk;
ALTER TABLE maintenance_windows DROP CONSTRAINT maintenance_windows_server_id_minecraft_servers_id_fk;
ALTER TABLE uptime_aggregates DROP CONSTRAINT uptime_aggregates_server_id_minecraft_servers_id_fk;
