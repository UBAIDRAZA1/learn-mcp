import { z } from "zod";
import { sanitizeUntrustedText } from "./security.ts";

export type SqlRow = Record<string, unknown>;

export interface QueryExecutor {
  query<T extends SqlRow = SqlRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
}

export class RecoverableToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverableToolError";
  }
}

export const ORDER_STATUSES = ["completed", "cancelled", "refunded"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const COMPANY_CURRENCIES = ["USD", "PKR", "EUR", "GBP"] as const;
export type CompanyCurrency = (typeof COMPANY_CURRENCIES)[number];

export interface CompanySettings {
  currency: CompanyCurrency;
  fiscalYearStartMonth: number;
  salesAlertThreshold: number;
  updatedAt?: string;
}

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesAlertThreshold: 500,
};

export interface CompanyPlaybook {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
  version: number;
  updatedAt?: string;
}

export interface UpdateCompanyPlaybookInput {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
}

export const DEFAULT_COMPANY_PLAYBOOK: CompanyPlaybook = {
  salesTargets: "Monthly target: $25,000 completed revenue and at least 80% fulfillment rate.",
  productTerms: "Standard Net-15 invoice terms for approved accounts; cold-chain items ship same day.",
  signOffSteps: "Finance manager reviews refunds over $500 before month-end close.",
  version: 1,
};

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "cancelled_or_refunded_orders",
  "price_history_vs_catalog",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_city_conflicts",
  "multi_item_cell_distortion",
  "catalog_price_drift",
  "category_revenue_totals",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

const cursorSchema = z.object({
  orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  orderId: z.string().min(1).max(64),
});

export function encodeOrderCursor(orderDate: string, orderId: string): string {
  const json = JSON.stringify({ orderDate, orderId });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeOrderCursor(
  cursor: string,
): { orderDate: string; orderId: string } {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const json = new TextDecoder().decode(bytes);
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    if (!parsed.success) {
      throw new Error("Invalid cursor shape");
    }
    return parsed.data;
  } catch {
    throw new RecoverableToolError(
      "Invalid pagination cursor. Omit cursor to start from the most recent orders.",
    );
  }
}

interface QuestionDefinition {
  title: string;
  description: string;
  usesLimit: boolean;
  sql: string;
}

const QUESTION_DEFINITIONS: Record<BusinessQuestion, QuestionDefinition> = {
  monthly_revenue: {
    title: "Monthly revenue (completed orders)",
    description: "Total completed revenue, order count, and units sold grouped by month.",
    usesLimit: true,
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id)::int AS order_count,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY date_trunc('month', o.order_date)
      ORDER BY month DESC
      LIMIT $2
    `,
  },
  top_products: {
    title: "Top products by revenue",
    description: "Products ranked by completed revenue and units sold.",
    usesLimit: true,
    sql: `
      SELECT
        p.sku,
        p.name AS product_name,
        c.name AS category_name,
        p.unit_price::float8 AS current_catalog_price,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.order_items oi
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY p.sku, p.name, c.name, p.unit_price
      ORDER BY revenue DESC, units_sold DESC, p.sku ASC
      LIMIT $2
    `,
  },
  best_customers: {
    title: "Best customers by total spend",
    description: "Customers ranked by completed order revenue and order count.",
    usesLimit: true,
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        count(DISTINCT o.order_id)::int AS order_count,
        sum(oi.quantity)::int AS units_bought,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY total_spend DESC, order_count DESC, cu.customer_id ASC
      LIMIT $2
    `,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "Completed sales totals and units grouped by product category.",
    usesLimit: true,
    sql: `
      SELECT
        c.category_id,
        c.name AS category_name,
        count(DISTINCT p.product_id)::int AS product_count,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.categories c
      INNER JOIN public.products p
        ON p.org_id = c.org_id AND p.category_id = c.category_id
      INNER JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE c.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, c.category_id ASC
      LIMIT $2
    `,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Completed order revenue and customer counts using each customer's canonical 3NF city.",
    usesLimit: true,
    sql: `
      SELECT
        cu.city,
        count(DISTINCT cu.customer_id)::int AS customer_count,
        count(DISTINCT o.order_id)::int AS order_count,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY cu.city
      ORDER BY revenue DESC, cu.city ASC
      LIMIT $2
    `,
  },
  average_order_value: {
    title: "Average order value (completed orders)",
    description: "Summary of completed orders, total revenue, and average order value.",
    usesLimit: false,
    sql: `
      WITH order_totals AS (
        SELECT
          o.order_id,
          sum(oi.quantity * oi.unit_price) AS order_total
        FROM public.orders o
        INNER JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
          AND o.order_status = 'completed'
        GROUP BY o.order_id
      )
      SELECT
        count(*)::int AS completed_orders,
        round(coalesce(sum(order_total), 0), 2)::float8 AS total_revenue,
        round(coalesce(avg(order_total), 0), 2)::float8 AS average_order_value,
        round(coalesce(min(order_total), 0), 2)::float8 AS min_order_value,
        round(coalesce(max(order_total), 0), 2)::float8 AS max_order_value
      FROM order_totals
    `,
  },
  repeat_customers: {
    title: "Repeat customers (2+ completed orders)",
    description: "Customers with multiple completed orders and their first/latest order dates.",
    usesLimit: true,
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        count(DISTINCT o.order_id)::int AS completed_orders,
        min(o.order_date)::text AS first_order_date,
        max(o.order_date)::text AS latest_order_date,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
        AND o.order_status = 'completed'
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING count(DISTINCT o.order_id) >= 2
      ORDER BY completed_orders DESC, total_spend DESC, cu.customer_id ASC
      LIMIT $2
    `,
  },
  cancelled_or_refunded_orders: {
    title: "Cancelled and refunded orders",
    description: "Orders excluded from completed revenue along with their line totals.",
    usesLimit: true,
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.order_status,
        cu.name AS customer_name,
        cu.city,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS order_amount
      FROM public.orders o
      INNER JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.order_status IN ('cancelled', 'refunded')
      GROUP BY o.order_id, o.order_date, o.order_status, cu.name, cu.city
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $2
    `,
  },
  price_history_vs_catalog: {
    title: "Historical sale prices vs current catalog prices",
    description: "Shows order lines where order_items.unit_price (copy on purpose) differs from products.unit_price.",
    usesLimit: true,
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        p.sku,
        p.name AS product_name,
        oi.quantity,
        oi.unit_price::float8 AS sold_unit_price,
        p.unit_price::float8 AS current_catalog_price,
        round((p.unit_price - oi.unit_price) * oi.quantity, 2)::float8 AS avoided_retroactive_drift
      FROM public.order_items oi
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
        AND oi.unit_price <> p.unit_price
      ORDER BY o.order_date ASC, o.order_id ASC
      LIMIT $2
    `,
  },
  recent_orders: {
    title: "Recent orders",
    description: "Most recent orders with customer name, city, status, line count, and order total.",
    usesLimit: true,
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.order_status,
        cu.name AS customer_name,
        cu.city,
        count(oi.line_number)::int AS line_count,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS order_total
      FROM public.orders o
      INNER JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, o.order_status, cu.name, cu.city
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $2
    `,
  },
};

