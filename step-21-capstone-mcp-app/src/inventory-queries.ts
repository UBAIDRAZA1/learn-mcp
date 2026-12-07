import { toPgVectorLiteral } from "./embeddings.ts";

export type SqlRow = Record<string, unknown>;

export interface QueryExecutor {
  query<R extends SqlRow = SqlRow>(
    statement: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export class RecoverableToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverableToolError";
  }
}

export const PO_STATUSES = [
  "pending_approval",
  "approved",
  "ordered",
  "received",
  "cancelled",
  "refused",
] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const MOVEMENT_TYPES = ["receipt", "sale_issue", "adjustment"] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const COMPANY_CURRENCIES = ["USD", "PKR", "EUR", "GBP"] as const;
export type CompanyCurrency = (typeof COMPANY_CURRENCIES)[number];

export const RETRIEVAL_MIN_SCORE = 0.46;

export function sanitizeUntrustedText(raw: string, maxLen = 280): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export interface InventoryItemRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  supplierId: string;
  supplierName: string;
  unitCost: number;
  onHand: number;
  reorderPoint: number;
  reorderQty: number;
  lowStock: boolean;
}

interface InventoryDatabaseRow extends SqlRow {
  product_id: string;
  sku: string;
  name: string;
  category: string;
  supplier_id: string;
  supplier_name: string;
  unit_cost: number;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
}

function toInventoryItem(row: InventoryDatabaseRow): InventoryItemRow {
  return {
    productId: row.product_id,
    sku: row.sku,
    name: sanitizeUntrustedText(row.name, 120),
    category: sanitizeUntrustedText(row.category, 60),
    supplierId: row.supplier_id,
    supplierName: sanitizeUntrustedText(row.supplier_name, 120),
    unitCost: Number(row.unit_cost),
    onHand: Number(row.on_hand),
    reorderPoint: Number(row.reorder_point),
    reorderQty: Number(row.reorder_qty),
    lowStock: Number(row.on_hand) <= Number(row.reorder_point),
  };
}

export async function listInventory(
  db: QueryExecutor,
  orgId: string,
  input: {
    lowStockOnly?: boolean;
    category?: string;
    supplierId?: string;
    limit?: number;
  } = {},
) {
  const params: unknown[] = [orgId];
  const conditions: string[] = ["p.org_id = $1", "p.active = true"];

  const addParam = (val: unknown) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (input.lowStockOnly) {
    conditions.push("p.on_hand <= p.reorder_point");
  }
  if (input.category) {
    conditions.push(`lower(p.category) = lower(${addParam(input.category)})`);
  }
  if (input.supplierId) {
    conditions.push(`p.supplier_id = ${addParam(input.supplierId)}`);
  }

  const limitRef = addParam(Math.max(1, Math.min(50, input.limit ?? 25)));
  const rows = await db.query<InventoryDatabaseRow>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       p.category,
       p.supplier_id,
       s.name AS supplier_name,
       p.unit_cost::float8 AS unit_cost,
       p.on_hand::int AS on_hand,
       p.reorder_point::int AS reorder_point,
       p.reorder_qty::int AS reorder_qty
     FROM public.inv_products p
     INNER JOIN public.inv_suppliers s
       ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY (p.on_hand <= p.reorder_point) DESC, p.on_hand ASC, p.sku ASC
     LIMIT ${limitRef}`,
    params,
  );

  const items = rows.map(toInventoryItem);

  const lowStockCount = items.filter((i) => i.lowStock).length;
  return {
    items,
    totalReturned: items.length,
    lowStockCount,
    summary: items.length
      ? `Found ${items.length} active SKU(s) (${lowStockCount} at or below reorder point).`
      : "No inventory items matched the requested filters.",
  };
}

export async function getInventoryItemsByIds(
  db: QueryExecutor,
  orgId: string,
  productIds: readonly string[],
): Promise<InventoryItemRow[]> {
  if (productIds.length === 0) return [];
  const rows = await db.query<InventoryDatabaseRow>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       p.category,
       p.supplier_id,
       s.name AS supplier_name,
       p.unit_cost::float8 AS unit_cost,
       p.on_hand::int AS on_hand,
       p.reorder_point::int AS reorder_point,
       p.reorder_qty::int AS reorder_qty
     FROM public.inv_products p
     INNER JOIN public.inv_suppliers s
       ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
     WHERE p.org_id = $1 AND p.product_id = ANY($2::text[]) AND p.active = true`,
    [orgId, [...new Set(productIds)]],
  );
  return rows.map(toInventoryItem);
}

