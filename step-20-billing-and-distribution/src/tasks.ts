import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantRunner } from "./db.ts";
import {
  DEFAULT_TASK_POLL_INTERVAL_MS,
  DEFAULT_TASK_TTL_MS,
  LARGE_REPORT_CONFIRM_EVENT_TYPE,
  loadSalesReportRecord,
  startSalesReport,
  type ConfirmationPromptSpec,
  type LargeReportConfirmEventPayload,
  type SalesReportRecord,
  type SalesReportSummary,
  type SalesReportWorkflowBindingLike,
} from "./reports.ts";
import { RecoverableToolError } from "./sales-queries.ts";
import type { D1DatabaseLike, TenantContext } from "./tenant.ts";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type McpTaskSnapshot = {
  [key: string]: unknown;
  taskId: string;
  runId: string;
  reportId: string;
  status: McpTaskStatus;
  rawStatus: string;
  ttl: number | null;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval: number;
  statusMessage: string;
  progress: {
    progress: number;
    total: 100;
    message: string;
  };
  year: number;
  dateFrom: string;
  dateTo: string;
  monthsRequested: number;
  ordersScanned: number;
  totalUnits: number;
  totalRevenue: number;
  finished: boolean;
  inputRequests?: Record<
    string,
    {
      method: "elicitation/create";
      params: {
        mode: "form";
        message: string;
        requestedSchema: ConfirmationPromptSpec["requestedSchema"];
      };
    }
  >;
  requestState?: string;
  summary?: SalesReportSummary;
  refusedReason?: string;
  error?: string;
}

export function mapReportStatusToMcpTaskStatus(status: string): McpTaskStatus {
  switch (status) {
    case "published":
      return "completed";
    case "input_required":
      return "input_required";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
    default:
      return "working";
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(text: string): Uint8Array | null {
  try {
    const padded = text
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(text.length / 4) * 4, "=");
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function signHmacSha256(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(data),
  );
  return base64UrlEncode(new Uint8Array(signature));
}

export async function sealTaskRequestState(
  secret: string,
  payload: { orgId: string; userId: string; taskId: string; exp: number },
): Promise<string> {
  const body = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const sig = await signHmacSha256(secret, body);
  return `${body}.${sig}`;
}

export async function verifyTaskRequestState(
  secret: string,
  token: string,
  expected: { orgId: string; userId: string; taskId: string },
): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  if (!body || !sig) return false;

  const expectedSig = await signHmacSha256(secret, body);
  if (sig.length !== expectedSig.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i += 1) {
    diff |= sig.charCodeAt(i) ^ expectedSig.charCodeAt(i);
  }
  if (diff !== 0) return false;

  const decodedBytes = base64UrlDecode(body);
  if (!decodedBytes) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decodedBytes)) as {
      orgId?: string;
      userId?: string;
      taskId?: string;
      exp?: number;
    };
    if (
      parsed.orgId !== expected.orgId ||
      parsed.userId !== expected.userId ||
      parsed.taskId !== expected.taskId
    ) {
      return false;
    }
    if (typeof parsed.exp === "number" && Date.now() > parsed.exp) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function formatTaskSnapshot(
  row: SalesReportRecord,
  options: {
    tenant: Pick<TenantContext, "orgId" | "userId">;
    secret: string;
    workflowError?: string;
  },
): Promise<McpTaskSnapshot> {
  const mcpStatus = mapReportStatusToMcpTaskStatus(row.status);
  const progressPercent = Number(row.progress_percent ?? 0);
  const statusMessage =
    row.refused_reason ||
    row.error_message ||
    options.workflowError ||
    row.progress_message ||
    row.current_step;

  const snapshot: McpTaskSnapshot = {
    taskId: row.report_id,
    runId: row.report_id,
    reportId: row.report_id,
    status: mcpStatus,
    rawStatus: row.status,
    ttl: row.ttl_ms ?? DEFAULT_TASK_TTL_MS,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    pollInterval: row.poll_interval_ms ?? DEFAULT_TASK_POLL_INTERVAL_MS,
    statusMessage,
    progress: {
      progress: progressPercent,
      total: 100,
      message: statusMessage,
    },
    year: Number(row.report_year),
    dateFrom: row.date_from ?? `${row.report_year}-01-01`,
    dateTo: row.date_to ?? `${row.report_year}-12-31`,
    monthsRequested: Number(row.months_requested ?? 12),
    ordersScanned: Number(row.orders_scanned),
    totalUnits: Number(row.total_units),
    totalRevenue: Number(row.total_revenue),
    finished:
      mcpStatus === "completed" ||
      mcpStatus === "failed" ||
      mcpStatus === "cancelled",
    ...(row.summary_json ? { summary: row.summary_json } : {}),
    ...(row.refused_reason ? { refusedReason: row.refused_reason } : {}),
    ...(row.error_message || options.workflowError
      ? { error: row.error_message || options.workflowError }
      : {}),
  };

  if (
    mcpStatus === "input_required" &&
    row.confirmation_request_json &&
    row.user_id === options.tenant.userId
  ) {
    const prompt = row.confirmation_request_json;
    snapshot.inputRequests = {
      [prompt.key]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: prompt.message,
          requestedSchema: prompt.requestedSchema,
        },
      },
    };
    snapshot.requestState = await sealTaskRequestState(options.secret, {
      orgId: options.tenant.orgId,
      userId: row.user_id,
      taskId: row.report_id,
      exp: Date.now() + 24 * 60 * 60 * 1000,
    });
  }

  return snapshot;
}

