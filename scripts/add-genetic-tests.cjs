// Adds the tests in data/genetic-tests.json to the catalogue database under "Genetic Tests".
// A test is skipped when the current lab already has its code, or a test already has its name, so it is safe to re-run.
//
//   node scripts/add-genetic-tests.cjs                  dry run: says what would happen, changes nothing
//   node scripts/add-genetic-tests.cjs --apply          add them
//     --recategorise      also move the genetic tests that are already in the catalogue to "Genetic Tests"
//     --hide-prenatal     add prenatal and embryo tests switched off (turn them on in the admin)
//
// Uses DATABASE_URL (set DATABASE_SSL=1 for a hosted database); without it, the local development database.
const path = require("path");
const data = require("../data/genetic-tests.json");
const has = (f) => process.argv.includes(f);

const slugify = (t) => t.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

async function connect() {
  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL ? { rejectUnauthorized: false } : undefined });
    await client.connect();
    return { query: async (t, p) => (await client.query(t, p)).rows, close: () => client.end() };
  }
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite(path.join(__dirname, "..", ".data", "pgdata"));
  return { query: async (t, p) => (await db.query(t, p)).rows, close: () => db.close() };
}

async function main() {
  const db = await connect();
  try {
    const [lab] = await db.query("SELECT id, name FROM labs WHERE is_current");
    const have = await db.query("SELECT t.internal_id, t.slug, t.name, t.lab_name, t.category, m.external_id FROM catalog_tests t LEFT JOIN catalog_lab_ids m ON m.kind = 'test' AND m.internal_id = t.internal_id AND m.lab_id = $1", [lab.id]);
    const codes = new Set(have.map((r) => String(r.external_id || "").toUpperCase()));
    const names = new Set(have.flatMap((r) => [norm(r.name), norm(r.lab_name)]));
    const slugs = new Set(have.map((r) => r.slug));
    const add = data.tests.filter((t) => !codes.has(t.code.toUpperCase()) && !names.has(norm(t.name)) && !names.has(norm(t.labName)));
    const already = new Set(data.alreadyInCatalogue.map((c) => c.toUpperCase()));
    const move = have.filter((r) => already.has(String(r.external_id || "").toUpperCase()) && r.category !== data.category);
    console.log(`Lab: ${lab.name}. Catalogue has ${have.length} tests.`);
    console.log(`To add: ${add.length} (${add.filter((t) => t.prenatal).length} prenatal or embryo). Skipped as already there: ${data.tests.length - add.length}.`);
    console.log(`Genetic tests already in the catalogue under another category: ${move.length}.`);
    if (!has("--apply")) return console.log("Dry run: nothing changed. Add --apply to write.");

    await db.query("BEGIN");
    try {
      let [{ next }] = await db.query("SELECT COALESCE(max(sort_order), 0) + 1 AS next FROM catalog_tests");
      next = Number(next);
      const rows = add.map((t) => {
        let slug = slugify(t.name) || "test";
        for (let n = 2; slugs.has(slug); n++) slug = `${slugify(t.name)}-${n}`;
        slugs.add(slug);
        return { code: t.code, slug, name: t.name, lab_name: t.labName, raw_name: t.labName, price: t.price, sample_type: t.sampleType, description: t.description, eta: t.eta, active: !(has("--hide-prenatal") && t.prenatal), sort_order: next++ };
      });
      // mrp = price, so no invented crossed-out price is shown.
      await db.query(
        `WITH x AS (
           SELECT 'T-' || lpad(nextval('catalog_test_seq')::text, 6, '0') AS internal_id, r.*
           FROM jsonb_to_recordset($1::jsonb) AS r(code text, slug text, name text, lab_name text, raw_name text, price integer, sample_type text, description text, eta text, active boolean, sort_order integer)
         ), ins AS (
           INSERT INTO catalog_tests (internal_id, slug, name, lab_name, raw_name, aliases, price, mrp, type, popular, category, sample_type, description, eta, active, sort_order)
           SELECT internal_id, slug, name, lab_name, raw_name, '[]'::jsonb, price, price, 'Specialised', false, $2, sample_type, description, eta, active, sort_order FROM x
         )
         INSERT INTO catalog_lab_ids (lab_id, kind, internal_id, external_id) SELECT $3, 'test', internal_id, code FROM x`,
        [JSON.stringify(rows), data.category, lab.id]
      );
      if (has("--recategorise") && move.length) {
        await db.query("UPDATE catalog_tests SET category = $1, updated_at = now() WHERE internal_id = ANY($2::text[])", [data.category, move.map((r) => r.internal_id)]);
      }
      await db.query("UPDATE catalog_meta SET version = version + 1 WHERE id = 1");
      await db.query("COMMIT");
      console.log(`Added ${rows.length} tests${has("--recategorise") ? ` and moved ${move.length}` : ""}.`);
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