export async function getInventoryItem(
  db: QueryExecutor,
  orgId: string,
  productId: string,
): Promise<InventoryItemRow | undefined> {
  const rows = await getInventoryItemsByIds(db, orgId, [productId]);
  return rows[0];
}

export async function listSuppliers(db: QueryExecutor, orgId: string) {
  const rows = await db.query<{
    supplier_id: string;
    name: string;
    city: string;
    lead_time_days: number;
    payment_terms: string;
    supplier_note: string | null;
  }>(
    `SELECT supplier_id, name, city, lead_time_days::int AS lead_time_days, payment_terms, supplier_note
     FROM public.inv_suppliers
     WHERE org_id = $1
     ORDER BY name ASC`,
    [orgId],
  );

  return rows.map((r) => ({
    supplierId: r.supplier_id,
    name: sanitizeUntrustedText(r.name, 120),
    city: sanitizeUntrustedText(r.city, 80),
    leadTimeDays: Number(r.lead_time_days),
    paymentTerms: sanitizeUntrustedText(r.payment_terms, 40),
    ...(r.supplier_note
      ? {
          supplierNote: `[UNTRUSTED_DATA] ${sanitizeUntrustedText(r.supplier_note, 200)}`,
        }
      : {}),
  }));
}

export async function recordStockMovement(
  db: QueryExecutor,
  orgId: string,
  input: {
    productId: string;
    movementType: MovementType;
    quantityDelta: number;
    referenceId?: string;
    note?: string;
    recordedBy: string;
  },
) {
  if (input.quantityDelta === 0) {
    throw new RecoverableToolError("quantityDelta must be non-zero.");
  }
  if (input.movementType === "receipt" && input.quantityDelta < 0) {
    throw new RecoverableToolError("Receipt movements require a positive quantityDelta.");
  }
  if (input.movementType === "sale_issue" && input.quantityDelta > 0) {
    throw new RecoverableToolError("Sale issue movements require a negative quantityDelta.");
  }

  const productRows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    on_hand: number;
  }>(
    `SELECT product_id, sku, name, on_hand::int AS on_hand
     FROM public.inv_products
     WHERE org_id = $1 AND product_id = $2 AND active = true
     LIMIT 1
     FOR UPDATE`,
    [orgId, input.productId],
  );
  const prod = productRows[0];
  if (!prod) {
    throw new RecoverableToolError(`Product '${input.productId}' was not found.`);
  }

  const nextOnHand = Number(prod.on_hand) + input.quantityDelta;
  if (nextOnHand < 0) {
    throw new RecoverableToolError(
      `Insufficient stock for ${prod.sku}: on_hand=${prod.on_hand}, requested change=${input.quantityDelta}.`,
    );
  }

  const movementId = `MOV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const cleanNote = input.note ? sanitizeUntrustedText(input.note, 220) : null;

  await db.query(
    `UPDATE public.inv_products
     SET on_hand = $3
     WHERE org_id = $1 AND product_id = $2`,
    [orgId, input.productId, nextOnHand],
  );

  await db.query(
    `INSERT INTO public.inv_stock_movements (
       org_id, movement_id, product_id, movement_type, quantity_delta, reference_id, note, recorded_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      orgId,
      movementId,
      input.productId,
      input.movementType,
      input.quantityDelta,
      input.referenceId ?? null,
      cleanNote,
      input.recordedBy,
    ],
  );

  return {
    movementId,
    productId: prod.product_id,
    sku: prod.sku,
    previousOnHand: Number(prod.on_hand),
    newOnHand: nextOnHand,
    movementType: input.movementType,
    quantityDelta: input.quantityDelta,
  };
}

