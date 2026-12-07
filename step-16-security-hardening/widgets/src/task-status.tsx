import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface SalesReportSummary {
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

interface TaskStatusPayload {
  taskId?: string;
  runId: string;
  reportId?: string;
  year: number;
  dateFrom?: string;
  dateTo?: string;
  monthsRequested?: number;
  status: string;
  rawStatus?: string;
  currentStep?: string;
  progressPercent?: number;
  progressMessage?: string;
  ordersScanned?: number;
  totalUnits?: number;
  totalRevenue?: number;
  finished?: boolean;
  awaitingInput?: boolean;
  awaitingApproval?: boolean;
  confirmationPrompt?: {
    message: string;
    monthsRequested: number;
    estimatedOrders: number;
  };
  summary?: SalesReportSummary;
  refusedReason?: string;
  error?: string;
}

function normalizeStatusBadge(status: string): string {
  if (status === "completed" || status === "published") return "sr-badge-completed";
  if (status === "cancelled" || status === "refused" || status === "failed") {
    return "sr-badge-cancelled";
  }
  return "sr-badge-refunded";
}

function TaskStatusWidget() {
  const { data, setData, error, setError, callTool, sendMessage } =
    useMcpWidget<TaskStatusPayload, Record<string, unknown>>(
      "StockroomTaskStatus",
    );
  const [busy, setBusy] = useState(false);

  const runId = data?.runId ?? data?.taskId ?? "";
  const effectiveStatus = data?.rawStatus ?? data?.status ?? "queued";
  const isFinished =
    Boolean(data?.finished) ||
    effectiveStatus === "published" ||
    effectiveStatus === "completed" ||
    effectiveStatus === "cancelled" ||
    effectiveStatus === "refused" ||
    effectiveStatus === "failed";
  const awaitingInput =
    Boolean(data?.awaitingInput) || effectiveStatus === "input_required";
  const awaitingApproval =
    Boolean(data?.awaitingApproval) || effectiveStatus === "waiting_approval";

  async function refreshStatus() {
    if (!runId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callTool<TaskStatusPayload>("get_report_status", {
        runId,
      });
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setBusy(false);
    }
  }

  async function submitConfirmation(confirm: boolean) {
    if (!runId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callTool("confirm_large_report", {
        taskId: runId,
        confirm,
      });
      if (res.error) {
        setError(res.error);
      } else {
        await refreshStatus();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    if (!runId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callTool("cancel_sales_report", { taskId: runId });
      if (res.error) {
        setError(res.error);
      } else {
        await refreshStatus();
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!runId || isFinished || awaitingInput || awaitingApproval) return;
    const timer = setInterval(() => {
      void callTool<TaskStatusPayload>("get_report_status", { runId }).then(
        (res) => {
          if (res.data) setData(res.data);
        },
      );
    }, 2500);
    return () => clearInterval(timer);
  }, [runId, isFinished, awaitingInput, awaitingApproval, callTool, setData]);

  const pct = Math.max(
    0,
    Math.min(100, Number(data?.progressPercent ?? (isFinished ? 100 : 10))),
  );
  const summary = data?.summary;

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">
                Sales Report Task {runId ? `(${runId})` : ""}
              </h2>
              <div className="sr-sub">
                {data?.dateFrom && data?.dateTo
                  ? `${data.dateFrom} to ${data.dateTo} (${data.monthsRequested ?? 12} mo)`
                  : `Year ${data?.year ?? ""}`}
              </div>
            </div>
            <div className="sr-pills">
              <span className={`sr-badge ${normalizeStatusBadge(effectiveStatus)}`}>
                {effectiveStatus}
              </span>
              {runId ? (
                <button
                  type="button"
                  className="sr-btn"
                  disabled={busy}
                  onClick={() => void refreshStatus()}
                >
                  {busy ? "Refreshing..." : "Refresh"}
                </button>
              ) : null}
              {runId && !isFinished ? (
                <button
                  type="button"
                  className="sr-btn"
                  disabled={busy}
                  onClick={() => void handleCancel()}
                >
                  Cancel Task
                </button>
              ) : null}
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {data ? (
            <>
              <div style={{ marginBottom: 12 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 12,
                    marginBottom: 4,
                    color: "var(--muted)",
                  }}
                >
                  <span>{data.progressMessage ?? data.currentStep ?? "Running"}</span>
                  <strong>{pct}%</strong>
                </div>
                <div
                  style={{
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    height: 12,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: "100%",
                      background: "var(--accent)",
                      transition: "width 200ms ease",
                    }}
                  />
                </div>
              </div>

              {awaitingInput ? (
                <div
                  style={{
                    border: "1px solid var(--border)",
                    background: "var(--bg)",
                    borderRadius: 8,
                    padding: 12,
                    marginBottom: 12,
                  }}
                >
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>
                    Input Required — Large Multi-Year Report Confirmation
                  </div>
                  <div className="sr-sub" style={{ marginBottom: 10 }}>
                    {data.confirmationPrompt?.message ??
                      "This report spans more than 12 months. Confirm before scanning all order pages?"}
                  </div>
                  <div className="sr-pills">
                    <button
                      type="button"
                      className="sr-btn sr-btn-primary"
                      disabled={busy}
                      onClick={() => void submitConfirmation(true)}
                    >
                      Confirm & Continue
                    </button>
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={busy}
                      onClick={() => void submitConfirmation(false)}
                    >
                      Decline & Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {awaitingApproval ? (
                <div className="sr-sub" style={{ marginBottom: 10 }}>
                  Draft summary ready. Waiting for a company admin to approve via{" "}
                  <code>approve_report</code>.
                </div>
              ) : null}

              {data.refusedReason || data.error ? (
                <div className="sr-error">
                  {data.refusedReason ?? data.error}
                </div>
              ) : null}

              {summary ? (
                <>
                  <div className="sr-kpis">
                    <div className="sr-kpi">
                      <div className="sr-kpi-label">Orders Scanned</div>
                      <div className="sr-kpi-val">{summary.totals.totalOrders}</div>
                    </div>
                    <div className="sr-kpi">
                      <div className="sr-kpi-label">Completed</div>
                      <div className="sr-kpi-val">{summary.totals.completedOrders}</div>
                    </div>
                    <div className="sr-kpi">
                      <div className="sr-kpi-label">Units Sold</div>
                      <div className="sr-kpi-val">{summary.totals.totalUnits}</div>
                    </div>
                    <div className="sr-kpi">
                      <div className="sr-kpi-label">Revenue</div>
                      <div className="sr-kpi-val">
                        ${summary.totals.totalRevenue.toFixed(2)}
                      </div>
                    </div>
                  </div>

                  {summary.byMonth.length > 0 ? (
                    <div className="sr-table-wrap" style={{ marginBottom: 10 }}>
                      <table className="sr-table">
                        <thead>
                          <tr>
                            <th>Month</th>
                            <th className="sr-num">Orders</th>
                            <th className="sr-num">Units</th>
                            <th className="sr-num">Revenue</th>
                          </tr>
                        </thead>
                        <tbody>
                          {summary.byMonth.map((m) => (
                            <tr
                              key={m.key}
                              style={{ cursor: "pointer" }}
                              onClick={() =>
                                void sendMessage(
                                  `Inspect ${m.label} in sales report ${runId}: ${m.orderCount} completed order(s), $${m.revenue.toFixed(2)}.`,
                                )
                              }
                            >
                              <td><strong>{m.label}</strong></td>
                              <td className="sr-num">{m.orderCount}</td>
                              <td className="sr-num">{m.unitsSold}</td>
                              <td className="sr-num">${m.revenue.toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </>
              ) : null}
            </>
          ) : (
            <div className="sr-sub">Waiting for task status...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusWidget />);