const NORMALIZED_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "company_settings",
] as const;

export async function describeSchema(
  db: QueryExecutor,
  orgId: string,
  includeStaging: boolean,
) {
  const columns = await db.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE (table_schema = 'public' AND table_name = ANY($1::text[]))
        OR ($2::boolean AND table_schema = 'staging' AND table_name = 'flat_sales')
     ORDER BY table_schema ASC, table_name ASC, ordinal_position ASC`,
    [[...NORMALIZED_TABLES], includeStaging],
  );

  const constraints = await db.query<{
    table_schema: string;
    table_name: string;
    constraint_name: string;
    constraint_type: string;
    definition: string;
  }>(
    `SELECT
       n.nspname AS table_schema,
       c.relname AS table_name,
       con.conname AS constraint_name,
       CASE con.contype
         WHEN 'p' THEN 'PRIMARY KEY'
         WHEN 'f' THEN 'FOREIGN KEY'
         WHEN 'u' THEN 'UNIQUE'
         WHEN 'c' THEN 'CHECK'
         ELSE con.contype::text
       END AS constraint_type,
       pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     INNER JOIN pg_class c ON c.oid = con.conrelid
     INNER JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE (n.nspname = 'public' AND c.relname = ANY($1::text[]))
        OR ($2::boolean AND n.nspname = 'staging' AND c.relname = 'flat_sales')
     ORDER BY n.nspname ASC, c.relname ASC, con.contype ASC, con.conname ASC`,
    [[...NORMALIZED_TABLES], includeStaging],
  );

  const countRows = await db.query<{ table_name: string; row_count: number }>(
    `SELECT 'public.customers' AS table_name, count(*)::int AS row_count FROM public.customers WHERE org_id = $1
     UNION ALL
     SELECT 'public.categories', count(*)::int FROM public.categories WHERE org_id = $1
     UNION ALL
     SELECT 'public.products', count(*)::int FROM public.products WHERE org_id = $1
     UNION ALL
     SELECT 'public.orders', count(*)::int FROM public.orders WHERE org_id = $1
     UNION ALL
     SELECT 'public.order_items', count(*)::int FROM public.order_items WHERE org_id = $1
     UNION ALL
     SELECT 'public.company_settings', count(*)::int FROM public.company_settings WHERE org_id = $1
     UNION ALL
     SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );

  const rowCounts = Object.fromEntries(
    countRows
      .filter((row) => includeStaging || row.table_name !== "staging.flat_sales")
      .map((row) => [row.table_name, row.row_count]),
  );

  const grouped = new Map<
    string,
    {
      schema: string;
      table: string;
      rowCount: number;
      columns: Array<{ name: string; type: string; nullable: boolean }>;
      constraints: Array<{ name: string; type: string; definition: string }>;
    }
  >();

  for (const col of columns) {
    const fqName = `${col.table_schema}.${col.table_name}`;
    let entry = grouped.get(fqName);
    if (!entry) {
      entry = {
        schema: col.table_schema,
        table: col.table_name,
        rowCount: rowCounts[fqName] ?? 0,
        columns: [],
        constraints: [],
      };
      grouped.set(fqName, entry);
    }
    entry.columns.push({
      name: col.column_name,
      type: col.data_type,
      nullable: col.is_nullable === "YES",
    });
  }

  for (const con of constraints) {
    const entry = grouped.get(`${con.table_schema}.${con.table_name}`);
    if (entry) {
      entry.constraints.push({
        name: con.constraint_name,
        type: con.constraint_type,
        definition: con.definition,
      });
    }
  }

  const tables = Array.from(grouped.values());
  const designNotes = [
    "Every normalized table uses a composite primary key starting with org_id and is protected by forced Postgres row-level security (app.tenant_id set per transaction).",
    "Intentional 3NF exception (copy on purpose): public.order_items.unit_price records the price at the time of sale, separate from public.products.unit_price.",
  ];

  const lines = tables.map((table) => {
    const colList = table.columns
      .map((c) => `${c.name} (${c.type}${c.nullable ? "" : ", NOT NULL"})`)
      .join(", ");
    const keyList = table.constraints
      .filter((c) => c.type === "PRIMARY KEY" || c.type === "FOREIGN KEY" || c.type === "UNIQUE")
      .map((c) => `${c.type}: ${c.definition}`)
      .join("; ");
    return `${table.schema}.${table.table} [${table.rowCount} row(s) for company]\n  Columns: ${colList}\n  Keys: ${keyList || "none"}`;
  });

  return {
    orgId,
    tables,
    designNotes,
    summary: `${lines.join("\n\n")}\n\nDesign notes:\n- ${designNotes.join("\n- ")}`,
  };
}

