// ── L1 / L2 / L3 society tag ──
// master_societies.category (1/2/3, NULL = uncategorised) was added by hand on 14 Dec 2026
// from the "Shortlisted Society List" sheets — there is no DDL for it here, keep it that way.
// Same rule as Direct Inventory's annotate_society_category: match the society by
// lower(trim(name)); a name filed under two cities resolves by the property's city, with
// Noida / Greater Noida as one bucket (master files Greater Noida societies under Noida).
// One master read per 10 minutes, not a query per row. A lookup failure leaves tags off.

const TTL_MS = 10 * 60 * 1000;
let cache = { until: 0, map: null };

const bucket = c => { const s = String(c || '').trim().toLowerCase(); return s === 'greater noida' ? 'noida' : s; };

// Map<lower name, Map<city bucket, category>>
async function masterCategories(pool) {
  if (cache.map && Date.now() < cache.until) return cache.map;
  const { rows } = await pool.query(
    `SELECT society_name, city, category FROM master_societies WHERE COALESCE(TRIM(society_name),'')<>''`);
  const map = new Map();
  for (const r of rows) {
    const k = r.society_name.trim().toLowerCase();
    if (!map.has(k)) map.set(k, new Map());
    const byCity = map.get(k), b = bucket(r.city);
    if (byCity.get(b) == null) byCity.set(b, r.category ?? null); // duplicate rows: a set category wins
  }
  cache = { until: Date.now() + TTL_MS, map };
  return map;
}

// Stamps society_category (1/2/3 or null) on each row ({society_name, city}). Returns rows.
async function annotateSocietyCategory(pool, rows) {
  let map;
  try { map = await masterCategories(pool); }
  catch (e) { console.error('Society category lookup failed:', e.message); return rows; }
  for (const r of rows) {
    const byCity = map.get(String(r.society_name || '').trim().toLowerCase());
    let cat = null;
    if (byCity) {
      const b = bucket(r.city);
      cat = byCity.has(b) ? byCity.get(b) : byCity.size === 1 ? byCity.values().next().value : null;
    }
    r.society_category = cat ?? null;
  }
  return rows;
}

module.exports = { annotateSocietyCategory };