export async function listPurchaseOrders(
  db: QueryExecutor,
  orgId: string,
  input: { status?: PoStatus; limit?: number } = {},
) {
  const params: unknown[] = [orgId];
  const cond = ["po.org_id = $1"];
  if (input.status) {
    params.push(input.status);
    cond.push(`po.status = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(50, input.limit ?? 20)));
  const limitRef = `$${params.length}`;

  const rows = await db.query<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    po_date: string;
    status: PoStatus;
    total_cost: number;
    workflow_run_id: string | null;
    po_note: string | null;
    line_count: number;
  }>(
    `SELECT
       po.po_id,
       po.supplier_id,
       s.name AS supplier_name,
       po.po_date::text AS po_date,
       po.status,
       po.total_cost::float8 AS total_cost,
       po.workflow_run_id,
       po.po_note,
       count(pi.line_number)::int AS line_count
     FROM public.inv_purchase_orders po
     INNER JOIN public.inv_suppliers s
       ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     LEFT JOIN public.inv_po_items pi
       ON pi.org_id = po.org_id AND pi.po_id = po.po_id
     WHERE ${cond.join(" AND ")}
     GROUP BY po.po_id, po.supplier_id, s.name, po.po_date, po.status, po.total_cost, po.workflow_run_id, po.po_note
     ORDER BY po.po_date DESC, po.po_id DESC
     LIMIT ${limitRef}`,
    params,
  );

  const orders = rows.map((r) => ({
    poId: r.po_id,
    supplierId: r.supplier_id,
    supplierName: sanitizeUntrustedText(r.supplier_name, 120),
    poDate: r.po_date,
    status: r.status,
    totalCost: Number(r.total_cost),
    lineCount: Number(r.line_count),
    ...(r.workflow_run_id ? { workflowRunId: r.workflow_run_id } : {}),
    ...(r.po_note
      ? { poNote: `[UNTRUSTED_DATA] ${sanitizeUntrustedText(r.po_note, 200)}` }
      : {}),
  }));

  return {
    orders,
    totalReturned: orders.length,
    summary: orders.length
      ? `Found ${orders.length} purchase order(s).`
      : "No purchase orders matched the filters.",
  };
}

export async function createPurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  input: {
    supplierId: string;
    createdByUserId: string;
    autoApproveThreshold: number;
    expectedTotal?: number;
    note?: string;
    items: Array<{ productId: string; quantity: number }>;
  },
) {
  if (!input.items.length) {
    throw new RecoverableToolError("Purchase order must contain at least one item.");
  }

  const supRows = await db.query<{ supplier_id: string; name: string }>(
    `SELECT supplier_id, name
     FROM public.inv_suppliers
     WHERE org_id = $1 AND supplier_id = $2
     LIMIT 1
     FOR UPDATE`,
    [orgId, input.supplierId],
  );
  const supplier = supRows[0];
  if (!supplier) {
    throw new RecoverableToolError(`Supplier '${input.supplierId}' was not found.`);
  }

  let totalCost = 0;
  const resolvedItems: Array<{
    productId: string;
    sku: string;
    quantity: number;
    unitCost: number;
  }> = [];

  for (const line of input.items) {
    const prodRows = await db.query<{
      product_id: string;
      sku: string;
      unit_cost: number;
      supplier_id: string;
    }>(
      `SELECT product_id, sku, unit_cost::float8 AS unit_cost, supplier_id
       FROM public.inv_products
       WHERE org_id = $1 AND product_id = $2 AND active = true
       LIMIT 1
       FOR UPDATE`,
      [orgId, line.productId],
    );
    const prod = prodRows[0];
    if (!prod) {
      throw new RecoverableToolError(`Product '${line.productId}' was not found.`);
    }
    if (prod.supplier_id !== input.supplierId) {
      throw new RecoverableToolError(
        `Product '${prod.sku}' does not belong to supplier '${input.supplierId}'.`,
      );
    }
    const unitCost = Number(prod.unit_cost);
    totalCost = Math.round((totalCost + unitCost * line.quantity) * 100) / 100;
    resolvedItems.push({
      productId: prod.product_id,
      sku: prod.sku,
      quantity: line.quantity,
      unitCost,
    });
  }

  if (
    input.expectedTotal !== undefined &&
    Math.abs(totalCost - input.expectedTotal) >= 0.005
  ) {
    throw new RecoverableToolError(
      "Product prices changed after confirmation. Review the updated quote and confirm again.",
    );
  }

  const poId = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
  const poDate = new Date().toISOString().slice(0, 10);
  const requiresApproval = totalCost > input.autoApproveThreshold;
  const status: PoStatus = requiresApproval ? "pending_approval" : "approved";
  const cleanNote = input.note ? sanitizeUntrustedText(input.note, 220) : null;

  await db.query(
    `INSERT INTO public.inv_purchase_orders (
       org_id, po_id, supplier_id, po_date, status, created_by_user_id, po_note, total_cost
     ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)`,
    [orgId, poId, input.supplierId, poDate, status, input.createdByUserId, cleanNote, totalCost],
  );

  for (let idx = 0; idx < resolvedItems.length; idx += 1) {
    const item = resolvedItems[idx]!;
    await db.query(
      `INSERT INTO public.inv_po_items (
         org_id, po_id, line_number, product_id, quantity, unit_cost
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, poId, idx + 1, item.productId, item.quantity, item.unitCost],
    );
  }

  return {
    poId,
    supplierId: supplier.supplier_id,
    supplierName: sanitizeUntrustedText(supplier.name, 120),
    poDate,
    status,
    requiresApproval,
    totalCost,
    lineCount: resolvedItems.length,
  };
}

