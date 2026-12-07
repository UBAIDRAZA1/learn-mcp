import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
} from "../src/sales-queries.ts";

function createRecordingExecutor(rowsByMatch = []) {
  const calls = [];
  const executor = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      for (const entry of rowsByMatch) {
        if (entry.match.test(sql)) {
          return typeof entry.rows === "function"
            ? entry.rows(sql, params)
            : entry.rows;
        }
      }
      return [];
    },
  };
  return { executor, calls };
}

test("all 10 named business questions execute fixed SQL scoped to the caller orgId", async () => {
  assert.equal(BUSINESS_QUESTIONS.length, 10);

  for (const question of BUSINESS_QUESTIONS) {
    const { executor, calls } = createRecordingExecutor([
      {
        match: /SELECT/i,
        rows: [{ metric: 42 }],
      },
    ]);

    const result = await answerBusinessQuestion(
      executor,
      "org-tenant-1",
      question,
      7,
    );

    assert.equal(result.question, question);
    assert.equal(result.rowCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params[0], "org-tenant-1");
    assert.match(calls[0].sql, /org_id\s*=\s*\$1/i);
  }
});

test("describeSchema inspects public 3NF tables and scopes row counts to orgId", async () => {
  const { executor, calls } = createRecordingExecutor([
    {
      match: /information_schema\.columns/i,
      rows: [
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "org_id",
          data_type: "text",
          is_nullable: "NO",
        },
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "order_id",
          data_type: "text",
          is_nullable: "NO",
        },
      ],
    },
    {
      match: /pg_constraint/i,
      rows: [
        {
          table_schema: "public",
          table_name: "orders",
          constraint_name: "orders_pkey",
          constraint_type: "PRIMARY KEY",
          definition: "PRIMARY KEY (org_id, order_id)",
        },
      ],
    },
    {
      match: /'public\.customers'/i,
      rows: [
        { table_name: "public.customers", row_count: 8 },
        { table_name: "public.categories", row_count: 4 },
        { table_name: "public.products", row_count: 6 },
        { table_name: "public.orders", row_count: 22 },
        { table_name: "public.order_items", row_count: 27 },
        { table_name: "staging.flat_sales", row_count: 25 },
      ],
    },
  ]);

  const withoutStaging = await describeSchema(executor, "org-tenant-1", false);
  assert.equal(withoutStaging.orgId, "org-tenant-1");
  assert.equal(withoutStaging.tables.length, 1);
  assert.equal(withoutStaging.tables[0].rowCount, 22);
  assert.equal(calls[0].params[1], false);
  assert.equal(calls[2].params[0], "org-tenant-1");
  assert.match(withoutStaging.summary, /copy on purpose/i);

  const withStaging = await describeSchema(executor, "org-tenant-1", true);
  assert.equal(withStaging.tables.length, 1);
});

test("all 4 design comparisons query both staging.flat_sales and normalized tables for orgId", async () => {
  assert.equal(DESIGN_COMPARISONS.length, 4);

  for (const comparison of DESIGN_COMPARISONS) {
    const { executor, calls } = createRecordingExecutor([
      { match: /FROM staging\.flat_sales/i, rows: [{ sample: "flat" }] },
      { match: /FROM public\./i, rows: [{ sample: "normalized" }] },
    ]);

    const result = await compareDesigns(executor, "org-tenant-2", comparison);
    assert.equal(result.comparison, comparison);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].params[0], "org-tenant-2");
    assert.equal(calls[1].params[0], "org-tenant-2");
    assert.ok(result.anomalyExplanation.length > 20);
  }
});

test("numbered migrations enforce 1NF, 2NF, 3NF, org_id composite keys, and unit_price copy", async () => {
  const m1 = await readFile(new URL("../db/migrations/0001_staging_flat_sales.sql", import.meta.url), "utf8");
  const m2 = await readFile(new URL("../db/migrations/0002_1nf_atomic_sales.sql", import.meta.url), "utf8");
  const m3 = await readFile(new URL("../db/migrations/0003_2nf_orders_and_items.sql", import.meta.url), "utf8");
  const m4 = await readFile(new URL("../db/migrations/0004_3nf_customers_categories_products.sql", import.meta.url), "utf8");

  assert.match(m1, /CREATE TABLE IF NOT EXISTS staging\.flat_sales/i);
  assert.match(m1, /Amina Tariq.*Lahore/i);
  assert.match(m1, /Amina Tariq.*Karachi/i);
  assert.match(m1, /SKU-PRN-01, SKU-SCN-02/i);

  assert.match(m2, /PRIMARY KEY \(org_id, order_id, line_number\)/i);
  assert.match(m2, /unnest\(/i);

  assert.match(m3, /CREATE TABLE IF NOT EXISTS public\.orders/i);
  assert.match(m3, /PRIMARY KEY \(org_id, order_id\)/i);

  for (const tablePk of [
    /PRIMARY KEY \(org_id, customer_id\)/i,
    /PRIMARY KEY \(org_id, category_id\)/i,
    /PRIMARY KEY \(org_id, product_id\)/i,
    /PRIMARY KEY \(org_id, order_id, line_number\)/i,
    /FOREIGN KEY \(org_id, category_id\)/i,
    /FOREIGN KEY \(org_id, order_id\)/i,
    /FOREIGN KEY \(org_id, product_id\)/i,
    /FOREIGN KEY \(org_id, customer_id\)/i,
    /DROP COLUMN IF EXISTS customer_city/i,
  ]) {
    assert.match(m4, tablePk);
  }
});