export async function answerBusinessQuestion(
  db: QueryExecutor,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
) {
  const def = QUESTION_DEFINITIONS[question];
  const params = def.usesLimit ? [orgId, limit] : [orgId];
  const rows = await db.query<SqlRow>(def.sql, params);

  const summary =
    rows.length === 0
      ? `${def.title}: 0 rows found for your company.`
      : `${def.title} (${rows.length} row(s)):\n${rows
          .map((row) =>
            Object.entries(row)
              .map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`)
              .join(", "),
          )
          .join("\n")}`;

  return {
    question,
    title: def.title,
    description: def.description,
    rowCount: rows.length,
    rows,
    summary,
  };
}

export async function compareDesigns(
  db: QueryExecutor,
  orgId: string,
  comparison: DesignComparison,
) {
  if (comparison === "customer_city_conflicts") {
    const flatRows = await db.query<SqlRow>(
      `SELECT
         customer_code,
         customer_name,
         customer_email,
         array_agg(DISTINCT customer_city ORDER BY customer_city) AS conflicting_cities,
         count(*)::int AS spreadsheet_rows
       FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_code, customer_name, customer_email
       HAVING count(DISTINCT customer_city) > 1
       ORDER BY customer_code ASC`,
      [orgId],
    );

    const normalizedRows = await db.query<SqlRow>(
      `SELECT
         cu.customer_id AS customer_code,
         cu.name AS customer_name,
         cu.email AS customer_email,
         cu.city AS canonical_city,
         count(DISTINCT o.order_id)::int AS order_count
       FROM public.customers cu
       LEFT JOIN public.orders o
         ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
       WHERE cu.org_id = $1
         AND cu.customer_id IN (
           SELECT customer_code
           FROM staging.flat_sales
           WHERE org_id = $1
           GROUP BY customer_code
           HAVING count(DISTINCT customer_city) > 1
         )
       GROUP BY cu.customer_id, cu.name, cu.email, cu.city
       ORDER BY cu.customer_id ASC`,
      [orgId],
    );

    const anomalyExplanation =
      "Update anomaly (3NF violation): staging.flat_sales repeats customer_city on every order row. In 3NF, city lives once in public.customers.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat conflicts: ${flatRows.length} customer(s)\nNormalized canonical customers: ${normalizedRows.length}`,
    };
  }

  if (comparison === "multi_item_cell_distortion") {
    const flatRows = await db.query<SqlRow>(
      `SELECT
         row_number,
         order_id,
         product_sku,
         product_name,
         quantity_raw,
         unit_price_raw,
         line_total::float8 AS line_total
       FROM staging.flat_sales
       WHERE org_id = $1
         AND product_sku LIKE '%,%'
       ORDER BY row_number ASC`,
      [orgId],
    );

    const normalizedRows = await db.query<SqlRow>(
      `SELECT
         oi.order_id,
         oi.line_number,
         p.sku AS product_sku,
         p.name AS product_name,
         oi.quantity,
         oi.unit_price::float8 AS unit_price,
         round(oi.quantity * oi.unit_price, 2)::float8 AS line_total
       FROM public.order_items oi
       INNER JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
         AND oi.order_id IN (
           SELECT order_id
           FROM staging.flat_sales
           WHERE org_id = $1 AND product_sku LIKE '%,%'
         )
       ORDER BY oi.order_id ASC, oi.line_number ASC`,
      [orgId],
    );

    const anomalyExplanation =
      "1NF violation (repeating groups in one cell): staging.flat_sales packed multiple SKUs into single cells. In 3NF, each item is an atomic row in public.order_items.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat multi-item rows: ${flatRows.length}\nNormalized atomic rows: ${normalizedRows.length}`,
    };
  }

  if (comparison === "catalog_price_drift") {
    const flatRows = await db.query<SqlRow>(
      `SELECT
         product_sku,
         product_name,
         array_agg(DISTINCT unit_price_raw ORDER BY unit_price_raw) AS unit_prices_in_sheet,
         array_agg(DISTINCT catalog_price_raw ORDER BY catalog_price_raw) AS catalog_prices_in_sheet
       FROM staging.flat_sales
       WHERE org_id = $1
         AND product_sku NOT LIKE '%,%'
       GROUP BY product_sku, product_name
       HAVING count(DISTINCT catalog_price_raw) > 1`,
      [orgId],
    );

    const normalizedRows = await db.query<SqlRow>(
      `SELECT
         p.sku AS product_sku,
         p.name AS product_name,
         p.unit_price::float8 AS current_catalog_price,
         array_agg(DISTINCT oi.unit_price::float8 ORDER BY oi.unit_price::float8) AS historical_sale_prices
       FROM public.products p
       INNER JOIN public.order_items oi
         ON oi.org_id = p.org_id AND oi.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.sku, p.name, p.unit_price
       HAVING count(DISTINCT oi.unit_price) > 1 OR bool_or(oi.unit_price <> p.unit_price)
       ORDER BY p.sku ASC`,
      [orgId],
    );

    const anomalyExplanation =
      "3NF catalog price vs copy on purpose: public.products.unit_price stores one current catalog price while public.order_items.unit_price keeps the historical sale price.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat price conflicts: ${flatRows.length}\nNormalized price histories: ${normalizedRows.length}`,
    };
  }

  const flatRows = await db.query<SqlRow>(
    `SELECT
       category_name,
       count(*)::int AS row_count,
       round(sum(line_total), 2)::float8 AS revenue
     FROM staging.flat_sales
     WHERE org_id = $1
       AND order_status = 'completed'
     GROUP BY category_name
     ORDER BY revenue DESC, category_name ASC`,
    [orgId],
  );

  const normalizedRows = await db.query<SqlRow>(
    `SELECT
       c.name AS category_name,
       sum(oi.quantity)::int AS units_sold,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
     FROM public.categories c
     INNER JOIN public.products p
       ON p.org_id = c.org_id AND p.category_id = c.category_id
     INNER JOIN public.order_items oi
       ON oi.org_id = p.org_id AND oi.product_id = p.product_id
     INNER JOIN public.orders o
       ON o.org_id = oi.org_id AND o.order_id = oi.order_id
     WHERE c.org_id = $1
       AND o.order_status = 'completed'
     GROUP BY c.name
     ORDER BY revenue DESC, c.name ASC`,
    [orgId],
  );

  const anomalyExplanation =
    "Category aggregation distortion (1NF + 3NF violation): staging.flat_sales creates bogus combined categories on multi-item rows; 3NF aggregates cleanly per category.";

  return {
    comparison,
    flatResult: flatRows,
    normalizedResult: normalizedRows,
    anomalyExplanation,
    summary: `${anomalyExplanation}\nFlat categories: ${flatRows.length}\nNormalized categories: ${normalizedRows.length}`,
  };
}

