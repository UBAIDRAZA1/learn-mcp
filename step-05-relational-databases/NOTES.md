https://learn-mcp-step-05.ubaid-raza.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## Architecture summary

- **Auth database (Cloudflare D1):** Keeps Better Auth users, sessions, OAuth clients, and company memberships in `learn-mcp-auth` (`e4ec3c44-046c-476f-83ec-b832fd5df8ad`).
- **Business database (Neon Postgres):** Stores Stockroom's sales schema using `@neondatabase/serverless` (`neon()` HTTP query function inside the Worker, and `Pool` in local migration/seed scripts).
- **Removed from Step 4:** The `NOTES` Workers KV binding and KV notes tools/resources/prompts are replaced by Neon sales tables and three read-only sales tools (`describe_schema`, `answer_business_question`, `compare_designs`), alongside `list_company_members`.
- **Company-scoped keys:** Every business table uses a composite primary key starting with `org_id` (for example `(org_id, order_id)`), and every foreign key includes `org_id` so no row can reference another company's record.

## Anomalies in the flat spreadsheet (`staging.flat_sales`)

Migration [`0001_staging_flat_sales.sql`](./db/migrations/0001_staging_flat_sales.sql) loads a year of Stockroom B2B sales (2025-12 through 2026-11) into `staging.flat_sales` with intentional anomalies:

1. **Update anomaly:** Customer `CUST-02` (**Amina Tariq**, `amina@crescentmart.example`) is stored with `customer_city = 'Lahore'` on orders `ORD-1002`, `ORD-1006`, and `ORD-1011`, and `customer_city = 'Karachi'` on `ORD-1019`. Updating her city in one row leaves older rows contradicting it.
2. **Insert anomaly:** `order_id`, `customer_email`, and `product_sku` are all `NOT NULL` on the same row, so a new product or customer cannot be recorded before an order exists.
3. **Delete anomaly:** Category `CAT-CLD` (**Cold Chain**), product `SKU-CLD-01` (**Insulated Thermal Tote**), and customer `CUST-08` (**Sana Mir**) appear only on order `ORD-1009`. Deleting that order wipes out the product, category, and customer definitions completely.

## Normalization walkthrough (1NF → 2NF → 3NF)

### 1. First Normal Form (1NF) — `0002_1nf_atomic_sales.sql`

- **Rule:** Every cell holds a single atomic value, there are no repeating groups, and every row has a primary key.
- **Columns that broke 1NF:** `product_sku`, `product_name`, `category_code`, `category_name`, `category_description`, `quantity_raw`, `unit_price_raw`, and `catalog_price_raw` packed comma-separated items into single rows (`ORD-1004` and `ORD-1015`), and `staging.flat_sales` had no primary key.
- **Fix:** `staging.sales_1nf` splits multi-product cells into atomic rows using `unnest(string_to_array(...)) WITH ORDINALITY`, casts `quantity` and prices to `INTEGER`/`NUMERIC(10,2)`, and sets `PRIMARY KEY (org_id, order_id, line_number)`.

### 2. Second Normal Form (2NF) — `0003_2nf_orders_and_items.sql`

- **Rule:** In a table with a composite primary key `(org_id, order_id, line_number)`, every non-key column must depend on the *entire* primary key, not part of it.
- **Columns that broke 2NF:** `order_date`, `order_status`, `customer_code`, `customer_name`, `customer_email`, and `customer_city` depended only on `(org_id, order_id)`, repeating on every line item of multi-line orders (`ORD-1001`, `ORD-1019`, `ORD-1022`).
- **Fix:** Split order headers into `public.orders` (`PRIMARY KEY (org_id, order_id)`) and line details into `staging.order_items_2nf` (`PRIMARY KEY (org_id, order_id, line_number)` with `FOREIGN KEY (org_id, order_id)`).

### 3. Third Normal Form (3NF) — `0004_3nf_customers_categories_products.sql`

