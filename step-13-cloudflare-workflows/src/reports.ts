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

export const REPORT_ORDER_PAGE_SIZE = 100;
export const MAX_REPORT_PAGES = 50;
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const DEFAULT_REPORT_PAUSE = "1 second";
export const DEFAULT_APPROVAL_TIMEOUT = "7 days";

export const generateSalesReportParamsSchema = z.object({
  envelope: tenantEnvelopeSchema,
  reportId: z.string().min(1).max(100),
  reportYear: z.number().int().min(2000).max(2100),
  pauseDuration: z.string().min(1).max(32).optional(),
  approvalTimeout: z.string().min(1).max(32).optional(),
});

export type GenerateSalesReportParams = z.infer<
  typeof generateSalesReportParamsSchema
>;

export interface ReportApprovalEventPayload {
  approverUserId: string;
  approverEmail?: string;
  approvedAt: string;
  note?: string;
}

export interface WorkflowInstanceLike {
  readonly id: string;
  status(): Promise<{
    status: string;
    error?: { name: string; message: string };
    output?: unknown;
  }>;
  sendEvent(options: { type: string; payload: unknown }): Promise<void>;
}

export interface SalesReportWorkflowBindingLike {
  create(options: {
    id: string;
    params: GenerateSalesReportParams;
  }): Promise<WorkflowInstanceLike>;
  get(id: string): Promise<WorkflowInstanceLike>;
}

export interface WorkflowStepRunnerLike {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: unknown, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout?: string | number },
  ): Promise<{ payload: Readonly<T>; timestamp?: Date; type: string }>;
}

export interface ReportOrderPageRow {
  orderId: string;
  orderDate: string;
  orderStatus: string;
  customerId: string;
  customerName: string;
  units: number;
  revenue: number;
}

export interface ReportProductLineRow {
  productId: string;
  sku: string;
  productName: string;
  units: number;
  revenue: number;
}

