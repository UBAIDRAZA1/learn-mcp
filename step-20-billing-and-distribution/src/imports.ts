import { z } from "zod";
import type { TenantRunner } from "./db.ts";
import { RecoverableToolError, type QueryExecutor } from "./sales-queries.ts";
import {
  createTenantEnvelope,
  tenantEnvelopeSchema,
  type D1DatabaseLike,
  type TenantContext,
  type TenantEnvelope,
  type TenantTier,
} from "./tenant.ts";

export const ORDER_IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_ROWS = 500;
export const MAX_CSV_CHARS = 100_000;
export const ALLOWED_IMPORT_ROLES = new Set(["admin", "member"]);

export const importRowSchema = z.object({
  rowNumber: z.number().int().min(1),
  customerId: z.string(),
  orderDate: z.string(),
  productId: z.string(),
  quantityRaw: z.string(),
});

export type ImportCsvRow = z.infer<typeof importRowSchema>;

export const orderImportBatchMessageSchema = z.object({
  envelope: tenantEnvelopeSchema,
  importId: z.string().min(1).max(64),
  batchIndex: z.number().int().min(0),
  totalBatches: z.number().int().min(1),
  rows: z.array(importRowSchema).min(1).max(ORDER_IMPORT_BATCH_SIZE),
});

export type OrderImportBatchMessage = z.infer<typeof orderImportBatchMessageSchema>;

export interface OrderImportsQueueLike {
  sendBatch(
    messages: Iterable<{ body: OrderImportBatchMessage }>,
  ): Promise<unknown>;
}

export interface QueueMessageLike<Body = unknown> {
  readonly id?: string;
  readonly body: Body;
  readonly attempts?: number;
  ack(): void;
  retry(): void;
}

export interface QueueBatchLike<Body = unknown> {
  readonly queue?: string;
  readonly messages: readonly QueueMessageLike<Body>[];
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseOrderCsv(csvText: string): ImportCsvRow[] {
  if (csvText.length > MAX_CSV_CHARS) {
    throw new RecoverableToolError(
      `CSV payload exceeds ${MAX_CSV_CHARS.toLocaleString()} characters. Split the file into smaller uploads.`,
    );
  }

  const lines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new RecoverableToolError(
      "CSV must include header 'customer_id,order_date,product_id,quantity' and at least 1 order row.",
    );
  }

  const headerCols = splitCsvLine(lines[0]!).map((col) => col.toLowerCase());
  const expected = ["customer_id", "order_date", "product_id", "quantity"];
  const headerMatches =
    headerCols.length === expected.length &&
    expected.every((col, idx) => headerCols[idx] === col);

