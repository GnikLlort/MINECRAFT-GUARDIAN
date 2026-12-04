import type { Pool, PoolClient } from "pg";
import { AppError } from "@guardian/shared";
import type { BackupColumn } from "./format.js";

/** A table of the `public` schema with its columns. */
export interface CatalogTable {
  name: string;
  columns: BackupColumn[];
}

export interface Catalog {
  tables: CatalogTable[];
  /** Foreign keys as `child -> parent` table names. */
  foreignKeys: { child: string; parent: string }[];
  /** Columns backed by a sequence: `table.column -> sequence name`. */
  sequences: { table: string; column: string; sequence: string }[];
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function qualifiedName(table: string): string {
  return `public.${quoteIdentifier(table)}`;
}

/** Reads the table catalogue of the `public` schema. */
export async function readCatalog(queryable: Pool | PoolClient): Promise<Catalog> {
  // Run sequentially: the caller may pass a single client, which cannot run
  // several queries at once.
  const tableRows = await queryable.query<{ name: string }>(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname`,
  );
  const columnRows = await queryable.query<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(
    `SELECT table_name, column_name, data_type, udt_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position`,
  );
  const fkRows = await queryable.query<{ child: string; parent: string }>(
    `SELECT child.relname AS child, parent.relname AS parent
       FROM pg_constraint con
       JOIN pg_class child ON child.oid = con.conrelid
       JOIN pg_class parent ON parent.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'`,
  );
  const sequenceRows = await queryable.query<{ table_name: string; column_name: string; sequence: string }>(
    `SELECT c.relname AS table_name,
            a.attname AS column_name,
            pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS sequence
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`,
  );

  const columnsByTable = new Map<string, BackupColumn[]>();
  for (const row of columnRows.rows) {
    const list = columnsByTable.get(row.table_name) ?? [];
    list.push({ name: row.column_name, dataType: row.data_type, udtName: row.udt_name });
    columnsByTable.set(row.table_name, list);
  }

  return {
    tables: tableRows.rows.map((row) => ({ name: row.name, columns: columnsByTable.get(row.name) ?? [] })),
    foreignKeys: fkRows.rows,
    sequences: sequenceRows.rows.map((row) => ({ table: row.table_name, column: row.column_name, sequence: row.sequence })),
  };
}

/**
 * Orders tables so that every table comes after the tables it references.
 * Ties are broken by name, which makes the order deterministic.
 */
export function topologicalOrder(tables: string[], foreignKeys: { child: string; parent: string }[]): string[] {
  const known = new Set(tables);
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const name of tables) {
    parents.set(name, new Set());
    children.set(name, new Set());
  }
  for (const fk of foreignKeys) {
    // Self-references are satisfied within a single INSERT statement.
    if (fk.child === fk.parent || !known.has(fk.child) || !known.has(fk.parent)) continue;
    parents.get(fk.child)?.add(fk.parent);
    children.get(fk.parent)?.add(fk.child);
  }

  const remaining = new Map<string, number>();
  for (const [name, set] of parents) remaining.set(name, set.size);
  const ready = [...tables].filter((name) => (remaining.get(name) ?? 0) === 0).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const name = ready.shift();
    if (name === undefined) break;
    order.push(name);
    const dependents = [...(children.get(name) ?? [])].sort();
    for (const child of dependents) {
      const left = (remaining.get(child) ?? 0) - 1;
      remaining.set(child, left);
      if (left === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (order.length !== tables.length) {
    const cyclic = tables.filter((name) => !order.includes(name)).sort();
    throw new AppError("INTERNAL", `Foreign keys contain a cycle between: ${cyclic.join(", ")}`, { expose: false });
  }
  return order;
}

/** True when every foreign key points from a later table to an earlier one. */
export function isRestoreOrderValid(order: string[], foreignKeys: { child: string; parent: string }[]): boolean {
  const position = new Map(order.map((name, index) => [name, index]));
  return foreignKeys.every((fk) => {
    if (fk.child === fk.parent) return true;
    const child = position.get(fk.child);
    const parent = position.get(fk.parent);
    if (child === undefined || parent === undefined) return false;
    return parent < child;
  });
}

/** Compares the catalogue with a backup manifest. Returns human-readable problems. */
export function compareCatalog(manifestTables: { name: string; columns: BackupColumn[] }[], catalog: Catalog): string[] {
  const problems: string[] = [];
  const live = new Map(catalog.tables.map((table) => [table.name, table]));
  const backed = new Set(manifestTables.map((table) => table.name));

  for (const table of manifestTables) {
    const current = live.get(table.name);
    if (!current) {
      problems.push(`table "${table.name}" no longer exists`);
      continue;
    }
    const currentColumns = new Map(current.columns.map((column) => [column.name, column]));
    for (const column of table.columns) {
      const match = currentColumns.get(column.name);
      if (!match) {
        problems.push(`column "${table.name}.${column.name}" no longer exists`);
      } else if (match.udtName !== column.udtName || match.dataType !== column.dataType) {
        problems.push(`column "${table.name}.${column.name}" changed type (${column.udtName} -> ${match.udtName})`);
      }
    }
    for (const column of current.columns) {
      if (!table.columns.some((backedUp) => backedUp.name === column.name)) {
        problems.push(`column "${table.name}.${column.name}" is missing from the backup`);
      }
    }
  }
  for (const table of catalog.tables) {
    if (!backed.has(table.name)) problems.push(`table "${table.name}" is missing from the backup`);
  }
  return problems;
}