export interface SalesReportSummary {
  year: number;
  totals: {
    totalOrders: number;
    completedOrders: number;
    totalUnits: number;
    totalRevenue: number;
  };
  byMonth: Array<{
    key: string;
    label: string;
    orderCount: number;
    unitsSold: number;
    revenue: number;
  }>;
  byProduct: Array<{
    productId: string;
    sku: string;
    productName: string;
    unitsSold: number;
    revenue: number;
  }>;
  byCustomer: Array<{
    customerId: string;
    customerName: string;
    orderCount: number;
    revenue: number;
  }>;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

async function resolveEnvelopeTenant(
  d1: D1DatabaseLike,
  envelope: TenantEnvelope,
): Promise<{
  starterExists: boolean;
  starterRole?: string;
  tenantContext: TenantContext;
}> {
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

  if (membership) {
    const tier: TenantTier =
      membership.tier === "enterprise" ? "enterprise" : "shared";
    return {
      starterExists: true,
      starterRole: membership.role,
      tenantContext: {
        orgId: envelope.orgId,
        userId: envelope.userId,
        role: membership.role === "admin" ? "admin" : "member",
        tier,
        databaseBinding:
          membership.databaseBinding ||
          (tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE"),
        email: membership.email,
      },
    };
  }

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
    starterExists: false,
    tenantContext: {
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

export async function verifyPublishAuthorityInD1(
  d1: D1DatabaseLike,
  envelope: TenantEnvelope,
  approverUserId: string,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const approver = await d1
    .prepare(
      `SELECT role
       FROM member
       WHERE "userId" = ? AND "organizationId" = ?
       LIMIT 1`,
    )
    .bind(approverUserId, envelope.orgId)
    .first<{ role: string }>();

  if (!approver) {
    return {
      allowed: false,
      reason: `Approver '${approverUserId}' is no longer a member of this company; report publish was refused.`,
    };
  }
  if (approver.role !== "admin") {
    return {
      allowed: false,
      reason: `Approver role is now '${approver.role}' (admin required at publish time); report publish was refused.`,
    };
  }

  const starter = await d1
    .prepare(
      `SELECT role
       FROM member
       WHERE "userId" = ? AND "organizationId" = ?
       LIMIT 1`,
    )
    .bind(envelope.userId, envelope.orgId)
    .first<{ role: string }>();

  if (!starter) {
    return {
      allowed: false,
      reason: `Report starter '${envelope.userId}' is no longer a member of this company; report publish was refused.`,
    };
  }

  return { allowed: true };
}

export function computeSalesReportSummary(
  year: number,
  orders: readonly ReportOrderPageRow[],
  productLines: readonly ReportProductLineRow[],
): SalesReportSummary {
  const byMonthMap = new Map<
    string,
    { key: string; label: string; orderCount: number; unitsSold: number; revenue: number }
  >();
  const byCustomerMap = new Map<
    string,
    { customerId: string; customerName: string; orderCount: number; revenue: number }
  >();
  const byProductMap = new Map<
    string,
    { productId: string; sku: string; productName: string; unitsSold: number; revenue: number }
  >();

  let completedOrders = 0;
  let totalUnits = 0;
  let totalRevenue = 0;

  for (const order of orders) {
    if (order.orderStatus !== "completed") {
      continue;
    }
    completedOrders += 1;
    totalUnits += order.units;
    totalRevenue += order.revenue;

    const monthKey = order.orderDate.slice(0, 7);
    const monthEntry = byMonthMap.get(monthKey) ?? {
      key: monthKey,
      label: monthKey,
      orderCount: 0,
      unitsSold: 0,
      revenue: 0,
    };
    monthEntry.orderCount += 1;
    monthEntry.unitsSold += order.units;
    monthEntry.revenue = roundMoney(monthEntry.revenue + order.revenue);
    byMonthMap.set(monthKey, monthEntry);

    const custEntry = byCustomerMap.get(order.customerId) ?? {
      customerId: order.customerId,
      customerName: order.customerName,
      orderCount: 0,
      revenue: 0,
    };
    custEntry.orderCount += 1;
    custEntry.revenue = roundMoney(custEntry.revenue + order.revenue);
    byCustomerMap.set(order.customerId, custEntry);
  }

  for (const line of productLines) {
    const prodEntry = byProductMap.get(line.productId) ?? {
      productId: line.productId,
      sku: line.sku,
      productName: line.productName,
      unitsSold: 0,
      revenue: 0,
    };
    prodEntry.unitsSold += line.units;
    prodEntry.revenue = roundMoney(prodEntry.revenue + line.revenue);
    byProductMap.set(line.productId, prodEntry);
  }

  return {
    year,
    totals: {
      totalOrders: orders.length,
      completedOrders,
      totalUnits,
      totalRevenue: roundMoney(totalRevenue),
    },
    byMonth: Array.from(byMonthMap.values()).sort((a, b) =>
      a.key.localeCompare(b.key),
    ),
    byProduct: Array.from(byProductMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10),
    byCustomer: Array.from(byCustomerMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10),
  };
}

async function fetchOrdersPageFromTx(
  tx: QueryExecutor,
  orgId: string,
  year: number,
  cursor: { orderDate: string; orderId: string } | null,
): Promise<{
  orders: ReportOrderPageRow[];
  productLines: ReportProductLineRow[];
  nextCursor: { orderDate: string; orderId: string } | null;
}> {
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;

  const rawOrders = await tx.query<{
    order_id: string;
    order_date: string;
    order_status: string;
    customer_id: string;
    customer_name: string;
    order_units: number;
    order_revenue: number;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.order_status,
       o.customer_id,
       c.name AS customer_name,
       coalesce(sum(oi.quantity), 0)::int AS order_units,
       coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS order_revenue
     FROM public.orders o
     INNER JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.order_date >= $2::date
       AND o.order_date <= $3::date
       AND ($4::text IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::text))
     GROUP BY o.order_id, o.order_date, o.order_status, o.customer_id, c.name
     ORDER BY o.order_date ASC, o.order_id ASC
     LIMIT $6`,
    [
      orgId,
      startDate,
      endDate,
      cursor?.orderDate ?? null,
      cursor?.orderId ?? null,
      REPORT_ORDER_PAGE_SIZE + 1,
    ],
  );

  const hasMore = rawOrders.length > REPORT_ORDER_PAGE_SIZE;
  const pageSlice = hasMore ? rawOrders.slice(0, REPORT_ORDER_PAGE_SIZE) : rawOrders;
  const orders: ReportOrderPageRow[] = pageSlice.map((r) => ({
    orderId: r.order_id,
    orderDate: r.order_date,
    orderStatus: r.order_status,
    customerId: r.customer_id,
    customerName: r.customer_name,
    units: Number(r.order_units),
    revenue: roundMoney(Number(r.order_revenue)),
  }));

  const completedOrderIds = orders
    .filter((o) => o.orderStatus === "completed")
    .map((o) => o.orderId);

  let productLines: ReportProductLineRow[] = [];
  if (completedOrderIds.length > 0) {
    const rawLines = await tx.query<{
      product_id: string;
      sku: string;
      product_name: string;
      units: number;
      revenue: number;
    }>(
      `SELECT
         p.product_id,
         p.sku,
         p.name AS product_name,
         coalesce(sum(oi.quantity), 0)::int AS units,
         coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS revenue
       FROM public.order_items oi
       INNER JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
         AND oi.order_id = ANY($2::text[])
       GROUP BY p.product_id, p.sku, p.name`,
      [orgId, completedOrderIds],
    );
    productLines = rawLines.map((line) => ({
      productId: line.product_id,
      sku: line.sku,
      productName: line.product_name,
      units: Number(line.units),
      revenue: roundMoney(Number(line.revenue)),
    }));
  }

  const last = orders[orders.length - 1];
  return {
    orders,
    productLines,
    nextCursor:
      hasMore && last
        ? { orderDate: last.orderDate, orderId: last.orderId }
        : null,
  };
}

export async function runSalesReportWorkflow(options: {
  params: GenerateSalesReportParams;
  step: WorkflowStepRunnerLike;
  d1: D1DatabaseLike;
  tenantRouter: (tenant: TenantContext) => TenantRunner;
}) {
  const params = generateSalesReportParamsSchema.parse(options.params);
  const { envelope, reportId, reportYear } = params;
  const retryConfig = {
    retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
    timeout: "2 minutes",
  };

  // Step 1: Verify starter still belongs to the company and initialize durable state idempotently.
  const initResult = await options.step.do(
    "init-report",
    retryConfig,
    async () => {
      const resolved = await resolveEnvelopeTenant(options.d1, envelope);
      const forTenant = options.tenantRouter(resolved.tenantContext);

      if (!resolved.starterExists) {
        const refusedReason = `User '${envelope.userId}' is no longer a member of this company; sales report run was refused.`;
        await forTenant(async (tx) => {
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id, report_id, user_id, report_year, status, current_step, refused_reason
             ) VALUES ($1, $2, $3, $4, 'refused', 'refused', $5)
             ON CONFLICT (org_id, report_id) DO UPDATE SET
               status = 'refused',
               current_step = 'refused',
               refused_reason = EXCLUDED.refused_reason,
               updated_at = now()`,
            [envelope.orgId, reportId, envelope.userId, reportYear, refusedReason],
          );
        });
        return { allowed: false as const, refusedReason };
      }