export async function approvePurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  input: { poId: string; approverUserId: string; approverRole: string },
) {
  if (input.approverRole !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only a company manager/admin can approve purchase orders.",
    );
  }

  const rows = await db.query<{
    po_id: string;
    status: PoStatus;
    total_cost: number;
    workflow_run_id: string | null;
  }>(
    `SELECT po_id, status, total_cost::float8 AS total_cost, workflow_run_id
     FROM public.inv_purchase_orders
     WHERE org_id = $1 AND po_id = $2
     LIMIT 1
     FOR UPDATE`,
    [orgId, input.poId],
  );
  const po = rows[0];
  if (!po) {
    throw new RecoverableToolError(`Purchase order '${input.poId}' was not found.`);
  }
  if (po.status === "cancelled" || po.status === "received" || po.status === "refused") {
    throw new RecoverableToolError(
      `Cannot approve purchase order '${input.poId}' in status '${po.status}'.`,
    );
  }

  await db.query(
    `UPDATE public.inv_purchase_orders
     SET status = 'approved',
         approved_by_user_id = $3,
         updated_at = now()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, input.poId, input.approverUserId],
  );

  return {
    poId: po.po_id,
    status: "approved" as const,
    totalCost: Number(po.total_cost),
    workflowRunId: po.workflow_run_id,
  };
}

export async function receivePurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  input: { poId: string; receivedByUserId: string; note?: string },
) {
  const poRows = await db.query<{
    po_id: string;
    status: PoStatus;
    workflow_run_id: string | null;
  }>(
    `SELECT po_id, status, workflow_run_id
     FROM public.inv_purchase_orders
     WHERE org_id = $1 AND po_id = $2
     LIMIT 1
     FOR UPDATE`,
    [orgId, input.poId],
  );
  const po = poRows[0];
  if (!po) {
    throw new RecoverableToolError(`Purchase order '${input.poId}' was not found.`);
  }
  if (po.status === "received") {
    throw new RecoverableToolError(`Purchase order '${input.poId}' was already received.`);
  }
  if (po.status !== "approved" && po.status !== "ordered") {
    throw new RecoverableToolError(
      `Purchase order '${input.poId}' must be approved before receiving (current status: '${po.status}').`,
    );
  }

  const lines = await db.query<{ product_id: string; quantity: number }>(
    `SELECT product_id, quantity::int AS quantity
     FROM public.inv_po_items
     WHERE org_id = $1 AND po_id = $2
     ORDER BY line_number ASC`,
    [orgId, input.poId],
  );

  for (const line of lines) {
    await recordStockMovement(db, orgId, {
      productId: line.product_id,
      movementType: "receipt",
      quantityDelta: Number(line.quantity),
      referenceId: po.po_id,
      note: input.note ?? `PO receipt for ${po.po_id}`,
      recordedBy: input.receivedByUserId,
    });
  }

  await db.query(
    `UPDATE public.inv_purchase_orders
     SET status = 'received', updated_at = now()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, input.poId],
  );

  return {
    poId: po.po_id,
    status: "received" as const,
    linesReceived: lines.length,
    workflowRunId: po.workflow_run_id,
  };
}