- **Rule:** No non-key column may depend transitively on another non-key column. Each fact lives once, in the table whose key identifies it.
- **Columns that broke 3NF:**
  - On `public.orders`: `customer_name`, `customer_email`, and `customer_city` depended on `customer_id`, not `order_id`.
  - On `staging.order_items_2nf`: `product_name`, `catalog_price`, and `category_code` depended on `product_sku`, and `category_name` and `category_description` depended on `category_code`.
- **Fix:** Created `public.customers`, `public.categories`, `public.products`, and `public.order_items`, linked `public.orders` to `public.customers` via `FOREIGN KEY (org_id, customer_id)`, and dropped the transitive customer columns from `public.orders`. Deduplicating `public.customers` by most recent order resolves Amina Tariq cleanly to one canonical city (`Karachi`).

### Deliberate copy on purpose: `order_items.unit_price`

- `public.order_items` keeps `unit_price` alongside `public.products.unit_price`.
- Storing `unit_price` on each order line intentionally breaks strict 3NF so that when `Wireless POS Terminal` (`SKU-POS-01`) increased from `220.00` to `249.00` mid-year, historical orders (`ORD-1001`, `ORD-1005`) retain the exact price charged at the time of sale.

## Entity-Relationship (ER) diagram

```mermaid
erDiagram
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_ITEMS : contains
  CATEGORIES ||--o{ PRODUCTS : classifies
  PRODUCTS ||--o{ ORDER_ITEMS : included_in

  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email UK
    text city
    timestamptz created_at
  }

  CATEGORIES {
    text org_id PK
    text category_id PK
    text name UK
    text description
  }

  PRODUCTS {
    text org_id PK
    text product_id PK
    text category_id FK
    text sku UK
    text name
    numeric unit_price
  }

  ORDERS {
    text org_id PK
    text order_id PK
    date order_date
    text order_status
    text customer_id FK
  }

  ORDER_ITEMS {
    text org_id PK
    text order_id PK,FK
    integer line_number PK
    text product_id FK
    integer quantity
    numeric unit_price
  }
```

## Read-only MCP tools

1. `describe_schema`: Inspects `public` 3NF tables (and optionally `staging.flat_sales`), columns, keys, constraints, and company row counts.
2. `answer_business_question`: Runs one of 10 fixed, parameterized SQL queries (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `cancelled_or_refunded_orders`, `price_history_vs_catalog`, `recent_orders`) scoped to `identity.orgId`.
3. `compare_designs`: Runs side-by-side comparisons (`customer_city_conflicts`, `multi_item_cell_distortion`, `catalog_price_drift`, `category_revenue_totals`) between `staging.flat_sales` and the 3NF tables.

## Prompts to test in Claude and ChatGPT

1. **Explain the schema:** "Describe Stockroom's sales database schema, explain how the keys keep companies isolated, and tell me why `unit_price` appears on both `products` and `order_items`."
2. **Business question 1:** "What was our monthly revenue and order count over the past year?"
3. **Business question 2:** "Which are our top products and best customers by revenue?"
4. **Business question 3:** "Show me any orders where the price charged differed from the current catalog price."
5. **Anomaly comparison:** "Why did the old sales spreadsheet give Amina Tariq two different cities, and how does the normalized schema fix that?"

## Verification results (2026-12-03)

- Claude and ChatGPT both connected to the Step 05 MCP server and answered the schema question. Both explained the five normalized tables, the company-scoped composite keys, and why `order_items.unit_price` preserves the sale-time price.
- Both clients answered the monthly revenue question for completed orders from December 2025 through November 2026: 20 orders, 132 units, and 10,263 total revenue.
- ChatGPT also reported two Wireless POS Terminal order lines at 220 against the current catalog price of 249, and explained Amina Tariq's conflicting spreadsheet cities and the normalized customer record.
- `npm.cmd test`: passed, 9 tests. `npx.cmd tsc --noEmit`: passed. `npm.cmd run deploy -- --dry-run`: passed.
- `npm.cmd run typecheck` could not complete because Wrangler runtime type generation returned `write EOF`; the direct TypeScript check passed.
- Live OAuth discovery returned 200 for protected-resource and authorization-server metadata. An unauthenticated `/mcp` request returned the expected 401 challenge.
