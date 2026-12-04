#!/usr/bin/env bash
# Regenerates the initial migration from the Drizzle schema.
#
# Only for use before the first production deployment: it replaces the whole
# `packages/database/drizzle` folder, which would rewrite migration history
# that a deployed database has already applied.
set -euo pipefail
cd "$(dirname "$0")/.."
DB_DIR=packages/database
rm -rf "$DB_DIR/drizzle"
(cd "$DB_DIR" && ../../node_modules/.bin/drizzle-kit generate >/dev/null)
mv "$DB_DIR"/drizzle/0000_*.sql "$DB_DIR/drizzle/0000_initial_schema.sql"
sed -i -E 's/0000_[a-z_]+/0000_initial_schema/' "$DB_DIR/drizzle/meta/_journal.json"
cp "$DB_DIR"/drizzle-custom/*.sql "$DB_DIR/drizzle/"
node -e '
const fs = require("fs");
const p = "packages/database/drizzle/meta/_journal.json";
const j = JSON.parse(fs.readFileSync(p, "utf8"));
j.entries = j.entries.filter((e) => e.idx === 0);
const files = fs.readdirSync("packages/database/drizzle").filter((f) => /^000[1-9].*\.sql$/.test(f)).sort();
for (const f of files) {
  j.entries.push({ idx: j.entries.length, version: "7", when: j.entries[0].when + j.entries.length * 1000, tag: f.replace(/\.sql$/, ""), breakpoints: true });
}
fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
'
echo "Regenerated: $(ls "$DB_DIR/drizzle"/*.sql | wc -l) migration files"