      await forTenant(async (tx) => {
        await tx.query(
          `INSERT INTO public.sales_reports (
             org_id, report_id, user_id, report_year, status, current_step
           ) VALUES ($1, $2, $3, $4, 'reading_orders', 'reading_orders')
           ON CONFLICT (org_id, report_id) DO UPDATE SET
             status = CASE
               WHEN public.sales_reports.status IN ('published', 'refused') THEN public.sales_reports.status
               ELSE 'reading_orders'
             END,
             current_step = CASE
               WHEN public.sales_reports.status IN ('published', 'refused') THEN public.sales_reports.current_step
               ELSE 'reading_orders'
             END,
             updated_at = now()`,
          [envelope.orgId, reportId, envelope.userId, reportYear],
        );
      });

      return { allowed: true as const };
    },
  );

  if (!initResult.allowed) {
    return {
      status: "refused" as const,
      reportId,
      refusedReason: initResult.refusedReason,
    };
  }

  // Step 2: Page through the year's orders deterministically so each finished page step is cached.
  const allOrders: ReportOrderPageRow[] = [];
  const allProductLines: ReportProductLineRow[] = [];
  let cursor: { orderDate: string; orderId: string } | null = null;

  for (let pageIndex = 0; pageIndex < MAX_REPORT_PAGES; pageIndex += 1) {
    const page = await options.step.do(
      `read-orders-page-${pageIndex}`,
      retryConfig,
      async () => {
        const resolved = await resolveEnvelopeTenant(options.d1, envelope);
        const forTenant = options.tenantRouter(resolved.tenantContext);
        return forTenant((tx) =>
          fetchOrdersPageFromTx(tx, envelope.orgId, reportYear, cursor),
        );
      },
    );

    allOrders.push(...page.orders);
    allProductLines.push(...page.productLines);
    if (!page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }

  // Step 3: Aggregate totals & breakdowns and persist draft summary idempotently.
  const summary = await options.step.do(
    "compute-and-save-draft",
    retryConfig,
    async () => {
      const computed = computeSalesReportSummary(
        reportYear,
        allOrders,
        allProductLines,
      );
      const resolved = await resolveEnvelopeTenant(options.d1, envelope);
      const forTenant = options.tenantRouter(resolved.tenantContext);

      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = CASE
                 WHEN status IN ('published', 'refused') THEN status
                 ELSE 'waiting_approval'
               END,
               current_step = CASE
                 WHEN status IN ('published', 'refused') THEN current_step
                 ELSE 'wait-for-manager-approval'
               END,
               orders_scanned = $3,
               total_revenue = $4,
               total_units = $5,
               summary_json = $6::jsonb,
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2`,
          [
            envelope.orgId,
            reportId,
            computed.totals.totalOrders,
            computed.totals.totalRevenue,
            computed.totals.totalUnits,
            JSON.stringify(computed),
          ],
        );
      });

      return computed;
    },
  );

  // Brief durable sleep before entering human approval wait (zero CPU used while sleeping).
  await options.step.sleep(
    "pause-before-approval",
    params.pauseDuration ?? DEFAULT_REPORT_PAUSE,
  );

  // Step 4: Hibernate at zero CPU until a company admin invokes approve_report.
  let approvalPayload: ReportApprovalEventPayload;
  try {
    const event = await options.step.waitForEvent<ReportApprovalEventPayload>(
      "wait-for-manager-approval",
      {
        type: REPORT_APPROVAL_EVENT_TYPE,
        timeout: params.approvalTimeout ?? DEFAULT_APPROVAL_TIMEOUT,
      },
    );
    approvalPayload = {
      approverUserId: String(event.payload.approverUserId ?? ""),
      approverEmail: event.payload.approverEmail,
      approvedAt: event.payload.approvedAt || new Date().toISOString(),
      note: event.payload.note,
    };
  } catch {
    const timeoutReason =
      "Approval window expired before a company admin approved this sales report.";
    await options.step.do("mark-approval-timed-out", retryConfig, async () => {
      const resolved = await resolveEnvelopeTenant(options.d1, envelope);
      const forTenant = options.tenantRouter(resolved.tenantContext);
      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = CASE WHEN status = 'published' THEN status ELSE 'refused' END,
               current_step = CASE WHEN status = 'published' THEN current_step ELSE 'approval_timed_out' END,
               refused_reason = CASE WHEN status = 'published' THEN refused_reason ELSE $3 END,
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2`,
          [envelope.orgId, reportId, timeoutReason],
        );
      });
    });

    return {
      status: "refused" as const,
      reportId,
      refusedReason: timeoutReason,
    };
  }

  // Step 5: Authority at run time — re-check both approver admin role AND starter membership right before publishing.
  return options.step.do("publish-report", retryConfig, async () => {
    const resolved = await resolveEnvelopeTenant(options.d1, envelope);
    const forTenant = options.tenantRouter(resolved.tenantContext);
    const authority = await verifyPublishAuthorityInD1(
      options.d1,
      envelope,
      approvalPayload.approverUserId,
    );

    if (!authority.allowed) {
      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'refused',
               current_step = 'refused',
               refused_reason = $3,
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status <> 'published'`,
          [envelope.orgId, reportId, authority.reason],
        );
      });
      return {
        status: "refused" as const,
        reportId,
        refusedReason: authority.reason,
      };
    }

    await forTenant(async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = 'published',
             current_step = 'published',
             approved_by = $3,
             approved_at = $4::timestamptz,
             published_at = coalesce(published_at, now()),
             updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND status <> 'refused'`,
        [
          envelope.orgId,
          reportId,
          approvalPayload.approverUserId,
          approvalPayload.approvedAt,
        ],
      );
    });

    return {
      status: "published" as const,
      reportId,
      reportYear,
      ordersScanned: summary.totals.totalOrders,
      totalRevenue: summary.totals.totalRevenue,
      totalUnits: summary.totals.totalUnits,
    };
  });
}