export async function startReportTask(options: {
  forTenant: TenantRunner;
  workflow: SalesReportWorkflowBindingLike;
  tenant: TenantContext;
  requestId?: string;
  year: number;
  dateFrom?: string;
  dateTo?: string;
  months?: number;
  requireAdminApproval?: boolean;
  ttlMs?: number;
}) {
  const started = await startSalesReport({
    forTenant: options.forTenant,
    workflow: options.workflow,
    tenant: options.tenant,
    requestId: options.requestId,
    year: options.year,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
    months: options.months,
    requireAdminApproval: options.requireAdminApproval ?? false,
    taskTtlMs: options.ttlMs,
  });

  const nowIso = new Date().toISOString();
  const statusMessage = started.requiresConfirmation
    ? `Started report task ${started.reportId} (${started.monthsRequested} months: ${started.dateFrom} to ${started.dateTo}). Large-range confirmation will be requested via input_required.`
    : `Started report task ${started.reportId} (${started.dateFrom} to ${started.dateTo}).`;

  return {
    task: {
      taskId: started.reportId,
      status: "working" as McpTaskStatus,
      ttl: started.ttlMs,
      createdAt: nowIso,
      lastUpdatedAt: nowIso,
      pollInterval: started.pollIntervalMs,
      statusMessage,
    },
    taskId: started.reportId,
    runId: started.runId,
    reportId: started.reportId,
    status: "working" as McpTaskStatus,
    rawStatus: started.status,
    year: started.year,
    dateFrom: started.dateFrom,
    dateTo: started.dateTo,
    monthsRequested: started.monthsRequested,
    requiresConfirmation: started.requiresConfirmation,
    progressPercent: 0,
    progressMessage: statusMessage,
    pollIntervalMs: started.pollIntervalMs,
    finished: false,
    awaitingInput: false,
    awaitingApproval: false,
  };
}

export function buildTaskCompletionResult(snapshot: McpTaskSnapshot) {
  const summary = snapshot.summary;
  const text = summary
    ? `Sales report ${snapshot.reportId} (${snapshot.dateFrom} to ${snapshot.dateTo}) completed: ${summary.totals.completedOrders} completed order(s), ${summary.totals.totalUnits} unit(s), $${summary.totals.totalRevenue.toFixed(2)} total revenue.`
    : `Sales report ${snapshot.reportId} finished with status ${snapshot.status}.`;

  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      taskId: snapshot.taskId,
      runId: snapshot.runId,
      reportId: snapshot.reportId,
      status: snapshot.status,
      rawStatus: snapshot.rawStatus,
      year: snapshot.year,
      dateFrom: snapshot.dateFrom,
      dateTo: snapshot.dateTo,
      monthsRequested: snapshot.monthsRequested,
      ordersScanned: snapshot.ordersScanned,
      totalUnits: snapshot.totalUnits,
      totalRevenue: snapshot.totalRevenue,
      ...(summary ? { summary } : {}),
    },
  };
}

