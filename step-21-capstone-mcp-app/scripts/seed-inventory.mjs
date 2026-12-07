import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";

const { Pool } = pg;

export const DEMO_COMPANIES = [
  {
    orgId: "684287e4-ccc4-4e78-96b1-fd5fa52d73dd",
    name: "Crescent Retail Supply",
    currency: "USD",
    suppliers: [
      { id: "SUP-APEX", name: "Apex POS Hardware", city: "Shenzhen", lead: 5, terms: "Net 30", note: "Ships via air freight on orders over $1,000." },
      { id: "SUP-ZENITH", name: "Zenith Packaging", city: "Karachi", lead: 3, terms: "Net 15", note: "Palletized thermal rolls and tamper-evident cartons." },
    ],
    products: [
      { id: "SKU-POS-01", sku: "POS-WIFI-01", name: "Wireless POS Terminal", cat: "POS Hardware", sup: "SUP-APEX", cost: 165, onHand: 18, pt: 10, qty: 20, desc: "Dual-band Wi-Fi handheld checkout terminal with receipt printer." },
      { id: "SKU-SCN-02", sku: "SCN-2D-02", name: "Omnidirectional 2D Barcode Scanner", cat: "Scanners", sup: "SUP-APEX", cost: 58, onHand: 6, pt: 12, qty: 30, desc: "Fast USB/Bluetooth 2D barcode scanner for retail counters." },
      { id: "SKU-LBL-03", sku: "LBL-4X6-03", name: "Direct Thermal 4x6 Label Roll (1000pk)", cat: "Consumables", sup: "SUP-ZENITH", cost: 14, onHand: 9, pt: 20, qty: 50, desc: "Weather-resistant adhesive shipping label rolls for desktop printers." },
      { id: "SKU-CLD-04", sku: "CLD-TOTE-04", name: "Insulated Cold-Chain Delivery Tote", cat: "Cold Chain", sup: "SUP-ZENITH", cost: 42, onHand: 15, pt: 8, qty: 15, desc: "Temperature-controlled insulated tote rated under 8 degrees Celsius." },
    ],
  },
  {
    orgId: "ccee3054-93dc-40d8-9a34-0ef5d028189e",
    name: "Bazar Warehouse Co",
    currency: "USD",
    suppliers: [
      { id: "SUP-NOVA", name: "Nova Wholesale Tech", city: "Dubai", lead: 4, terms: "Net 30", note: "Authorized regional hardware distributor." },
    ],
    products: [
      { id: "SKU-BAZ-01", sku: "BAZ-RTR-01", name: "Warehouse Rugged RF Terminal", cat: "RF Handheld", sup: "SUP-NOVA", cost: 210, onHand: 4, pt: 10, qty: 15, desc: "Long-range rugged barcode handheld for cold aisles." },
      { id: "SKU-BAZ-02", sku: "BAZ-TAPE-02", name: "Tamper-Evident Security Tape (24pk)", cat: "Packaging", sup: "SUP-NOVA", cost: 26, onHand: 34, pt: 15, qty: 30, desc: "Void-pattern carton sealing tape for secure dispatch." },
    ],
  },
];

const configuredOrgIds = (await loadEnvVar("INVENTORY_ORG_IDS"))
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
if (configuredOrgIds.length > 0 && configuredOrgIds.length !== DEMO_COMPANIES.length) {
  throw new Error(
    `INVENTORY_ORG_IDS must contain exactly ${DEMO_COMPANIES.length} comma-separated company IDs.`,
  );
}
const companies = DEMO_COMPANIES.map((company, index) => ({
  ...company,
  orgId: configuredOrgIds[index] ?? company.orgId,
}));

const dbUrl = await loadDatabaseUrl(
  process.argv.includes("--enterprise")
    ? "ENTERPRISE_DATABASE_URL"
    : "DATABASE_URL",
);
const pool = new Pool({ connectionString: dbUrl });

try {
  for (const co of companies) {
    await pool.query("BEGIN");
    await pool.query("SELECT set_config('app.tenant_id', $1, true)", [co.orgId]);

    await pool.query(
      `INSERT INTO public.inv_company_settings (org_id, currency, auto_approve_po_under, default_lead_days)
       VALUES ($1, $2, 500, 5)
       ON CONFLICT (org_id) DO NOTHING`,
      [co.orgId, co.currency],
    );

    for (const s of co.suppliers) {
      await pool.query(
        `INSERT INTO public.inv_suppliers (org_id, supplier_id, name, city, lead_time_days, payment_terms, supplier_note)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, supplier_id) DO UPDATE SET name = EXCLUDED.name`,
        [co.orgId, s.id, s.name, s.city, s.lead, s.terms, s.note],
      );
    }

    for (const p of co.products) {
      await pool.query(
        `INSERT INTO public.inv_products (
           org_id, product_id, sku, name, category, supplier_id, unit_cost, on_hand, reorder_point, reorder_qty, description
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [co.orgId, p.id, p.sku, p.name, p.cat, p.sup, p.cost, p.onHand, p.pt, p.qty, p.desc],
      );
    }

    const firstSup = co.suppliers[0];
    const firstProd = co.products[1] ?? co.products[0];
    const poId = `PO-SEED-${co.orgId.slice(0, 6).toUpperCase()}`;
    await pool.query(
      `INSERT INTO public.inv_purchase_orders (
         org_id, po_id, supplier_id, po_date, status, created_by_user_id, po_note, total_cost
       ) VALUES ($1, $2, $3, CURRENT_DATE, 'pending_approval', 'seed-manager', 'Initial seeded restock PO', $4)
       ON CONFLICT (org_id, po_id) DO NOTHING`,
      [co.orgId, poId, firstSup.id, firstProd.cost * 15],
    );
    await pool.query(
      `INSERT INTO public.inv_po_items (org_id, po_id, line_number, product_id, quantity, unit_cost)
       VALUES ($1, $2, 1, $3, 15, $4)
       ON CONFLICT (org_id, po_id, line_number) DO NOTHING`,
      [co.orgId, poId, firstProd.id, firstProd.cost],
    );

    await pool.query("COMMIT");
    console.log(`Seeded Stockroom Inventory for ${co.name} (${co.orgId})`);
  }
} finally {
  await pool.end();
}