export interface ListOrdersInput {
  dateFrom?: string;
  dateTo?: string;
  customerId?: string;
  productId?: string;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
}

export interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  orderStatus: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  orderTotal: number;
  orderNote?: string;
}

export async function listOrders(
  db: QueryExecutor,
  orgId: string,
  input: ListOrdersInput,
) {
  if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo) {
    throw new RecoverableToolError("dateFrom cannot be later than dateTo.");
  }

  const decodedCursor = input.cursor ? decodeOrderCursor(input.cursor) : null;
  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];

  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (input.dateFrom) {
    conditions.push(`o.order_date >= ${addParam(input.dateFrom)}::date`);
  }
  if (input.dateTo) {
    conditions.push(`o.order_date <= ${addParam(input.dateTo)}::date`);
  }
  if (input.customerId) {
    conditions.push(`o.customer_id = ${addParam(input.customerId)}`);
  }
  if (input.status) {
    conditions.push(`o.order_status = ${addParam(input.status)}`);
  }
  if (input.productId) {
    const pRef = addParam(input.productId);
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items oi_filter WHERE oi_filter.org_id = o.org_id AND oi_filter.order_id = o.order_id AND oi_filter.product_id = ${pRef})`,
    );
  }
  if (decodedCursor) {
    const dateRef = addParam(decodedCursor.orderDate);
    const idRef = addParam(decodedCursor.orderId);
    conditions.push(`(o.order_date, o.order_id) < (${dateRef}::date, ${idRef})`);
  }

  const limitPlusOne = input.limit + 1;
  const limitRef = addParam(limitPlusOne);

  const rows = await db.query<{
    order_id: string;
    order_date: string;
    order_status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    item_count: number;
    order_total: number;
    order_note?: string | null;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.order_status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city AS customer_city,
       count(oi.line_number)::int AS item_count,
       round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total,
       o.order_note
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, o.order_status, cu.customer_id, cu.name, cu.city, o.order_note
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT ${limitRef}`,
    params,
  );

  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;

  const orders: OrderSummaryRow[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    orderStatus: row.order_status,
    customerId: row.customer_id,
    customerName: sanitizeUntrustedText(row.customer_name, 120),
    customerCity: sanitizeUntrustedText(row.customer_city, 120),
    itemCount: row.item_count,
    orderTotal: row.order_total,
    ...(row.order_note ? { orderNote: sanitizeUntrustedText(row.order_note, 300) } : {}),
  }));

  const last = orders[orders.length - 1];
  const nextCursor =
    hasMore && last ? encodeOrderCursor(last.orderDate, last.orderId) : undefined;

  const summary = orders.length
    ? `Found ${orders.length} order(s)${hasMore ? " (more available via nextCursor)" : ""}:\n${orders
        .map(
          (o) =>
            `${o.orderId} (${o.orderDate}, ${o.orderStatus}) — ${o.customerName} [${o.customerCity}], ${o.itemCount} line(s), $${o.orderTotal.toFixed(2)}`,
        )
        .join("\n")}${nextCursor ? `\n\nNext-page cursor (pass as cursor to list_orders): ${nextCursor}` : ""}`
    : "No orders matched the provided filters.";

  return {
    orders,
    hasMore,
    nextCursor,
    summary,
  };
}