export async function getTaskState(options: {
  forTenant: TenantRunner;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  taskId: string;
  secret: string;
}) {
  const row = await loadSalesReportRecord({
    forTenant: options.forTenant,
    tenant: { ...options.tenant, role: "admin" },
    runId: options.taskId,
  });

  if (!row) {
    throw new RecoverableToolError(
      `Task '${options.taskId}' was not found for your company.`,
    );
  }

  let workflowError: string | undefined;
  if (options.workflow) {
    try {
      const instance = await options.workflow.get(options.taskId);
      const live = await instance.status();
      if (live.error?.message) {
        workflowError = `${live.error.name}: ${live.error.message}`;
      }
    } catch {
      // Ignore expired Workflow handles when the report row is still stored in Neon.
    }
  }

  const snapshot = await formatTaskSnapshot(row, {
    tenant: options.tenant,
    secret: options.secret,
    workflowError,
  });

  if (snapshot.status === "completed") {
    return {
      ...snapshot,
      result: buildTaskCompletionResult(snapshot),
    };
  }

  return snapshot;
}

export async function getTaskPayloadResult(options: {
  forTenant: TenantRunner;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  taskId: string;
  secret: string;
}) {
  const snapshot = await getTaskState(options);
  if (snapshot.status === "cancelled" || snapshot.status === "failed") {
    throw new RecoverableToolError(
      snapshot.refusedReason ||
        snapshot.error ||
        `Task '${options.taskId}' ended with status '${snapshot.status}'.`,
    );
  }
  if (snapshot.status !== "completed") {
    throw new RecoverableToolError(
      `Task '${options.taskId}' is still '${snapshot.status}' and its final result is not ready yet.`,
    );
  }
  return buildTaskCompletionResult(snapshot);
}

