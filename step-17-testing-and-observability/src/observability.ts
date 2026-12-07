import type { McpServer } from "@modelcontextprotocol/server";
import { redactSecrets } from "./security.ts";

export interface StructuredToolLogEntry {
  timestamp: string;
  event: "mcp.tool.call";
  requestId: string;
  tool: string;
  orgId: string;
  userId: string;
  role: string;
  tier: string;
  durationMs: number;
  result: "ok" | "error";
  errorType?: string;
  errorMessage?: string;
}

export interface TraceSpanEntry {
  timestamp: string;
  event: "trace.span";
  spanName: string;
  requestId?: string;
  orgId?: string;
  durationMs: number;
  status: "ok" | "error";
  errorType?: string;
  attributes?: Record<string, string | number | boolean>;
}

export type TelemetryEmitter = (line: string, level: "log" | "error") => void;

const defaultEmitter: TelemetryEmitter = (line, level) => {
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
};

function sanitizeSpanAttributes(
  attrs: Record<string, string | number | boolean | undefined> | undefined,
  secretsToRedact: readonly (string | undefined)[],
): Record<string, string | number | boolean> | undefined {
  if (!attrs) return undefined;
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      clean[key] = redactSecrets(value, secretsToRedact).slice(0, 200);
    } else {
      clean[key] = value;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export function classifyErrorType(error: unknown, fallback = "ToolReturnedError"): string {
  if (error instanceof Error && error.name) {
    return error.name;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    return `Code_${String((error as { code?: unknown }).code)}`;
  }
  return fallback;
}

export function emitStructuredToolLog(
  entry: Omit<StructuredToolLogEntry, "event" | "timestamp">,
  options: {
    secretsToRedact?: readonly (string | undefined)[];
    emit?: TelemetryEmitter;
  } = {},
): StructuredToolLogEntry {
  const secrets = options.secretsToRedact ?? [];
  const fullEntry: StructuredToolLogEntry = {
    timestamp: new Date().toISOString(),
    event: "mcp.tool.call",
    ...entry,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    ...(entry.errorMessage
      ? { errorMessage: redactSecrets(entry.errorMessage, secrets).slice(0, 240) }
      : {}),
  };

  const emit = options.emit ?? defaultEmitter;
  emit(JSON.stringify(fullEntry), fullEntry.result === "error" ? "error" : "log");
  return fullEntry;
}

/**
 * Lightweight custom span wrapper around DB transactions, Queue sends/batches,
 * and Workflow invocations so every operation emits structured span telemetry
 * compatible with Cloudflare Workers Logs & Traces without leaking secrets.
 */
export async function runWithSpan<T>(
  options: {
    spanName: string;
    requestId?: string;
    orgId?: string;
    attributes?: Record<string, string | number | boolean | undefined>;
    secretsToRedact?: readonly (string | undefined)[];
    emit?: TelemetryEmitter;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const secrets = options.secretsToRedact ?? [];
  const emit = options.emit ?? defaultEmitter;

  try {
    const value = await fn();
    const span: TraceSpanEntry = {
      timestamp: new Date().toISOString(),
      event: "trace.span",
      spanName: options.spanName,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.orgId ? { orgId: options.orgId } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      status: "ok",
      attributes: sanitizeSpanAttributes(options.attributes, secrets),
    };
    emit(JSON.stringify(span), "log");
    return value;
  } catch (error) {
    const span: TraceSpanEntry = {
      timestamp: new Date().toISOString(),
      event: "trace.span",
      spanName: options.spanName,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.orgId ? { orgId: options.orgId } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      status: "error",
      errorType: classifyErrorType(error, "SpanError"),
      attributes: sanitizeSpanAttributes(options.attributes, secrets),
    };
    emit(JSON.stringify(span), "error");
    throw error;
  }
}

/**
 * Wraps McpServer.registerTool once at server creation so every MCP tool call
 * emits structured JSON telemetry (tool, orgId, userId, role, tier, durationMs,
 * result, errorType, requestId) without duplicating logging boilerplate.
 */
export function installToolObservability(
  server: McpServer,
  context: {
    orgId: string;
    userId: string;
    role: string;
    tier: string;
    secretsToRedact?: readonly (string | undefined)[];
    emit?: TelemetryEmitter;
  },
): void {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => Promise<unknown>,
  ) => {
    const wrappedHandler = async (...args: unknown[]) => {
      const startedAt = Date.now();
      const extraCtx = args[args.length - 1] as
        | { requestId?: unknown }
        | undefined;
      const requestId =
        typeof extraCtx?.requestId === "string" ||
        typeof extraCtx?.requestId === "number"
          ? String(extraCtx.requestId)
          : crypto.randomUUID();

      try {
        const result = (await handler(...args)) as
          | {
              isError?: boolean;
              content?: Array<{ type?: string; text?: string }>;
            }
          | undefined;

        const isErrorResult = Boolean(result?.isError);
        const firstText = isErrorResult
          ? result?.content?.find((c) => typeof c.text === "string")?.text
          : undefined;

        emitStructuredToolLog(
          {
            requestId,
            tool: name,
            orgId: context.orgId,
            userId: context.userId,
            role: context.role,
            tier: context.tier,
            durationMs: Date.now() - startedAt,
            result: isErrorResult ? "error" : "ok",
            ...(isErrorResult
              ? {
                  errorType: "ToolReturnedError",
                  errorMessage: firstText,
                }
              : {}),
          },
          {
            secretsToRedact: context.secretsToRedact,
            emit: context.emit,
          },
        );

        return result;
      } catch (error) {
        emitStructuredToolLog(
          {
            requestId,
            tool: name,
            orgId: context.orgId,
            userId: context.userId,
            role: context.role,
            tier: context.tier,
            durationMs: Date.now() - startedAt,
            result: "error",
            errorType: classifyErrorType(error, "UnhandledToolException"),
            errorMessage: error instanceof Error ? error.message : String(error),
          },
          {
            secretsToRedact: context.secretsToRedact,
            emit: context.emit,
          },
        );
        throw error;
      }
    };

    return (
      originalRegisterTool as (
        name: string,
        config: unknown,
        cb: (...args: unknown[]) => Promise<unknown>,
      ) => unknown
    )(name, config, wrappedHandler);
  }) as McpServer["registerTool"];
}