  if (!headerMatches) {
    throw new RecoverableToolError(
      `Invalid CSV header '${lines[0]}'. Expected exact columns: customer_id,order_date,product_id,quantity.`,
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    throw new RecoverableToolError(
      `CSV has ${dataLines.length} rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import call.`,
    );
  }

  return dataLines.map((line, index) => {
    const cols = splitCsvLine(line);
    return {
      rowNumber: index + 1,
      customerId: cols[0] ?? "",
      orderDate: cols[1] ?? "",
      productId: cols[2] ?? "",
      quantityRaw: cols[3] ?? "",
    };
  });
}

export async function startBulkOrderImport(options: {
  forTenant: TenantRunner;
  queue: OrderImportsQueueLike;
  tenant: TenantContext;
  requestId?: string;
  csv: string;
}) {
  const rows = parseOrderCsv(options.csv);
  const importId = `IMPJOB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const envelope = createTenantEnvelope(options.tenant, options.requestId);

  await options.forTenant(async (tx) => {
    await tx.query(
      `INSERT INTO public.imports (org_id, import_id, user_id, status, total_rows)
       VALUES ($1, $2, $3, 'queued', $4)`,
      [options.tenant.orgId, importId, options.tenant.userId, rows.length],
    );
  });

  const batches: ImportCsvRow[][] = [];
  for (let i = 0; i < rows.length; i += ORDER_IMPORT_BATCH_SIZE) {
    batches.push(rows.slice(i, i + ORDER_IMPORT_BATCH_SIZE));
  }

  const messages: Array<{ body: OrderImportBatchMessage }> = batches.map(
    (batchRows, batchIndex) => ({
      body: {
        envelope,
        importId,
        batchIndex,
        totalBatches: batches.length,
        rows: batchRows,
      },
    }),
  );

  // Cloudflare Queues sendBatch accepts at most 100 messages per call.
  for (let i = 0; i < messages.length; i += 100) {
    await options.queue.sendBatch(messages.slice(i, i + 100));
  }

  return {
    importId,
    status: "queued" as const,
    totalRows: rows.length,
    batchCount: batches.length,
  };
}

export async function verifyImportAuthorityInD1(
  d1: D1DatabaseLike,
  envelope: TenantEnvelope,
): Promise<
  | { allowed: true; tenant: TenantContext }
  | { allowed: false; reason: string; tenantForRefusal?: TenantContext }
> {
  const membership = await d1
    .prepare(
      `SELECT
         member.role AS role,
         user.email AS email,
         coalesce(tenants.tier, 'shared') AS tier,
         tenants.database_binding AS databaseBinding
       FROM member
       INNER JOIN user ON user.id = member."userId"
       LEFT JOIN tenants ON tenants.org_id = member."organizationId"
       WHERE member."userId" = ? AND member."organizationId" = ?
       LIMIT 1`,
    )
    .bind(envelope.userId, envelope.orgId)
    .first<{
      role: string;
      email: string;
      tier: string;
      databaseBinding: string | null;
    }>();

  if (!membership) {
    // Still look up tenant isolation tier so we can mark public.imports refused in Neon.
    const tenantRow = await d1
      .prepare(
        `SELECT tier, database_binding AS databaseBinding
         FROM tenants
         WHERE org_id = ?
         LIMIT 1`,
      )
      .bind(envelope.orgId)
      .first<{ tier: string; databaseBinding: string }>();

    const tier: TenantTier =
      tenantRow?.tier === "enterprise" ? "enterprise" : "shared";
    return {
      allowed: false,
      reason:
        "User is no longer a member of this company; remaining import batches were refused.",
      tenantForRefusal: {
        orgId: envelope.orgId,
        userId: envelope.userId,
        role: "member",
        tier,
        databaseBinding:
          tenantRow?.databaseBinding ||
          (tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE"),
      },
    };
  }

  const tier: TenantTier =
    membership.tier === "enterprise" ? "enterprise" : "shared";
  const databaseBinding =
    membership.databaseBinding ||
    (tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE");
  const normalizedRole = membership.role === "admin" ? "admin" : "member";
  const tenantContext: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: normalizedRole,
    tier,
    databaseBinding,
    email: membership.email,
  };

  if (!ALLOWED_IMPORT_ROLES.has(membership.role)) {
    return {
      allowed: false,
      reason: `User role '${membership.role}' is not authorized to import orders; remaining import batches were refused.`,
      tenantForRefusal: tenantContext,
    };
  }

  return {
    allowed: true,
    tenant: tenantContext,
  };
}

function deterministicImportOrderId(importId: string, rowNumber: number): string {
  const shortId = importId.replace(/^IMPJOB-/, "").slice(0, 8).toUpperCase();
  return `IMP-${shortId}-R${String(rowNumber).padStart(4, "0")}`;
}

function validateImportCsvRowFields(row: ImportCsvRow):
  | {
      valid: true;
      customerId: string;
      orderDate: string;
      productId: string;
      quantity: number;
    }
  | { valid: false; reason: string } {
  const customerId = row.customerId.trim();
  const orderDate = row.orderDate.trim();
  const productId = row.productId.trim();
  const qtyRaw = row.quantityRaw.trim();

  if (!customerId || customerId.length > 64) {
    return { valid: false, reason: "Missing or invalid customer_id." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
    return {
      valid: false,
      reason: `Invalid order_date '${orderDate}' (expected YYYY-MM-DD).`,
    };
  }
  const parsedDate = new Date(`${orderDate}T00:00:00Z`);
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== orderDate
  ) {
    return {
      valid: false,
      reason: `Invalid calendar date '${orderDate}'.`,
    };
  }
  if (!productId || productId.length > 64) {
    return { valid: false, reason: "Missing or invalid product_id." };
  }
  if (!/^\d+$/.test(qtyRaw)) {
    return {
      valid: false,
      reason: `Invalid quantity '${qtyRaw}' (must be an integer 1..1000).`,
    };
  }
  const quantity = Number.parseInt(qtyRaw, 10);
  if (quantity < 1 || quantity > 1000) {
    return {
      valid: false,
      reason: `Quantity ${quantity} out of range (must be 1..1000).`,
    };
  }

  return { valid: true, customerId, orderDate, productId, quantity };
}

async function processSingleImportRow(
  tx: QueryExecutor,
  orgId: string,
  importId: string,
  row: ImportCsvRow,
): Promise<void> {
  const existing = await tx.query<{ status: string }>(
    `SELECT status
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2 AND row_number = $3
     LIMIT 1`,
    [orgId, importId, row.rowNumber],
  );
  if (existing.length > 0) {
    // At-least-once delivery guard: already committed in an earlier attempt.
    return;
  }

  const parsed = validateImportCsvRowFields(row);
  if (!parsed.valid) {
    await tx.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
       VALUES ($1, $2, $3, 'failed', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [orgId, importId, row.rowNumber, parsed.reason],
    );
    return;
  }

  const customerRows = await tx.query<{ customer_id: string }>(
    `SELECT customer_id
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [orgId, parsed.customerId],
  );
  if (customerRows.length === 0) {
    await tx.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
       VALUES ($1, $2, $3, 'failed', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [
        orgId,
        importId,
        row.rowNumber,
        `Customer '${parsed.customerId}' was not found for this company.`,
      ],
    );
    return;
  }