export async function listCompanyTasks(options: {
  forTenant: TenantRunner;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  limit?: number;
}) {
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const rows = await options.forTenant((tx) =>
    tx.query<SalesReportRecord>(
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
         AND ($2 = 'admin' OR user_id = $3)
       ORDER BY created_at DESC
       LIMIT $4`,
      [options.tenant.orgId, options.tenant.role, options.tenant.userId, limit],
    ),
  );

  return {
    tasks: rows.map((row) => ({
      taskId: row.report_id,
      status: mapReportStatusToMcpTaskStatus(row.status),
      ttl: row.ttl_ms ?? DEFAULT_TASK_TTL_MS,
      createdAt: row.created_at,
      lastUpdatedAt: row.updated_at,
      pollInterval: row.poll_interval_ms ?? DEFAULT_TASK_POLL_INTERVAL_MS,
      statusMessage:
        row.refused_reason ||
        row.error_message ||
        row.progress_message ||
        row.current_step,
    })),
  };
}

export async function cancelReportTask(options: {
  forTenant: TenantRunner;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  taskId: string;
  reason?: string;
}) {
  const row = await loadSalesReportRecord({
    forTenant: options.forTenant,
    tenant: { ...options.tenant, role: "admin" },
    runId: options.taskId,
  });

  if (!row) {
    throw new RecoverableToolError(
      `Task '${options.taskId}' was not found for your company.`,
    );
  }

  if (options.tenant.role !== "admin" && row.user_id !== options.tenant.userId) {
    throw new RecoverableToolError(
      `Only the task creator or a company admin can cancel task '${options.taskId}'.`,
    );
  }

  const currentMcpStatus = mapReportStatusToMcpTaskStatus(row.status);
  if (currentMcpStatus === "completed") {
    throw new RecoverableToolError(
      `Task '${options.taskId}' has already completed and cannot be cancelled.`,
    );
  }
  if (currentMcpStatus === "cancelled") {
    return {
      taskId: row.report_id,
      status: "cancelled" as McpTaskStatus,
      ttl: row.ttl_ms ?? DEFAULT_TASK_TTL_MS,
      createdAt: row.created_at,
      lastUpdatedAt: row.updated_at,
      pollInterval: row.poll_interval_ms ?? DEFAULT_TASK_POLL_INTERVAL_MS,
      statusMessage: row.refused_reason || row.progress_message || "Task cancelled.",
      terminated: true,
    };
  }

  const cancelMessage =
    options.reason?.trim() || `Task cancelled by user '${options.tenant.userId}'.`;

  if (options.workflow) {
    try {
      const instance = await options.workflow.get(options.taskId);
      if (typeof instance.terminate === "function") {
        await instance.terminate();
      }
    } catch {
      // Workflow may already have ended or been terminated.
    }
  }

  await options.forTenant(async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE WHEN status = 'published' THEN status ELSE 'cancelled' END,
           current_step = CASE WHEN status = 'published' THEN current_step ELSE 'cancelled' END,
           progress_percent = 100,
           progress_message = $3,
           refused_reason = coalesce(refused_reason, $3),
           cancelled_by = $4,
           cancelled_at = coalesce(cancelled_at, now()),
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [options.tenant.orgId, options.taskId, cancelMessage, options.tenant.userId],
    );
  });

  const updatedAt = new Date().toISOString();
  return {
    taskId: row.report_id,
    status: "cancelled" as McpTaskStatus,
    ttl: row.ttl_ms ?? DEFAULT_TASK_TTL_MS,
    createdAt: row.created_at,
    lastUpdatedAt: updatedAt,
    pollInterval: row.poll_interval_ms ?? DEFAULT_TASK_POLL_INTERVAL_MS,
    statusMessage: cancelMessage,
    terminated: true,
  };
}

function extractConfirmationAnswer(params: {
  inputResponses?: Record<string, unknown>;
  confirm?: boolean;
  action?: "accept" | "decline" | "cancel";
  note?: string;
}): {
  action: "accept" | "decline" | "cancel";
  confirm: boolean;
  note?: string;
} {
  const entry = params.inputResponses?.confirm_large_report as
    | {
        action?: unknown;
        content?: { confirm?: unknown; reason?: unknown };
      }
    | undefined;

  if (entry && typeof entry === "object") {
    const action =
      entry.action === "accept" ||
      entry.action === "decline" ||
      entry.action === "cancel"
        ? entry.action
        : "decline";
    const confirm =
      action === "accept" && Boolean(entry.content?.confirm ?? true);
    const note =
      typeof entry.content?.reason === "string"
        ? entry.content.reason
        : params.note;
    return { action, confirm, ...(note ? { note } : {}) };
  }

  const action =
    params.action ?? (params.confirm === true ? "accept" : "decline");
  const confirm = action === "accept" && Boolean(params.confirm);
  return {
    action,
    confirm,
    ...(params.note ? { note: params.note } : {}),
  };
}

export async function updateReportTaskInput(options: {
  forTenant: TenantRunner;
  d1: D1DatabaseLike;
  workflow?: SalesReportWorkflowBindingLike;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  secret: string;
  taskId: string;
  requestState?: string;
  inputResponses?: Record<string, unknown>;
  confirm?: boolean;
  action?: "accept" | "decline" | "cancel";
  note?: string;
}) {
  const row = await loadSalesReportRecord({
    forTenant: options.forTenant,
    tenant: { ...options.tenant, role: "admin" },
    runId: options.taskId,
  });

  if (!row) {
    throw new RecoverableToolError(
      `Task '${options.taskId}' was not found for your company.`,
    );
  }

  if (row.user_id !== options.tenant.userId) {
    throw new RecoverableToolError(
      `Task '${options.taskId}' can only be updated by the user who started it.`,
    );
  }

  if (options.requestState) {
    const validState = await verifyTaskRequestState(
      options.secret,
      options.requestState,
      {
        orgId: options.tenant.orgId,
        userId: options.tenant.userId,
        taskId: options.taskId,
      },
    );
    if (!validState) {
      throw new RecoverableToolError(
        "Invalid or expired requestState for this company, user, and task.",
      );
    }
  }

  if (row.status !== "input_required") {
    throw new RecoverableToolError(
      `Task '${options.taskId}' is currently '${row.status}' and is not waiting for input.`,
    );
  }

  // Authority at run time: re-check live D1 membership right before resuming or delivering input!
  const membership = await options.d1
    .prepare(
      `SELECT role
       FROM member
       WHERE "userId" = ? AND "organizationId" = ?
       LIMIT 1`,
    )
    .bind(options.tenant.userId, options.tenant.orgId)
    .first<{ role: string }>();

  if (!membership) {
    const reason = `Task starter '${options.tenant.userId}' is no longer a member of company '${options.tenant.orgId}' while waiting in input_required; task was cancelled.`;
    if (options.workflow) {
      try {
        const instance = await options.workflow.get(options.taskId);
        if (typeof instance.terminate === "function") {
          await instance.terminate();
        }
      } catch {
        // Ignore if Workflow already stopped.
      }
    }
    await options.forTenant(async (tx) => {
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
         WHERE org_id = $1 AND report_id = $2 AND status = 'input_required'`,
        [options.tenant.orgId, options.taskId, reason],
      );
    });
    return {
      taskId: options.taskId,
      status: "cancelled" as McpTaskStatus,
      accepted: false,
      cancelled: true,
      reason,
      statusMessage: reason,
    };
  }

  const answer = extractConfirmationAnswer(options);
  const respondedAt = new Date().toISOString();
  const payload: LargeReportConfirmEventPayload = {
    orgId: options.tenant.orgId,
    responderUserId: options.tenant.userId,
    action: answer.action,
    confirm: answer.confirm,
    ...(answer.note ? { note: answer.note } : {}),
    respondedAt,
  };

  if (options.workflow) {
    const instance = await options.workflow.get(options.taskId);
    await instance.sendEvent({
      type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
      payload,
    });
  }

  const declined = payload.action !== "accept" || !payload.confirm;
  if (declined && !options.workflow) {
    await cancelReportTask({
      forTenant: options.forTenant,
      tenant: options.tenant,
      taskId: options.taskId,
      reason: "Multi-year report confirmation declined.",
    });
  }

  const message = declined
    ? `Declined multi-year report scan for task ${options.taskId}; task will cancel.`
    : `Confirmed multi-year report scan for task ${options.taskId}; Workflow resumed.`;

  return {
    taskId: options.taskId,
    status: (declined ? "cancelled" : "working") as McpTaskStatus,
    accepted: !declined,
    cancelled: declined,
    statusMessage: message,
  };
}