export async function getOrderById(
  db: QueryExecutor,
  orgId: string,
  orderId: string,
) {
  const headerRows = await db.query<{
    order_id: string;
    order_date: string;
    order_status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    order_note?: string | null;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.order_status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city AS customer_city,
       o.order_note
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [orgId, orderId],
  );

  const header = headerRows[0];
  if (!header) {
    return null;
  }

  const items = await db.query<{
    line_number: number;
    product_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>(
    `SELECT
       oi.line_number,
       oi.product_id,
       p.sku,
       p.name AS product_name,
       oi.quantity,
       oi.unit_price::float8 AS unit_price,
       round(oi.quantity * oi.unit_price, 2)::float8 AS line_total
     FROM public.order_items oi
     INNER JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_number ASC`,
    [orgId, orderId],
  );

  const orderTotal = items.reduce(
    (sum, item) => Math.round((sum + Number(item.line_total)) * 100) / 100,
    0,
  );

  return {
    orderId: header.order_id,
    orderDate: header.order_date,
    orderStatus: header.order_status,
    customerId: header.customer_id,
    customerName: sanitizeUntrustedText(header.customer_name, 120),
    customerCity: sanitizeUntrustedText(header.customer_city, 120),
    ...(header.order_note ? { orderNote: sanitizeUntrustedText(header.order_note, 300) } : {}),
    orderTotal,
    items: items.map((item) => ({
      lineNumber: item.line_number,
      productId: item.product_id,
      sku: item.sku,
      productName: item.product_name,
      quantity: item.quantity,
      unitPrice: Number(item.unit_price),
      lineTotal: Number(item.line_total),
    })),
  };
}

export interface GetSalesSummaryInput {
  groupBy: SummaryGroup;
  dateFrom?: string;
  dateTo?: string;
  limit: number;
}

export async function getSalesSummary(
  db: QueryExecutor,
  orgId: string,
  input: GetSalesSummaryInput,
) {
  if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo) {
    throw new RecoverableToolError("dateFrom cannot be later than dateTo.");
  }

  const params: unknown[] = [orgId];
  const conditions: string[] = [
    "o.org_id = $1",
    "o.order_status = 'completed'",
  ];

  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (input.dateFrom) {
    conditions.push(`o.order_date >= ${addParam(input.dateFrom)}::date`);
  }
  if (input.dateTo) {
    conditions.push(`o.order_date <= ${addParam(input.dateTo)}::date`);
  }

  const whereClause = conditions.join(" AND ");

  const totalsRows = await db.query<{
    completed_orders: number;
    total_units: number;
    total_revenue: number;
  }>(
    `SELECT
       count(DISTINCT o.order_id)::int AS completed_orders,
       coalesce(sum(oi.quantity), 0)::int AS total_units,
       round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS total_revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClause}`,
    params,
  );

  const totals = totalsRows[0] ?? {
    completed_orders: 0,
    total_units: 0,
    total_revenue: 0,
  };

  const groupParams = [...params, input.limit];
  const limitRef = `$${groupParams.length}`;

  let groupSql = "";
  if (input.groupBy === "month") {
    groupSql = `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS key,
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS label,
        count(DISTINCT o.order_id)::int AS order_count,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY date_trunc('month', o.order_date)
      ORDER BY key DESC
      LIMIT ${limitRef}
    `;
  } else if (input.groupBy === "product") {
    groupSql = `
      SELECT
        p.product_id AS key,
        p.name AS label,
        count(DISTINCT o.order_id)::int AS order_count,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE ${whereClause}
      GROUP BY p.product_id, p.name
      ORDER BY revenue DESC, units_sold DESC, p.product_id ASC
      LIMIT ${limitRef}
    `;
  } else {
    groupSql = `
      SELECT
        cu.customer_id AS key,
        cu.name AS label,
        count(DISTINCT o.order_id)::int AS order_count,
        sum(oi.quantity)::int AS units_sold,
        round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      INNER JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${whereClause}
      GROUP BY cu.customer_id, cu.name
      ORDER BY revenue DESC, order_count DESC, cu.customer_id ASC
      LIMIT ${limitRef}
    `;
  }

  const breakdown = await db.query<{
    key: string;
    label: string;
    order_count: number;
    units_sold: number;
    revenue: number;
  }>(groupSql, groupParams);

  const summary =
    `Completed sales summary (${totals.completed_orders} orders, ${totals.total_units} units, $${totals.total_revenue.toFixed(2)} revenue), grouped by ${input.groupBy}:\n` +
    (breakdown.length
      ? breakdown
          .map(
            (b) =>
              `${b.label} (${b.key}): ${b.order_count} order(s), ${b.units_sold} unit(s), $${b.revenue.toFixed(2)}`,
          )
          .join("\n")
      : "No completed orders in this range.");

  return {
    groupBy: input.groupBy,
    totals: {
      completedOrders: totals.completed_orders,
      totalUnits: totals.total_units,
      totalRevenue: totals.total_revenue,
    },
    breakdown: breakdown.map((b) => ({
      key: b.key,
      label: b.label,
      orderCount: b.order_count,
      unitsSold: b.units_sold,
      revenue: b.revenue,
    })),
    summary,
  };
}