  const productRows = await tx.query<{
    product_id: string;
    unit_price: number | string;
  }>(
    `SELECT product_id, unit_price::float8 AS unit_price
     FROM public.products
     WHERE org_id = $1 AND product_id = $2
     LIMIT 1`,
    [orgId, parsed.productId],
  );
  const product = productRows[0];
  if (!product) {
    await tx.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
       VALUES ($1, $2, $3, 'failed', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [
        orgId,
        importId,
        row.rowNumber,
        `Product '${parsed.productId}' was not found for this company.`,
      ],
    );
    return;
  }

  const orderId = deterministicImportOrderId(importId, row.rowNumber);
  await tx.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id)
     VALUES ($1, $2, $3::date, 'completed', $4)
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [orgId, orderId, parsed.orderDate, parsed.customerId],
  );
  await tx.query(
    `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
     VALUES ($1, $2, 1, $3, $4, $5)
     ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
    [orgId, orderId, product.product_id, parsed.quantity, Number(product.unit_price)],
  );
  await tx.query(
    `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, order_id)
     VALUES ($1, $2, $3, 'done', $4)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, row.rowNumber, orderId],
  );
}

export async function processOrderImportBatch(options: {
  batch: QueueBatchLike<unknown>;
  d1: D1DatabaseLike;
  tenantRouter: (tenant: TenantContext) => TenantRunner;
}): Promise<Array<{ importId?: string; action: "acked" | "retried" | "refused" }>> {
  const outcomes: Array<{ importId?: string; action: "acked" | "retried" | "refused" }> = [];

  for (const message of options.batch.messages) {
    const parsed = orderImportBatchMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      // Permanent malformed payload: ack so it does not consume retries forever.
      console.error("Dropped malformed queue message", {
        issues: parsed.error.issues.length,
      });
      message.ack();
      outcomes.push({ action: "acked" });
      continue;
    }

    const payload = parsed.data;
    const { envelope, importId, rows } = payload;

    try {
      const authority = await verifyImportAuthorityInD1(options.d1, envelope);

      if (!authority.allowed) {
        if (authority.tenantForRefusal) {
          const forTenant = options.tenantRouter(authority.tenantForRefusal);
          await forTenant(async (tx) => {
            await tx.query(
              `UPDATE public.imports
               SET status = 'refused',
                   refused_reason = $3,
                   updated_at = now(),
                   completed_at = now()
               WHERE org_id = $1 AND import_id = $2 AND user_id = $4`,
              [envelope.orgId, importId, authority.reason, envelope.userId],
            );
          });
        }
        message.ack();
        outcomes.push({ importId, action: "refused" });
        continue;
      }

      const forTenant = options.tenantRouter(authority.tenant);
      let refusedMidBatch = false;

      await forTenant(async (tx) => {
        const importRows = await tx.query<{
          import_id: string;
          user_id: string;
          status: string;
          total_rows: number;
        }>(
          `SELECT import_id, user_id, status, total_rows
           FROM public.imports
           WHERE org_id = $1 AND import_id = $2
           LIMIT 1`,
          [envelope.orgId, importId],
        );

        const job = importRows[0];
        if (!job || job.user_id !== envelope.userId) {
          return;
        }
        if (job.status === "refused") {
          refusedMidBatch = true;
          return;
        }

        const billingRows = await tx.query<{
          billing_status: string;
          allow_bulk_import: boolean;
        }>(
          `SELECT cb.billing_status, bp.allow_bulk_import
           FROM public.company_billing cb
           INNER JOIN public.billing_plans bp ON bp.plan_id = cb.plan_id
           WHERE cb.org_id = $1
           LIMIT 1`,
          [envelope.orgId],
        );
        const billingRow = billingRows[0];
        if (
          billingRow &&
          (!billingRow.allow_bulk_import ||
            billingRow.billing_status === "canceled")
        ) {
          const canceledReason =
            "Company billing subscription was canceled or downgraded before import batch ran.";
          await tx.query(
            `UPDATE public.imports
             SET status = 'refused',
                 refused_reason = $3,
                 updated_at = now(),
                 completed_at = now()
             WHERE org_id = $1 AND import_id = $2`,
            [envelope.orgId, importId, canceledReason],
          );
          refusedMidBatch = true;
          return;
        }

        for (const row of rows) {
          await processSingleImportRow(tx, envelope.orgId, importId, row);
        }

        const countRows = await tx.query<{
          done_count: number;
          failed_count: number;
        }>(
          `SELECT
             count(*) FILTER (WHERE status = 'done')::int AS done_count,
             count(*) FILTER (WHERE status = 'failed')::int AS failed_count
           FROM public.import_row_results
           WHERE org_id = $1 AND import_id = $2`,
          [envelope.orgId, importId],
        );

        const doneCount = countRows[0]?.done_count ?? 0;
        const failedCount = countRows[0]?.failed_count ?? 0;
        const processed = doneCount + failedCount;
        const nextStatus =
          processed >= job.total_rows
            ? failedCount > 0
              ? "completed_with_errors"
              : "completed"
            : "processing";

        await tx.query(
          `UPDATE public.imports
           SET rows_done = $3,
               rows_failed = $4,
               status = $5,
               updated_at = now(),
               completed_at = CASE
                 WHEN $5 IN ('completed', 'completed_with_errors') THEN now()
                 ELSE completed_at
               END
           WHERE org_id = $1 AND import_id = $2`,
          [envelope.orgId, importId, doneCount, failedCount, nextStatus],
        );
      });

      message.ack();
      outcomes.push({
        importId,
        action: refusedMidBatch ? "refused" : "acked",
      });
    } catch (error) {
      // Transient DB or network failure: retry batch until max_retries / DLQ.
      console.error("Transient failure in order-imports consumer", {
        importId,
        orgId: envelope.orgId,
        requestId: envelope.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      message.retry();
      outcomes.push({ importId, action: "retried" });
    }
  }

  return outcomes;
}

export async function getImportStatus(
  forTenant: TenantRunner,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
) {
  return forTenant(async (tx) => {
    const jobRows = await tx.query<{
      import_id: string;
      status: string;
      total_rows: number;
      rows_done: number;
      rows_failed: number;
      refused_reason: string | null;
      created_at: string;
      updated_at: string;
      completed_at: string | null;
    }>(
      `SELECT
         import_id,
         status,
         total_rows,
         rows_done,
         rows_failed,
         refused_reason,
         created_at::text AS created_at,
         updated_at::text AS updated_at,
         completed_at::text AS completed_at
       FROM public.imports
       WHERE org_id = $1 AND user_id = $2 AND import_id = $3
       LIMIT 1`,
      [ctx.orgId, ctx.userId, importId],
    );

    const job = jobRows[0];
    if (!job) {
      throw new RecoverableToolError(
        `Import '${importId}' was not found for your user in the active company.`,
      );
    }

    const failures = await tx.query<{
      row_number: number;
      error_reason: string;
    }>(
      `SELECT row_number, coalesce(error_reason, 'Unknown error') AS error_reason
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
       ORDER BY row_number ASC
       LIMIT 11`,
      [ctx.orgId, importId],
    );

    const hasMoreFailures = failures.length > 10;
    const failedRows = (hasMoreFailures ? failures.slice(0, 10) : failures).map(
      (f) => ({
        rowNumber: f.row_number,
        reason: f.error_reason,
      }),
    );

    const finished =
      job.status === "completed" ||
      job.status === "completed_with_errors" ||
      job.status === "refused";

    return {
      importId: job.import_id,
      status: job.status,
      totalRows: job.total_rows,
      rowsDone: job.rows_done,
      rowsFailed: job.rows_failed,
      finished,
      ...(job.refused_reason ? { refusedReason: job.refused_reason } : {}),
      failedRows,
      hasMoreFailures,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      ...(job.completed_at ? { completedAt: job.completed_at } : {}),
    };
  });
}
