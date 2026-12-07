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
export const LARGE_REPORT_CONFIRM_EVENT_TYPE = "large-report-confirm";
export const DEFAULT_REPORT_PAUSE = "1 second";
export const DEFAULT_APPROVAL_TIMEOUT = "7 days";
export const DEFAULT_LARGE_REPORT_TIMEOUT = "1 day";
export const DEFAULT_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_TASK_POLL_INTERVAL_MS = 2000;

export const generateSalesReportParamsSchema = z.object({
  envelope: tenantEnvelopeSchema,
  reportId: z.string().min(1).max(100),
  reportYear: z.number().int().min(2000).max(2100),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  months: z.number().int().min(1).max(60).optional(),
  requireAdminApproval: z.boolean().default(true),
  pauseDuration: z.string().min(1).max(32).optional(),
  approvalTimeout: z.string().min(1).max(32).optional(),
  largeReportTimeout: z.string().min(1).max(32).optional(),
  taskTtlMs: z.number().int().min(10_000).max(30 * 24 * 60 * 60 * 1000).optional(),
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

export interface LargeReportConfirmEventPayload {
  orgId: string;
  responderUserId: string;
  action: "accept" | "decline" | "cancel";
  confirm: boolean;
  note?: string;
  respondedAt: string;
}

export interface ReportWindowResolution {
  reportYear: number;
  dateFrom: string;
  dateTo: string;
  monthsRequested: number;
  requiresConfirmation: boolean;
}

export interface WorkflowInstanceLike {
  readonly id: string;
  status(): Promise<{
    status: string;
    error?: { name: string; message: string };
    output?: unknown;
  }>;
  sendEvent(options: { type: string; payload: unknown }): Promise<void>;
  terminate?(): Promise<void>;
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
  dateFrom?: string;
  dateTo?: string;
  monthsRequested?: number;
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

export interface ConfirmationPromptSpec {
  key: "confirm_large_report";
  monthsRequested: number;
  dateFrom: string;
  dateTo: string;
  estimatedOrders: number;
  message: string;
  requestedSchema: {
    type: "object";
    properties: {
      confirm: {
        type: "boolean";
        title: string;
        description: string;
        default: boolean;
      };
      reason: {
        type: "string";
        title: string;
        description: string;
        maxLength: number;
      };
    };
    required: ["confirm"];
  };
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseIsoDateStrict(iso: string, label: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) {
    throw new RecoverableToolError(`${label} must use YYYY-MM-DD format.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new RecoverableToolError(`${label} ('${iso}') is not a valid calendar date.`);
  }
  return d;
}

function formatIsoUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function resolveReportWindow(input: {
  year?: number;
  dateFrom?: string;
  dateTo?: string;
  months?: number;
}): ReportWindowResolution {
  const fallbackYear = input.year ?? 2026;

  if (input.dateFrom || input.dateTo) {
    const startStr = input.dateFrom ?? `${fallbackYear}-01-01`;
    const endStr = input.dateTo ?? `${fallbackYear}-12-31`;
    const start = parseIsoDateStrict(startStr, "dateFrom");
    const end = parseIsoDateStrict(endStr, "dateTo");
    if (start > end) {
      throw new RecoverableToolError("dateFrom must be on or before dateTo.");
    }
    const daySpan =
      Math.floor((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
    const inclusiveMonths =
      (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
      (end.getUTCMonth() - start.getUTCMonth()) +
      1;
    const monthsRequested = Math.max(1, inclusiveMonths);
    const requiresConfirmation = daySpan > 366 || monthsRequested > 12;
    return {
      reportYear: end.getUTCFullYear(),
      dateFrom: startStr,
      dateTo: endStr,
      monthsRequested,
      requiresConfirmation,
    };
  }

  if (input.months !== undefined) {
    const monthsRequested = Math.max(1, Math.min(60, Math.trunc(input.months)));
    const end = new Date(Date.UTC(fallbackYear, 11, 31));
    const start = new Date(
      Date.UTC(fallbackYear, 12 - monthsRequested, 1),
    );
    return {
      reportYear: fallbackYear,
      dateFrom: formatIsoUtc(start),
      dateTo: formatIsoUtc(end),
      monthsRequested,
      requiresConfirmation: monthsRequested > 12,
    };
  }

  return {
    reportYear: fallbackYear,
    dateFrom: `${fallbackYear}-01-01`,
    dateTo: `${fallbackYear}-12-31`,
    monthsRequested: 12,
    requiresConfirmation: false,
  };
}

export function buildLargeReportConfirmationSpec(options: {
  monthsRequested: number;
  dateFrom: string;
  dateTo: string;
  estimatedOrders: number;
}): ConfirmationPromptSpec {
  return {
    key: "confirm_large_report",
    monthsRequested: options.monthsRequested,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
    estimatedOrders: options.estimatedOrders,
    message: `This report spans ${options.monthsRequested} months (${options.dateFrom} to ${options.dateTo}) across an estimated ${options.estimatedOrders} order(s), which exceeds the 12-month standard window. Confirm before scanning all pages?`,
    requestedSchema: {
      type: "object",
      properties: {
        confirm: {
          type: "boolean",
          title: "Confirm multi-year report scan",
          description:
            "Set true to continue scanning orders over more than 12 months, or false to cancel.",
          default: false,
        },
        reason: {
          type: "string",
          title: "Business justification (optional)",
          description: "Optional note explaining why a multi-year scan is needed.",
          maxLength: 300,
        },
      },
      required: ["confirm"],
    },
  };
}

export async function resolveEnvelopeTenant(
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
  window?: { dateFrom: string; dateTo: string; monthsRequested: number },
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
    ...(window
      ? {
          dateFrom: window.dateFrom,
          dateTo: window.dateTo,
          monthsRequested: window.monthsRequested,
        }
      : {}),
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
  dateFrom: string,
  dateTo: string,
  cursor: { orderDate: string; orderId: string } | null,
): Promise<{
  orders: ReportOrderPageRow[];
  productLines: ReportProductLineRow[];
  nextCursor: { orderDate: string; orderId: string } | null;
}> {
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
      dateFrom,
      dateTo,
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
  const { envelope, reportId } = params;
  const window = resolveReportWindow({
    year: params.reportYear,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    months: params.months,
  });
  const reportYear = window.reportYear;
  const retryConfig = {
    retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
    timeout: "2 minutes",
  };

  // Step 1: Verify starter belongs to company, count estimated orders, and enter input_required when spanning > 1 year.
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
               org_id, report_id, user_id, report_year, date_from, date_to, months_requested,
               status, current_step, progress_percent, progress_message, refused_reason
             ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'refused', 'refused', 100, $8, $8)
             ON CONFLICT (org_id, report_id) DO UPDATE SET
               status = 'refused',
               current_step = 'refused',
               progress_percent = 100,
               progress_message = EXCLUDED.progress_message,
               refused_reason = EXCLUDED.refused_reason,
               updated_at = now()`,
            [
              envelope.orgId,
              reportId,
              envelope.userId,
              reportYear,
              window.dateFrom,
              window.dateTo,
              window.monthsRequested,
              refusedReason,
            ],
          );
        });
        return { allowed: false as const, cancelled: false as const, refusedReason };
      }

      const estimatedOrders = await forTenant(async (tx) => {
        const countRows = await tx.query<{ order_count: number }>(
          `SELECT count(*)::int AS order_count
           FROM public.orders
           WHERE org_id = $1
             AND order_date >= $2::date
             AND order_date <= $3::date`,
          [envelope.orgId, window.dateFrom, window.dateTo],
        );
        return Number(countRows[0]?.order_count ?? 0);
      });

      const confirmationSpec = window.requiresConfirmation
        ? buildLargeReportConfirmationSpec({
            monthsRequested: window.monthsRequested,
            dateFrom: window.dateFrom,
            dateTo: window.dateTo,
            estimatedOrders,
          })
        : null;

      const initialStatus = window.requiresConfirmation
        ? "input_required"
        : "reading_orders";
      const initialStep = window.requiresConfirmation
        ? "wait-for-large-report-confirm"
        : "reading_orders";
      const initialPercent = window.requiresConfirmation ? 10 : 15;
      const initialMessage = confirmationSpec
        ? confirmationSpec.message
        : `Scanning orders for ${window.dateFrom} to ${window.dateTo} (${estimatedOrders} order(s) found)...`;

      const rowState = await forTenant(async (tx) => {
        const rows = await tx.query<{ status: string }>(
          `INSERT INTO public.sales_reports (
             org_id, report_id, user_id, report_year, date_from, date_to, months_requested,
             status, current_step, progress_percent, progress_message, confirmation_request_json, ttl_ms
           ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8, $9, $10, $11, $12::jsonb, $13)
           ON CONFLICT (org_id, report_id) DO UPDATE SET
             status = CASE
               WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.status
               ELSE EXCLUDED.status
             END,
             current_step = CASE
               WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.current_step
               ELSE EXCLUDED.current_step
             END,
             progress_percent = CASE
               WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.progress_percent
               ELSE EXCLUDED.progress_percent
             END,
             progress_message = CASE
               WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled') THEN public.sales_reports.progress_message
               ELSE EXCLUDED.progress_message
             END,
             confirmation_request_json = coalesce(EXCLUDED.confirmation_request_json, public.sales_reports.confirmation_request_json),
             updated_at = now()
           RETURNING status`,
          [
            envelope.orgId,
            reportId,
            envelope.userId,
            reportYear,
            window.dateFrom,
            window.dateTo,
            window.monthsRequested,
            initialStatus,
            initialStep,
            initialPercent,
            initialMessage,
            confirmationSpec ? JSON.stringify(confirmationSpec) : null,
            params.taskTtlMs ?? DEFAULT_TASK_TTL_MS,
          ],
        );
        return rows[0]?.status ?? initialStatus;
      });

      if (rowState === "cancelled") {
        return {
          allowed: false as const,
          cancelled: true as const,
          refusedReason: "Task was cancelled before execution began.",
        };
      }

      return {
        allowed: true as const,
        requiresConfirmation: window.requiresConfirmation,
        estimatedOrders,
      };
    },
  );

  if (!initResult.allowed) {
    return {
      status: initResult.cancelled ? ("cancelled" as const) : ("refused" as const),
      reportId,
      refusedReason: initResult.refusedReason,
    };
  }

  // Step 1b: If the requested report spans more than 12 months, pause at input_required until confirmed via tasks/update.
  if (initResult.requiresConfirmation) {
    let confirmEventPayload: LargeReportConfirmEventPayload | null = null;
    let eventTimedOut = false;

    try {
      const event = await options.step.waitForEvent<LargeReportConfirmEventPayload>(
        "wait-for-large-report-confirm",
        {
          type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
          timeout: params.largeReportTimeout ?? DEFAULT_LARGE_REPORT_TIMEOUT,
        },
      );
      confirmEventPayload = {
        orgId: String(event.payload.orgId ?? ""),
        responderUserId: String(event.payload.responderUserId ?? ""),
        action: event.payload.action ?? "decline",
        confirm: Boolean(event.payload.confirm),
        note: event.payload.note,
        respondedAt: event.payload.respondedAt || new Date().toISOString(),
      };
    } catch {
      eventTimedOut = true;
    }

    const confirmCheck = await options.step.do(
      "verify-large-report-confirmation",
      retryConfig,
      async () => {
        const resolved = await resolveEnvelopeTenant(options.d1, envelope);
        const forTenant = options.tenantRouter(resolved.tenantContext);

        const markCancelled = async (reason: string, cancelledBy: string) => {
          await forTenant(async (tx) => {
            await tx.query(
              `UPDATE public.sales_reports
               SET status = CASE WHEN status = 'published' THEN status ELSE 'cancelled' END,
                   current_step = CASE WHEN status = 'published' THEN current_step ELSE 'cancelled' END,
                   progress_percent = 100,
                   progress_message = $3,
                   refused_reason = $3,
                   cancelled_by = coalesce(cancelled_by, $4),
                   cancelled_at = coalesce(cancelled_at, now()),
                   updated_at = now()
               WHERE org_id = $1 AND report_id = $2`,
              [envelope.orgId, reportId, reason, cancelledBy],
            );
          });
          return { proceed: false as const, cancelled: true as const, reason };
        };

        if (eventTimedOut || !confirmEventPayload) {
          return markCancelled(
            "Confirmation window expired while waiting in input_required; report task was cancelled.",
            "system:timeout",
          );
        }

        // Authority at run time: re-check live D1 membership when confirmation arrives!
        if (!resolved.starterExists) {
          return markCancelled(
            `Task starter '${envelope.userId}' was removed from company '${envelope.orgId}' while waiting in input_required; task was cancelled.`,
            "system:authority-recheck",
          );
        }

        if (
          confirmEventPayload.orgId !== envelope.orgId ||
          confirmEventPayload.responderUserId !== envelope.userId
        ) {
          return markCancelled(
            "Confirmation did not come from the same company and starter user; task was cancelled.",
            confirmEventPayload.responderUserId || "system:mismatch",
          );
        }

        if (
          confirmEventPayload.action !== "accept" ||
          !confirmEventPayload.confirm
        ) {
          return markCancelled(
            confirmEventPayload.note
              ? `Multi-year report declined (${confirmEventPayload.note}).`
              : "Multi-year report scan was declined by user.",
            confirmEventPayload.responderUserId,
          );
        }

        await forTenant(async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN status ELSE 'reading_orders' END,
                 current_step = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN current_step ELSE 'reading_orders' END,
                 progress_percent = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN progress_percent ELSE 25 END,
                 progress_message = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN progress_message ELSE $3 END,
                 confirmed_by = $4,
                 confirmed_at = $5::timestamptz,
                 updated_at = now()
             WHERE org_id = $1 AND report_id = $2`,
            [
              envelope.orgId,
              reportId,
              `Confirmation received; scanning orders for ${window.dateFrom} to ${window.dateTo}...`,
              confirmEventPayload.responderUserId,
              confirmEventPayload.respondedAt,
            ],
          );
        });

        return { proceed: true as const };
      },
    );

    if (!confirmCheck.proceed) {
      return {
        status: "cancelled" as const,
        reportId,
        refusedReason: confirmCheck.reason,
      };
    }
  }

  // Step 2: Page through the range's orders deterministically, updating progress per page.
  const allOrders: ReportOrderPageRow[] = [];
  const allProductLines: ReportProductLineRow[] = [];
  let cursor: { orderDate: string; orderId: string } | null = null;
  let scannedTotal = 0;

  for (let pageIndex = 0; pageIndex < MAX_REPORT_PAGES; pageIndex += 1) {
    const page = await options.step.do(
      `read-orders-page-${pageIndex}`,
      retryConfig,
      async () => {
        const resolved = await resolveEnvelopeTenant(options.d1, envelope);
        const forTenant = options.tenantRouter(resolved.tenantContext);
        return forTenant(async (tx) => {
          const statusRows = await tx.query<{ status: string }>(
            `SELECT status FROM public.sales_reports WHERE org_id = $1 AND report_id = $2 LIMIT 1`,
            [envelope.orgId, reportId],
          );
          if (statusRows[0]?.status === "cancelled") {
            return {
              orders: [] as ReportOrderPageRow[],
              productLines: [] as ReportProductLineRow[],
              nextCursor: null,
              abortedByCancel: true,
            };
          }

          const fetched = await fetchOrdersPageFromTx(
            tx,
            envelope.orgId,
            window.dateFrom,
            window.dateTo,
            cursor,
          );
          const nextPercent = Math.min(65, 30 + (pageIndex + 1) * 5);
          await tx.query(
            `UPDATE public.sales_reports
             SET orders_scanned = orders_scanned + $3,
                 progress_percent = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN progress_percent ELSE $4 END,
                 progress_message = CASE WHEN status IN ('published', 'refused', 'cancelled') THEN progress_message ELSE $5 END,
                 updated_at = now()
             WHERE org_id = $1 AND report_id = $2`,
            [
              envelope.orgId,
              reportId,
              fetched.orders.length,
              nextPercent,
              `Scanned page ${pageIndex + 1} (${scannedTotal + fetched.orders.length} order(s) read so far)...`,
            ],
          );
          return { ...fetched, abortedByCancel: false };
        });
      },
    );

    if (page.abortedByCancel) {
      return {
        status: "cancelled" as const,
        reportId,
        refusedReason: "Task was cancelled during order scanning.",
      };
    }

    scannedTotal += page.orders.length;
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
        {
          dateFrom: window.dateFrom,
          dateTo: window.dateTo,
          monthsRequested: window.monthsRequested,
        },
      );
      const resolved = await resolveEnvelopeTenant(options.d1, envelope);
      const forTenant = options.tenantRouter(resolved.tenantContext);

      const nextStatus = params.requireAdminApproval
        ? "waiting_approval"
        : "computing_summaries";
      const nextStep = params.requireAdminApproval
        ? "wait-for-manager-approval"
        : "publish-report";
      const nextPercent = params.requireAdminApproval ? 80 : 90;
      const nextMsg = params.requireAdminApproval
        ? `Scanned ${computed.totals.totalOrders} order(s) ($${computed.totals.totalRevenue.toFixed(2)}). Waiting for admin approval.`
        : `Computed summary for ${computed.totals.totalOrders} order(s) ($${computed.totals.totalRevenue.toFixed(2)}); finalizing task result...`;

      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = CASE
                 WHEN status IN ('published', 'refused', 'cancelled') THEN status
                 ELSE $3
               END,
               current_step = CASE
                 WHEN status IN ('published', 'refused', 'cancelled') THEN current_step
                 ELSE $4
               END,
               progress_percent = CASE
                 WHEN status IN ('published', 'refused', 'cancelled') THEN progress_percent
                 ELSE $5
               END,
               progress_message = CASE
                 WHEN status IN ('published', 'refused', 'cancelled') THEN progress_message
                 ELSE $6
               END,
               orders_scanned = $7,
               total_revenue = $8,
               total_units = $9,
               summary_json = $10::jsonb,
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2`,
          [
            envelope.orgId,
            reportId,
            nextStatus,
            nextStep,
            nextPercent,
            nextMsg,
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

  // When running with Step 13 admin approval (start_sales_report / requireAdminApproval=true):
  if (params.requireAdminApproval) {
    await options.step.sleep(
      "pause-before-approval",
      params.pauseDuration ?? DEFAULT_REPORT_PAUSE,
    );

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
             SET status = CASE WHEN status IN ('published', 'cancelled') THEN status ELSE 'refused' END,
                 current_step = CASE WHEN status IN ('published', 'cancelled') THEN current_step ELSE 'approval_timed_out' END,
                 progress_percent = 100,
                 progress_message = $3,
                 refused_reason = CASE WHEN status IN ('published', 'cancelled') THEN refused_reason ELSE $3 END,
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
                 progress_percent = 100,
                 progress_message = $3,
                 refused_reason = $3,
                 updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'cancelled')`,
            [envelope.orgId, reportId, authority.reason],
          );
        });
        return {
          status: "refused" as const,
          reportId,
          refusedReason: authority.reason,
        };
      }

      const planCheck = await forTenant(async (tx) => {
        const rows = await tx.query<{
          billing_status: string;
          allow_annual_reports: boolean;
        }>(
          `SELECT cb.billing_status, bp.allow_annual_reports
           FROM public.company_billing cb
           INNER JOIN public.billing_plans bp ON bp.plan_id = cb.plan_id
           WHERE cb.org_id = $1
           LIMIT 1`,
          [envelope.orgId],
        );
        const row = rows[0];
        if (row && (!row.allow_annual_reports || row.billing_status === "canceled")) {
          const reason =
            "Company billing subscription was canceled or downgraded before report publication.";
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'refused',
                 current_step = 'refused',
                 progress_percent = 100,
                 progress_message = $3,
                 refused_reason = $3,
                 updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'cancelled')`,
            [envelope.orgId, reportId, reason],
          );
          return { allowed: false as const, reason };
        }
        return { allowed: true as const };
      });

      if (!planCheck.allowed) {
        return {
          status: "refused" as const,
          reportId,
          refusedReason: planCheck.reason,
        };
      }

      const publishedMsg = `Published ${reportYear} report (${summary.totals.completedOrders} completed order(s), $${summary.totals.totalRevenue.toFixed(2)}).`;
      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'published',
               current_step = 'published',
               progress_percent = 100,
               progress_message = $5,
               approved_by = $3,
               approved_at = $4::timestamptz,
               published_at = coalesce(published_at, now()),
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('refused', 'cancelled')`,
          [
            envelope.orgId,
            reportId,
            approvalPayload.approverUserId,
            approvalPayload.approvedAt,
            publishedMsg,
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

  // Step 5 (Task mode without separate admin approve_report gate): re-check starter membership and finalize report task.
  return options.step.do("publish-report", retryConfig, async () => {
    const resolved = await resolveEnvelopeTenant(options.d1, envelope);
    const forTenant = options.tenantRouter(resolved.tenantContext);

    if (!resolved.starterExists) {
      const reason = `Task starter '${envelope.userId}' is no longer a member of company '${envelope.orgId}'; report finalization was cancelled.`;
      await forTenant(async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'cancelled',
               current_step = 'cancelled',
               progress_percent = 100,
               progress_message = $3,
               refused_reason = $3,
               cancelled_by = 'system:authority-recheck',
               cancelled_at = now(),
               updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'refused')`,
          [envelope.orgId, reportId, reason],
        );
      });
      return { status: "cancelled" as const, reportId, refusedReason: reason };
    }

    const doneMessage = `Completed sales report for ${window.dateFrom} to ${window.dateTo} (${summary.totals.completedOrders} completed order(s), $${summary.totals.totalRevenue.toFixed(2)}).`;
    await forTenant(async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = CASE WHEN status = 'cancelled' THEN status ELSE 'published' END,
             current_step = CASE WHEN status = 'cancelled' THEN current_step ELSE 'published' END,
             progress_percent = 100,
             progress_message = CASE WHEN status = 'cancelled' THEN progress_message ELSE $3 END,
             published_at = coalesce(published_at, now()),
             updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND status <> 'refused'`,
        [envelope.orgId, reportId, doneMessage],
      );
    });

    return {
      status: "published" as const,
      reportId,
      reportYear,
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      monthsRequested: window.monthsRequested,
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
  dateFrom?: string;
  dateTo?: string;
  months?: number;
  requireAdminApproval?: boolean;
  taskTtlMs?: number;
}) {
  const window = resolveReportWindow({
    year: options.year,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
    months: options.months,
  });
  const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const envelope = createTenantEnvelope(options.tenant, options.requestId);
  const ttlMs = options.taskTtlMs ?? DEFAULT_TASK_TTL_MS;
  const requireAdminApproval = options.requireAdminApproval ?? true;

  await options.forTenant(async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_reports (
         org_id, report_id, user_id, report_year, date_from, date_to, months_requested,
         status, current_step, progress_percent, progress_message, ttl_ms
       ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'queued', 'queued', 0, $8, $9)`,
      [
        options.tenant.orgId,
        reportId,
        options.tenant.userId,
        window.reportYear,
        window.dateFrom,
        window.dateTo,
        window.monthsRequested,
        `Queued report for ${window.dateFrom} to ${window.dateTo}...`,
        ttlMs,
      ],
    );
  });

  try {
    await options.workflow.create({
      id: reportId,
      params: {
        envelope,
        reportId,
        reportYear: window.reportYear,
        dateFrom: window.dateFrom,
        dateTo: window.dateTo,
        months: window.monthsRequested,
        requireAdminApproval,
        taskTtlMs: ttlMs,
      },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await options.forTenant(async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = 'failed',
             current_step = 'start_failed',
             progress_percent = 100,
             progress_message = $3,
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
    year: window.reportYear,
    dateFrom: window.dateFrom,
    dateTo: window.dateTo,
    monthsRequested: window.monthsRequested,
    requiresConfirmation: window.requiresConfirmation,
    ttlMs,
    pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
    status: "queued" as const,
  };
}

export type SalesReportRecord = {
  [key: string]: unknown;
  report_id: string;
  user_id: string;
  report_year: number;
  date_from: string | null;
  date_to: string | null;
  months_requested: number | null;
  status: string;
  current_step: string;
  progress_percent: number | null;
  progress_message: string | null;
  ttl_ms: number | null;
  poll_interval_ms: number | null;
  confirmation_request_json: ConfirmationPromptSpec | null;
  orders_scanned: number;
  total_revenue: number;
  total_units: number;
  summary_json: SalesReportSummary | null;
  approved_by: string | null;
  approved_at: string | null;
  published_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  refused_reason: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export async function loadSalesReportRecord(options: {
  forTenant: TenantRunner;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  runId: string;
  requireStarter?: boolean;
}): Promise<SalesReportRecord | undefined> {
  return options.forTenant(async (tx) => {
    const rows = await tx.query<SalesReportRecord>(
      `SELECT
         report_id,
         user_id,
         report_year,
         date_from::text AS date_from,
         date_to::text AS date_to,
         months_requested,
         status,
         current_step,
         progress_percent,
         progress_message,
         ttl_ms::int AS ttl_ms,
         poll_interval_ms,
         confirmation_request_json,
         orders_scanned,
         total_revenue::float8 AS total_revenue,
         total_units,
         summary_json,
         approved_by,
         approved_at::text AS approved_at,
         published_at::text AS published_at,
         cancelled_by,
         cancelled_at::text AS cancelled_at,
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
    const row = rows[0];
    if (!row) return undefined;
    if (options.requireStarter && row.user_id !== options.tenant.userId) {
      return undefined;
    }
    return row;
  });
}

export async function getSalesReportStatus(options: {
  forTenant: TenantRunner;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  runId: string;
}) {
  const report = await loadSalesReportRecord({
    forTenant: options.forTenant,
    tenant: options.tenant,
    runId: options.runId,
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
    report.status === "cancelled" ||
    report.status === "failed";

  return {
    runId: report.report_id,
    year: report.report_year,
    dateFrom: report.date_from ?? `${report.report_year}-01-01`,
    dateTo: report.date_to ?? `${report.report_year}-12-31`,
    monthsRequested: Number(report.months_requested ?? 12),
    status: report.status,
    currentStep: report.current_step,
    progressPercent: Number(report.progress_percent ?? 0),
    progressMessage: report.progress_message ?? report.current_step,
    ...(workflowState ? { workflowState } : {}),
    ordersScanned: Number(report.orders_scanned),
    totalUnits: Number(report.total_units),
    totalRevenue: roundMoney(Number(report.total_revenue)),
    finished,
    awaitingInput: report.status === "input_required",
    awaitingApproval: report.status === "waiting_approval",
    ...(report.confirmation_request_json && report.status === "input_required"
      ? { confirmationPrompt: report.confirmation_request_json }
      : {}),
    ...(report.summary_json ? { summary: report.summary_json } : {}),
    ...(report.approved_by ? { approvedBy: report.approved_by } : {}),
    ...(report.approved_at ? { approvedAt: report.approved_at } : {}),
    ...(report.published_at ? { publishedAt: report.published_at } : {}),
    ...(report.cancelled_by ? { cancelledBy: report.cancelled_by } : {}),
    ...(report.cancelled_at ? { cancelledAt: report.cancelled_at } : {}),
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
  if (
    report.status === "refused" ||
    report.status === "cancelled" ||
    report.status === "failed"
  ) {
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