export const getTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(100),
});

export const listTasksParamsSchema = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const cancelTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(100),
  reason: z.string().trim().max(300).optional(),
});

export const updateTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(100),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
  requestState: z.string().min(1).max(4096).optional(),
  confirm: z.boolean().optional(),
  action: z.enum(["accept", "decline", "cancel"]).optional(),
  note: z.string().trim().max(300).optional(),
});

const looseResultSchema = z.looseObject({});

export interface ReportTasksExtensionOptions {
  forTenant: TenantRunner;
  d1: D1DatabaseLike;
  workflow: SalesReportWorkflowBindingLike;
  tenant: TenantContext;
  secret: string;
}

export function createReportTasksExtension(options: ReportTasksExtensionOptions) {
  return {
    attach(server: McpServer) {
      const lowLevel = server.server;
      lowLevel.assertCanSetRequestHandler("tasks/get");
      lowLevel.assertCanSetRequestHandler("tasks/update");
      lowLevel.assertCanSetRequestHandler("tasks/cancel");
      lowLevel.assertCanSetRequestHandler("tasks/result");
      lowLevel.assertCanSetRequestHandler("tasks/list");

      lowLevel.registerCapabilities({
        extensions: {
          [TASKS_EXTENSION_ID]: {
            list: {},
            cancel: {},
            update: {},
          },
        },
      });

      lowLevel.setRequestHandler(
        "tasks/get",
        { params: getTaskParamsSchema, result: looseResultSchema },
        async (params) =>
          (await getTaskState({
            forTenant: options.forTenant,
            workflow: options.workflow,
            tenant: options.tenant,
            taskId: params.taskId,
            secret: options.secret,
          })) as Record<string, unknown>,
      );

      lowLevel.setRequestHandler(
        "tasks/result",
        { params: getTaskParamsSchema, result: looseResultSchema },
        async (params) =>
          (await getTaskPayloadResult({
            forTenant: options.forTenant,
            workflow: options.workflow,
            tenant: options.tenant,
            taskId: params.taskId,
            secret: options.secret,
          })) as Record<string, unknown>,
      );

      lowLevel.setRequestHandler(
        "tasks/list",
        { params: listTasksParamsSchema, result: looseResultSchema },
        async (params) =>
          listCompanyTasks({
            forTenant: options.forTenant,
            tenant: options.tenant,
            limit: params.limit,
          }),
      );

      lowLevel.setRequestHandler(
        "tasks/cancel",
        { params: cancelTaskParamsSchema, result: looseResultSchema },
        async (params) =>
          cancelReportTask({
            forTenant: options.forTenant,
            workflow: options.workflow,
            tenant: options.tenant,
            taskId: params.taskId,
            reason: params.reason,
          }),
      );

      lowLevel.setRequestHandler(
        "tasks/update",
        { params: updateTaskParamsSchema, result: looseResultSchema },
        async (params) =>
          updateReportTaskInput({
            forTenant: options.forTenant,
            d1: options.d1,
            workflow: options.workflow,
            tenant: options.tenant,
            secret: options.secret,
            taskId: params.taskId,
            requestState: params.requestState,
            inputResponses: params.inputResponses,
            confirm: params.confirm,
            action: params.action,
            note: params.note,
          }),
      );
    },
  };
}
