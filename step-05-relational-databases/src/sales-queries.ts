export type SqlRow = Record<string, unknown>;

export interface QueryExecutor {
  query<T extends SqlRow = SqlRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
}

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
    description: "Most recent orders with customer, status, line count, and order total.",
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
    "Every normalized table uses a composite primary key starting with org_id (e.g., (org_id, order_id)), and every foreign key includes org_id so no row can link across companies.",
    "Intentional 3NF exception (copy on purpose): public.order_items.unit_price records the price at the time of sale, separate from public.products.unit_price, so catalog price updates never rewrite past order totals.",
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
      ? `${def.title}: 0 rows found for your company. If this is a newly signed-up company, run the Step 5 company seed script for your orgId to load Stockroom's sample sales.`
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
      "Update anomaly (3NF violation): staging.flat_sales repeats customer_city on every order row. When a customer moved cities, updating only the new row left older rows with the old city, giving one customer two cities. In 3NF, city lives once in public.customers.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat table conflicts: ${JSON.stringify(flatRows)}\nNormalized 3NF customers: ${JSON.stringify(normalizedRows)}`,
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
      "1NF violation (repeating groups in one cell): staging.flat_sales packed multiple SKUs, quantities, and prices as comma-separated strings in single cells, making per-SKU SQL aggregation impossible without splitting strings. In 1NF/3NF, each order item is its own atomic row in public.order_items.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat multi-item cells: ${JSON.stringify(flatRows)}\nNormalized atomic order items: ${JSON.stringify(normalizedRows)}`,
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
      "3NF catalog price vs copy on purpose: staging.flat_sales mixes the current catalog price into historical order rows, creating conflicting catalog prices. In 3NF, public.products.unit_price holds one current catalog price while public.order_items.unit_price intentionally keeps the historical sale price.";

    return {
      comparison,
      flatResult: flatRows,
      normalizedResult: normalizedRows,
      anomalyExplanation,
      summary: `${anomalyExplanation}\nFlat price conflicts: ${JSON.stringify(flatRows)}\nNormalized catalog + historical sale prices: ${JSON.stringify(normalizedRows)}`,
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
    "Category aggregation distortion (1NF + 3NF violation): staging.flat_sales invents bogus combined categories like 'Labeling & Printing, POS Hardware' and 'Packaging Supplies, Packaging Supplies' whenever two products were packed into one row, undercounting real categories. In 3NF, every item joins cleanly to one category.";

  return {
    comparison,
    flatResult: flatRows,
    normalizedResult: normalizedRows,
    anomalyExplanation,
    summary: `${anomalyExplanation}\nFlat category totals: ${JSON.stringify(flatRows)}\nNormalized 3NF category totals: ${JSON.stringify(normalizedRows)}`,
  };
}