export interface CreateOrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  note?: string;
  items: CreateOrderItemInput[];
}

export async function createOrder(
  db: QueryExecutor,
  orgId: string,
  input: CreateOrderInput,
) {
  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new RecoverableToolError(
        `Duplicate productId '${item.productId}' in items. Combine quantities into one line.`,
      );
    }
    seenProducts.add(item.productId);
  }

  const sanitizedNote = input.note
    ? sanitizeUntrustedText(input.note, 300)
    : undefined;

  const customerRows = await db.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [orgId, input.customerId],
  );
  const customer = customerRows[0];
  if (!customer) {
    throw new RecoverableToolError(
      `Customer '${input.customerId}' was not found.`,
    );
  }

  const requestedProductIds = input.items.map((item) => item.productId);
  const productRows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    unit_price: string | number;
  }>(
    `SELECT product_id, sku, name, unit_price::float8 AS unit_price
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [orgId, requestedProductIds],
  );

  const productsById = new Map(
    productRows.map((row) => [row.product_id, row]),
  );

  for (const productId of requestedProductIds) {
    if (!productsById.has(productId)) {
      throw new RecoverableToolError(
        `Product '${productId}' was not found.`,
      );
    }
  }

  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  await db.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id, order_note)
     VALUES ($1, $2, $3::date, 'completed', $4, $5)`,
    [orgId, orderId, orderDate, customer.customer_id, sanitizedNote ?? null],
  );

  const createdItems: Array<{
    lineNumber: number;
    productId: string;
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }> = [];

  let orderTotal = 0;

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const product = productsById.get(item.productId)!;
    const unitPrice = Number(product.unit_price);
    const lineNumber = index + 1;
    const lineTotal = Math.round(item.quantity * unitPrice * 100) / 100;
    orderTotal = Math.round((orderTotal + lineTotal) * 100) / 100;

    await db.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, orderId, lineNumber, product.product_id, item.quantity, unitPrice],
    );

    createdItems.push({
      lineNumber,
      productId: product.product_id,
      sku: product.sku,
      productName: product.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  return {
    orderId,
    orderDate,
    orderStatus: "completed" as const,
    customerId: customer.customer_id,
    customerName: customer.name,
    customerCity: customer.city,
    ...(sanitizedNote ? { orderNote: sanitizedNote } : {}),
    items: createdItems,
    orderTotal,
    summary: `Created order ${orderId} on ${orderDate} for ${customer.name} (${createdItems.length} line(s), total $${orderTotal.toFixed(2)}).`,
  };
}

export async function cancelOrder(
  db: QueryExecutor,
  orgId: string,
  orderId: string,
) {
  const existing = await db.query<{
    order_id: string;
    order_date: string;
    order_status: OrderStatus;
    customer_name: string;
  }>(
    `SELECT o.order_id, o.order_date::text AS order_date, o.order_status, cu.name AS customer_name
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [orgId, orderId],
  );
  const row = existing[0];
  if (!row) {
    throw new RecoverableToolError(`Order '${orderId}' was not found.`);
  }
  if (row.order_status === "cancelled") {
    throw new RecoverableToolError(`Order '${orderId}' is already cancelled.`);
  }

  await db.query(
    `UPDATE public.orders
     SET order_status = 'cancelled'
     WHERE org_id = $1 AND order_id = $2`,
    [orgId, orderId],
  );

  return {
    orderId: row.order_id,
    orderDate: row.order_date,
    previousStatus: row.order_status,
    orderStatus: "cancelled" as const,
    customerName: row.customer_name,
  };
}

export async function listAuditLogsFromDb(
  db: QueryExecutor,
  orgId: string,
  limit = 20,
) {
  const rows = await db.query<{
    audit_id: string;
    user_id: string;
    role: string;
    tool_name: string;
    action: string;
    outcome: string;
    detail_summary: string;
    request_id: string;
    created_at: string;
  }>(
    `SELECT audit_id, user_id, role, tool_name, action, outcome, detail_summary, request_id, created_at::text AS created_at
     FROM public.audit_logs
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [orgId, Math.max(1, Math.min(50, limit))],
  );

  return rows.map((r) => ({
    auditId: r.audit_id,
    userId: r.user_id,
    role: r.role,
    toolName: r.tool_name,
    action: r.action,
    outcome: r.outcome,
    detailSummary: r.detail_summary,
    requestId: r.request_id,
    createdAt: r.created_at,
  }));
}

export async function readCompanySettingsFromDb(
  db: QueryExecutor,
  orgId: string,
): Promise<CompanySettings> {
  const rows = await db.query<{
    currency: CompanyCurrency;
    fiscal_year_start_month: number;
    sales_alert_threshold: number;
    updated_at: string;
  }>(
    `SELECT
       currency,
       fiscal_year_start_month,
       sales_alert_threshold::float8 AS sales_alert_threshold,
       updated_at::text AS updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = rows[0];
  if (!row) {
    return { ...DEFAULT_COMPANY_SETTINGS };
  }

  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesAlertThreshold: Number(row.sales_alert_threshold),
    updatedAt: row.updated_at,
  };
}

export async function upsertCompanySettingsInDb(
  db: QueryExecutor,
  orgId: string,
  settings: Omit<CompanySettings, "updatedAt">,
): Promise<CompanySettings> {
  const rows = await db.query<{
    currency: CompanyCurrency;
    fiscal_year_start_month: number;
    sales_alert_threshold: number;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (
       org_id, currency, fiscal_year_start_month, sales_alert_threshold, updated_at
     )
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_alert_threshold = EXCLUDED.sales_alert_threshold,
       updated_at = now()
     RETURNING
       currency,
       fiscal_year_start_month,
       sales_alert_threshold::float8 AS sales_alert_threshold,
       updated_at::text AS updated_at`,
    [
      orgId,
      settings.currency,
      settings.fiscalYearStartMonth,
      settings.salesAlertThreshold,
    ],
  );

  const saved = rows[0]!;
  return {
    currency: saved.currency,
    fiscalYearStartMonth: saved.fiscal_year_start_month,
    salesAlertThreshold: Number(saved.sales_alert_threshold),
    updatedAt: saved.updated_at,
  };
}

export async function getOrderFormContext(
  db: QueryExecutor,
  orgId: string,
) {
  const customers = await db.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100`,
    [orgId],
  );

  const products = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    unit_price: number;
  }>(
    `SELECT product_id, sku, name, unit_price::float8 AS unit_price
     FROM public.products
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100`,
    [orgId],
  );

  return {
    customers: customers.map((c) => ({
      customerId: c.customer_id,
      name: c.name,
      city: c.city,
    })),
    products: products.map((p) => ({
      productId: p.product_id,
      sku: p.sku,
      name: p.name,
      unitPrice: Number(p.unit_price),
    })),
    defaultOrderDate: new Date().toISOString().slice(0, 10),
  };
}

export async function resolveCustomerForDraft(
  db: QueryExecutor,
  orgId: string,
  customerId: string,
): Promise<{ customerId: string; name: string; city: string }> {
  const rows = await db.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [orgId, customerId],
  );
  const customer = rows[0];
  if (!customer) {
    throw new RecoverableToolError(
      `Customer '${customerId}' was not found for your company.`,
    );
  }
  return {
    customerId: customer.customer_id,
    name: customer.name,
    city: customer.city,
  };
}

export async function resolveProductForDraft(
  db: QueryExecutor,
  orgId: string,
  productId: string,
): Promise<{ productId: string; sku: string; name: string; unitPrice: number }> {
  const rows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    unit_price: number | string;
  }>(
    `SELECT product_id, sku, name, unit_price::float8 AS unit_price
     FROM public.products
     WHERE org_id = $1 AND product_id = $2
     LIMIT 1`,
    [orgId, productId],
  );
  const product = rows[0];
  if (!product) {
    throw new RecoverableToolError(
      `Product '${productId}' was not found for your company.`,
    );
  }
  return {
    productId: product.product_id,
    sku: product.sku,
    name: product.name,
    unitPrice: Number(product.unit_price),
  };
}

export async function readCompanyPlaybookFromDb(
  db: QueryExecutor,
  orgId: string,
): Promise<CompanyPlaybook> {
  const rows = await db.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    version: number;
    updated_at: string;
  }>(
    `SELECT
       sales_targets,
       product_terms,
       sign_off_steps,
       version,
       updated_at::text AS updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = rows[0];
  if (!row) {
    return { ...DEFAULT_COMPANY_PLAYBOOK };
  }

  return {
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

export async function upsertCompanyPlaybookInDb(
  db: QueryExecutor,
  orgId: string,
  input: UpdateCompanyPlaybookInput,
): Promise<CompanyPlaybook> {
  const rows = await db.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    version: number;
    updated_at: string;
  }>(
    `INSERT INTO public.company_playbooks (
       org_id, sales_targets, product_terms, sign_off_steps, version, updated_at
     )
     VALUES ($1, $2, $3, $4, 1, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       version = public.company_playbooks.version + 1,
       updated_at = now()
     RETURNING
       sales_targets,
       product_terms,
       sign_off_steps,
       version,
       updated_at::text AS updated_at`,
    [orgId, input.salesTargets, input.productTerms, input.signOffSteps],
  );

  const saved = rows[0]!;
  return {
    salesTargets: saved.sales_targets,
    productTerms: saved.product_terms,
    signOffSteps: saved.sign_off_steps,
    version: Number(saved.version),
    updatedAt: saved.updated_at,
  };
}

export const DASHBOARD_INTENTS = [
  "executive_overview",
  "quarterly_forecast",
  "customer_pulse",
  "operations_health",
] as const;

export type DashboardIntent = (typeof DASHBOARD_INTENTS)[number];

export async function getSalesDashboardData(
  db: QueryExecutor,
  orgId: string,
  input: {
    intent: DashboardIntent;
    dateFrom?: string;
    dateTo?: string;
    monthsLimit?: number;
  },
) {
  const limit = input.monthsLimit ?? 6;
  const [byMonth, byCustomer, byProduct, recentPage, pendingRows] =
    await Promise.all([
      getSalesSummary(db, orgId, {
        groupBy: "month",
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        limit,
      }),
      getSalesSummary(db, orgId, {
        groupBy: "customer",
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        limit: 5,
      }),
      getSalesSummary(db, orgId, {
        groupBy: "product",
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        limit: 5,
      }),
      listOrders(db, orgId, {
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        limit: 6,
      }),
      db.query<{ pending_count: number }>(
        `SELECT count(*)::int AS pending_count
         FROM public.orders
         WHERE org_id = $1 AND order_status = 'pending'`,
        [orgId],
      ),
    ]);

  const completedOrders = byMonth.totals.completedOrders;
  const totalRevenue = byMonth.totals.totalRevenue;
  const totalUnits = byMonth.totals.totalUnits;
  const pendingOrders = Number(pendingRows[0]?.pending_count ?? 0);
  const averageOrderValue =
    completedOrders > 0 ? Math.round((totalRevenue / completedOrders) * 100) / 100 : 0;

  const monthlySeries = byMonth.breakdown
    .slice()
    .reverse()
    .map((b) => ({
      month: b.key,
      revenue: b.revenue,
      orders: b.orderCount,
      projected: false,
    }));

  const recentWindow = monthlySeries.slice(-3);
  const projectedNextMonthRevenue =
    recentWindow.length > 0
      ? Math.round(
          (recentWindow.reduce((sum, m) => sum + m.revenue, 0) / recentWindow.length) *
            100,
        ) / 100
      : 0;

  if (projectedNextMonthRevenue > 0) {
    monthlySeries.push({
      month: "Next Mo",
      revenue: projectedNextMonthRevenue,
      orders: Math.max(1, Math.round(completedOrders / Math.max(1, byMonth.breakdown.length))),
      projected: true,
    });
  }

  return {
    intent: input.intent,
    kpis: {
      completedOrders,
      pendingOrders,
      totalUnits,
      totalRevenue,
      averageOrderValue,
      projectedNextMonthRevenue,
    },
    monthlySeries,
    topCustomers: byCustomer.breakdown.map((b) => ({
      key: b.key,
      label: sanitizeUntrustedText(String(b.label ?? b.key ?? ""), 100),
      revenue: b.revenue,
      orders: b.orderCount,
    })),
    topProducts: byProduct.breakdown.map((b) => ({
      key: b.key,
      label: sanitizeUntrustedText(String(b.label ?? b.key ?? ""), 100),
      revenue: b.revenue,
      orders: b.orderCount,
    })),
    recentOrders: recentPage.orders.map((o) => ({
      orderId: o.orderId,
      orderDate: o.orderDate,
      orderStatus: o.orderStatus,
      customerName: o.customerName,
      orderTotal: o.orderTotal,
    })),
  };
}