export async function startSalesReport(options: {
  forTenant: TenantRunner;
  workflow: SalesReportWorkflowBindingLike;
  tenant: TenantContext;
  requestId?: string;
  year: number;
}) {
  const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const envelope = createTenantEnvelope(options.tenant, options.requestId);

  await options.forTenant(async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_reports (
         org_id, report_id, user_id, report_year, status, current_step
       ) VALUES ($1, $2, $3, $4, 'queued', 'queued')`,
      [options.tenant.orgId, reportId, options.tenant.userId, options.year],
    );
  });

  try {
    await options.workflow.create({
      id: reportId,
      params: {
        envelope,
        reportId,
        reportYear: options.year,
      },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await options.forTenant(async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = 'failed',
             current_step = 'start_failed',
             error_message = $3,
             updated_at = now()
         WHERE org_id = $1 AND report_id = $2`,
        [options.tenant.orgId, reportId, msg],
      );
    }).catch(() => {});
    throw error;
  }

  return {
    runId: reportId,
    reportId,
    year: options.year,
    status: "queued" as const,
  };
}

export async function getSalesReportStatus(options: {
  forTenant: TenantRunner;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  runId: string;
}) {
  const report = await options.forTenant(async (tx) => {
    const rows = await tx.query<{
      report_id: string;
      user_id: string;
      report_year: number;
      status: string;
      current_step: string;
      orders_scanned: number;
      total_revenue: number;
      total_units: number;
      summary_json: SalesReportSummary | null;
      approved_by: string | null;
      approved_at: string | null;
      published_at: string | null;
      refused_reason: string | null;
      error_message: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT
         report_id,
         user_id,
         report_year,
         status,
         current_step,
         orders_scanned,
         total_revenue::float8 AS total_revenue,
         total_units,
         summary_json,
         approved_by,
         approved_at::text AS approved_at,
         published_at::text AS published_at,
         refused_reason,
         error_message,
         created_at::text AS created_at,
         updated_at::text AS updated_at
       FROM public.sales_reports
       WHERE org_id = $1
         AND report_id = $2
         AND ($3 = 'admin' OR user_id = $4)
       LIMIT 1`,
      [options.tenant.orgId, options.runId, options.tenant.role, options.tenant.userId],
    );
    return rows[0];
  });

  if (!report) {
    throw new RecoverableToolError(
      `Sales report run '${options.runId}' was not found for your company.`,
    );
  }

  let workflowState: string | undefined;
  let workflowError: string | undefined;
  if (options.workflow) {
    try {
      const instance = await options.workflow.get(options.runId);
      const live = await instance.status();
      workflowState = live.status;
      if (live.error?.message) {
        workflowError = `${live.error.name}: ${live.error.message}`;
      }
    } catch {
      // Unit tests or older expired instances may not have an active Cloudflare Workflow handle.
    }
  }

  const finished =
    report.status === "published" ||
    report.status === "refused" ||
    report.status === "failed";

  return {
    runId: report.report_id,
    year: report.report_year,
    status: report.status,
    currentStep: report.current_step,
    ...(workflowState ? { workflowState } : {}),
    ordersScanned: Number(report.orders_scanned),
    totalUnits: Number(report.total_units),
    totalRevenue: roundMoney(Number(report.total_revenue)),
    finished,
    awaitingApproval: report.status === "waiting_approval",
    ...(report.summary_json ? { summary: report.summary_json } : {}),
    ...(report.approved_by ? { approvedBy: report.approved_by } : {}),
    ...(report.approved_at ? { approvedAt: report.approved_at } : {}),
    ...(report.published_at ? { publishedAt: report.published_at } : {}),
    ...(report.refused_reason ? { refusedReason: report.refused_reason } : {}),
    ...(report.error_message || workflowError
      ? { error: report.error_message || workflowError }
      : {}),
    createdAt: report.created_at,
    updatedAt: report.updated_at,
  };
}

export async function approveSalesReport(options: {
  forTenant: TenantRunner;
  workflow: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role" | "email">;
  runId: string;
  note?: string;
}) {
  if (options.tenant.role !== "admin") {
    throw new RecoverableToolError(
      "Only a company admin can approve and publish sales reports.",
    );
  }

  const report = await options.forTenant(async (tx) => {
    const rows = await tx.query<{
      report_id: string;
      status: string;
      current_step: string;
    }>(
      `SELECT report_id, status, current_step
       FROM public.sales_reports
       WHERE org_id = $1 AND report_id = $2
       LIMIT 1`,
      [options.tenant.orgId, options.runId],
    );
    return rows[0];
  });

  if (!report) {
    throw new RecoverableToolError(
      `Sales report run '${options.runId}' was not found for your active company.`,
    );
  }

  if (report.status === "published") {
    throw new RecoverableToolError(
      `Sales report '${options.runId}' is already published.`,
    );
  }
  if (report.status === "refused" || report.status === "failed") {
    throw new RecoverableToolError(
      `Sales report '${options.runId}' ended with status '${report.status}' and cannot be approved.`,
    );
  }
  if (report.status !== "waiting_approval") {
    throw new RecoverableToolError(
      `Sales report '${options.runId}' is currently at step '${report.current_step}' (${report.status}). Wait until it reaches 'waiting_approval' before approving.`,
    );
  }

  const approvedAt = new Date().toISOString();
  const instance = await options.workflow.get(options.runId);
  await instance.sendEvent({
    type: REPORT_APPROVAL_EVENT_TYPE,
    payload: {
      approverUserId: options.tenant.userId,
      approverEmail: options.tenant.email,
      approvedAt,
      ...(options.note ? { note: options.note } : {}),
    } satisfies ReportApprovalEventPayload,
  });

  return {
    runId: options.runId,
    approvedBy: options.tenant.userId,
    approvedAt,
    eventSent: true,
  };
}