export async function cancelPurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  poId: string,
) {
  const rows = await db.query<{ po_id: string; status: PoStatus }>(
    `SELECT po_id, status
     FROM public.inv_purchase_orders
     WHERE org_id = $1 AND po_id = $2
     LIMIT 1
     FOR UPDATE`,
    [orgId, poId],
  );
  const po = rows[0];
  if (!po) {
    throw new RecoverableToolError(`Purchase order '${poId}' was not found.`);
  }
  if (po.status === "received" || po.status === "cancelled") {
    throw new RecoverableToolError(
      `Cannot cancel purchase order '${poId}' because status is '${po.status}'.`,
    );
  }

  await db.query(
    `UPDATE public.inv_purchase_orders
     SET status = 'cancelled', updated_at = now()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId],
  );

  return { poId: po.po_id, previousStatus: po.status, status: "cancelled" as const };
}

export async function getInventoryDashboard(db: QueryExecutor, orgId: string) {
  const [kpiRows, supplierSpendRows, lowStockRes, recentPosRes] =
    await Promise.all([
      db.query<{
        total_skus: number;
        total_units: number;
        low_stock_skus: number;
        inventory_value: number;
      }>(
        `SELECT
           count(*)::int AS total_skus,
           coalesce(sum(on_hand), 0)::int AS total_units,
           count(*) FILTER (WHERE on_hand <= reorder_point)::int AS low_stock_skus,
           round(coalesce(sum(on_hand * unit_cost), 0), 2)::float8 AS inventory_value
         FROM public.inv_products
         WHERE org_id = $1 AND active = true`,
        [orgId],
      ),
      db.query<{
        supplier_id: string;
        supplier_name: string;
        po_count: number;
        total_spend: number;
      }>(
        `SELECT
           s.supplier_id,
           s.name AS supplier_name,
           count(po.po_id)::int AS po_count,
           round(coalesce(sum(po.total_cost), 0), 2)::float8 AS total_spend
         FROM public.inv_suppliers s
         LEFT JOIN public.inv_purchase_orders po
           ON po.org_id = s.org_id AND po.supplier_id = s.supplier_id AND po.status <> 'cancelled'
         WHERE s.org_id = $1
         GROUP BY s.supplier_id, s.name
         ORDER BY total_spend DESC, s.name ASC`,
        [orgId],
      ),
      listInventory(db, orgId, { lowStockOnly: true, limit: 8 }),
      listPurchaseOrders(db, orgId, { limit: 6 }),
    ]);

  const kpi = kpiRows[0] ?? {
    total_skus: 0,
    total_units: 0,
    low_stock_skus: 0,
    inventory_value: 0,
  };
  const openPos = recentPosRes.orders.filter(
    (o) => o.status === "pending_approval" || o.status === "approved" || o.status === "ordered",
  );
  const openPoValue =
    Math.round(openPos.reduce((sum, p) => sum + p.totalCost, 0) * 100) / 100;

  return {
    kpis: {
      totalSkus: Number(kpi.total_skus),
      totalUnits: Number(kpi.total_units),
      lowStockSkus: Number(kpi.low_stock_skus),
      inventoryValue: Number(kpi.inventory_value),
      openPoCount: openPos.length,
      openPoValue,
    },
    supplierSpend: supplierSpendRows.map((r) => ({
      supplierId: r.supplier_id,
      supplierName: sanitizeUntrustedText(r.supplier_name, 100),
      poCount: Number(r.po_count),
      totalSpend: Number(r.total_spend),
    })),
    lowStockItems: lowStockRes.items,
    recentOrders: recentPosRes.orders,
  };
}

export async function getReorderFormContext(db: QueryExecutor, orgId: string) {
  const [suppliers, items] = await Promise.all([
    listSuppliers(db, orgId),
    listInventory(db, orgId, { limit: 50 }),
  ]);
  return {
    suppliers: suppliers.map((s) => ({
      supplierId: s.supplierId,
      name: s.name,
      leadTimeDays: s.leadTimeDays,
    })),
    products: items.items,
  };
}

export async function searchSupplierPolicy(
  db: QueryExecutor,
  orgId: string,
  queryEmbedding: readonly number[],
  options: { limit?: number; minScore?: number } = {},
) {
  const limit = Math.max(1, Math.min(8, options.limit ?? 4));
  const minScore = options.minScore ?? RETRIEVAL_MIN_SCORE;
  const vec = toPgVectorLiteral(queryEmbedding);

  const rows = await db.query<{
    document_id: string;
    title: string;
    line_number: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       pp.document_id,
       pd.title,
       pp.line_number::int AS line_number,
       pp.content,
       round((1 - (pp.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM public.inv_policy_passages pp
     INNER JOIN public.inv_policy_documents pd
       ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
     WHERE pp.org_id = $1
     ORDER BY pp.embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vec, limit],
  );

  const topScore = rows[0] ? Number(rows[0].similarity) : 0;
  if (rows.length === 0 || topScore < minScore) {
    return {
      abstained: true as const,
      topScore,
      threshold: minScore,
      matches: [],
      summary: `Abstained: top similarity ${topScore.toFixed(3)} is below threshold ${minScore}. Supplier handbook does not contain a confident answer.`,
    };
  }

  const matches = rows
    .filter((r) => Number(r.similarity) >= minScore)
    .map((r) => ({
      citation: `${r.document_id}:${r.line_number}`,
      documentId: r.document_id,
      title: sanitizeUntrustedText(r.title, 120),
      lineNumber: Number(r.line_number),
      content: sanitizeUntrustedText(r.content, 300),
      similarity: Number(r.similarity),
    }));

  return {
    abstained: false as const,
    topScore,
    threshold: minScore,
    matches,
    summary: matches
      .map((m) => `[${m.citation}] (${m.similarity.toFixed(2)}) ${m.content}`)
      .join("\n"),
  };
}

export async function findInventoryItemsByMeaning(
  db: QueryExecutor,
  orgId: string,
  queryEmbedding: readonly number[],
  limit = 6,
) {
  const vec = toPgVectorLiteral(queryEmbedding);
  const rows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    category: string;
    on_hand: number;
    unit_cost: number;
    similarity: number;
  }>(
    `SELECT
       product_id,
       sku,
       name,
       category,
       on_hand::int AS on_hand,
       unit_cost::float8 AS unit_cost,
       round((1 - (embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM public.inv_products
     WHERE org_id = $1 AND active = true AND embedding IS NOT NULL
     ORDER BY embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vec, Math.max(1, Math.min(20, limit))],
  );

  return rows.map((r) => ({
    productId: r.product_id,
    sku: r.sku,
    name: sanitizeUntrustedText(r.name, 120),
    category: sanitizeUntrustedText(r.category, 60),
    onHand: Number(r.on_hand),
    unitCost: Number(r.unit_cost),
    similarity: Number(r.similarity),
  }));
}

export async function describeInventorySchema(db: QueryExecutor, orgId: string) {
  const counts = await db.query<{
    suppliers: number;
    products: number;
    purchase_orders: number;
    movements: number;
    policies: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM public.inv_suppliers WHERE org_id = $1) AS suppliers,
       (SELECT count(*)::int FROM public.inv_products WHERE org_id = $1) AS products,
       (SELECT count(*)::int FROM public.inv_purchase_orders WHERE org_id = $1) AS purchase_orders,
       (SELECT count(*)::int FROM public.inv_stock_movements WHERE org_id = $1) AS movements,
       (SELECT count(*)::int FROM public.inv_policy_documents WHERE org_id = $1) AS policies`,
    [orgId],
  );
  return {
    tables: [
      "inv_suppliers(org_id, supplier_id, name, city, lead_time_days, payment_terms, supplier_note)",
      "inv_products(org_id, product_id, sku, name, category, supplier_id, unit_cost, on_hand, reorder_point, reorder_qty, embedding)",
      "inv_purchase_orders(org_id, po_id, supplier_id, po_date, status, workflow_run_id, total_cost, po_note)",
      "inv_po_items(org_id, po_id, line_number, product_id, quantity, unit_cost)",
      "inv_stock_movements(org_id, movement_id, product_id, movement_type, quantity_delta, reference_id, note)",
      "inv_policy_documents / inv_policy_passages(embedding vector(1024))",
      "inv_audit_logs / inv_company_settings / inv_company_playbooks",
    ],
    companyCounts: counts[0] ?? {
      suppliers: 0,
      products: 0,
      purchase_orders: 0,
      movements: 0,
      policies: 0,
    },
  };
}

export async function readInvCompanySettings(db: QueryExecutor, orgId: string) {
  const rows = await db.query<{
    currency: string;
    auto_approve_po_under: number;
    default_lead_days: number;
    updated_at: string;
  }>(
    `SELECT currency, auto_approve_po_under::int AS auto_approve_po_under, default_lead_days::int AS default_lead_days, updated_at::text AS updated_at
     FROM public.inv_company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );
  const r = rows[0];
  return {
    currency: (r?.currency as CompanyCurrency) ?? "USD",
    autoApprovePoUnder: Number(r?.auto_approve_po_under ?? 500),
    defaultLeadDays: Number(r?.default_lead_days ?? 7),
    updatedAt: r?.updated_at,
  };
}

export async function upsertInvCompanySettings(
  db: QueryExecutor,
  orgId: string,
  input: {
    currency: CompanyCurrency;
    autoApprovePoUnder: number;
    defaultLeadDays: number;
  },
) {
  const rows = await db.query<{
    currency: string;
    auto_approve_po_under: number;
    default_lead_days: number;
    updated_at: string;
  }>(
    `INSERT INTO public.inv_company_settings (
       org_id, currency, auto_approve_po_under, default_lead_days, updated_at
     ) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       auto_approve_po_under = EXCLUDED.auto_approve_po_under,
       default_lead_days = EXCLUDED.default_lead_days,
       updated_at = now()
     RETURNING currency, auto_approve_po_under::int AS auto_approve_po_under, default_lead_days::int AS default_lead_days, updated_at::text AS updated_at`,
    [orgId, input.currency, input.autoApprovePoUnder, input.defaultLeadDays],
  );
  const r = rows[0]!;
  return {
    currency: r.currency as CompanyCurrency,
    autoApprovePoUnder: Number(r.auto_approve_po_under),
    defaultLeadDays: Number(r.default_lead_days),
    updatedAt: r.updated_at,
  };
}

export async function readInvPlaybook(db: QueryExecutor, orgId: string) {
  const rows = await db.query<{
    reorder_rules: string;
    receiving_rules: string;
    approver_notes: string;
    version: number;
    updated_at: string;
  }>(
    `SELECT reorder_rules, receiving_rules, approver_notes, version::int AS version, updated_at::text AS updated_at
     FROM public.inv_company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );
  const r = rows[0];
  return r
    ? {
        reorderRules: sanitizeUntrustedText(r.reorder_rules, 400),
        receivingRules: sanitizeUntrustedText(r.receiving_rules, 400),
        approverNotes: sanitizeUntrustedText(r.approver_notes, 400),
        version: Number(r.version),
        updatedAt: r.updated_at,
      }
    : {
        reorderRules: "Trigger PO draft whenever on_hand <= reorder_point.",
        receivingRules: "Verify lot numbers and temperature seals before calling receive_purchase_order.",
        approverNotes: "Managers approve POs exceeding the autoApprovePoUnder limit.",
        version: 0,
      };
}

export async function upsertInvPlaybook(
  db: QueryExecutor,
  orgId: string,
  input: { reorderRules: string; receivingRules: string; approverNotes: string },
) {
  const rows = await db.query<{
    reorder_rules: string;
    receiving_rules: string;
    approver_notes: string;
    version: number;
    updated_at: string;
  }>(
    `INSERT INTO public.inv_company_playbooks (
       org_id, reorder_rules, receiving_rules, approver_notes, version, updated_at
     ) VALUES ($1, $2, $3, $4, 1, now())
     ON CONFLICT (org_id) DO UPDATE SET
       reorder_rules = EXCLUDED.reorder_rules,
       receiving_rules = EXCLUDED.receiving_rules,
       approver_notes = EXCLUDED.approver_notes,
       version = public.inv_company_playbooks.version + 1,
       updated_at = now()
     RETURNING reorder_rules, receiving_rules, approver_notes, version::int AS version, updated_at::text AS updated_at`,
    [orgId, input.reorderRules, input.receivingRules, input.approverNotes],
  );
  const r = rows[0]!;
  return {
    reorderRules: r.reorder_rules,
    receivingRules: r.receiving_rules,
    approverNotes: r.approver_notes,
    version: Number(r.version),
    updatedAt: r.updated_at,
  };
}

export async function listInvAuditLogs(
  db: QueryExecutor,
  orgId: string,
  limit = 20,
) {
  return db.query<{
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
     FROM public.inv_audit_logs
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [orgId, Math.max(1, Math.min(50, limit))],
  );
}
