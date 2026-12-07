import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { KpiStrip } from "./kpi-strip.tsx";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

export type DashboardIntent =
  | "executive_overview"
  | "quarterly_forecast"
  | "customer_pulse"
  | "operations_health";

interface TrendPoint {
  month: string;
  revenue: number;
  orders: number;
  projected?: boolean;
}

interface RecentOrderItem {
  orderId: string;
  orderDate: string;
  orderStatus: string;
  customerName: string;
  orderTotal: number;
}

interface RankedSlice {
  key: string;
  label: string;
  revenue: number;
  orders: number;
}

interface SalesDashboardPayload {
  intent: DashboardIntent;
  title: string;
  subtitle: string;
  currency: string;
  alertThreshold: number;
  kpis: {
    completedOrders: number;
    pendingOrders: number;
    totalUnits: number;
    totalRevenue: number;
    averageOrderValue: number;
    projectedNextMonthRevenue: number;
  };
  monthlySeries: TrendPoint[];
  topCustomers: RankedSlice[];
  topProducts: RankedSlice[];
  recentOrders: RecentOrderItem[];
  liveDraft: {
    hasDraft: boolean;
    customerName?: string;
    itemCount: number;
    orderTotal: number;
  };
  activeTasksCount: number;
}

const INTENT_LABELS: Record<DashboardIntent, string> = {
  executive_overview: "Overview",
  quarterly_forecast: "Forecast",
  customer_pulse: "Customers",
  operations_health: "Operations",
};

function statusBadgeClass(status: string): string {
  if (status === "completed") return "sr-badge sr-badge-ok";
  if (status === "pending") return "sr-badge sr-badge-warn";
  return "sr-badge sr-badge-err";
}

function SalesDashboardWidget() {
  const { data, setData, toolInput, error, setError, callTool, sendMessage } =
    useMcpWidget<SalesDashboardPayload, Record<string, unknown>>(
      "StockroomSalesDashboard",
    );
  const [loading, setLoading] = useState(false);

  async function switchIntent(intent: DashboardIntent) {
    setLoading(true);
    setError(null);
    try {
      const res = await callTool<SalesDashboardPayload>("get_sales_dashboard", {
        ...(toolInput ?? {}),
        intent,
      });
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setLoading(false);
    }
  }

  const activeIntent = data?.intent ?? "executive_overview";
  const series = data?.monthlySeries ?? [];
  const maxTrend = Math.max(1, ...series.map((p) => p.revenue));
  const currency = data?.currency ?? "USD";

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">{data?.title ?? "Stockroom Intent Dashboard"}</h2>
              <div className="sr-sub">
                {data?.subtitle ?? "Loading company metrics..."}
              </div>
            </div>
            <div className="sr-pills" role="group" aria-label="Dashboard focus">
              {(Object.keys(INTENT_LABELS) as DashboardIntent[]).map((intent) => (
                <button
                  key={intent}
                  type="button"
                  disabled={loading}
                  className={`sr-btn ${activeIntent === intent ? "sr-btn-primary" : ""}`}
                  onClick={() => void switchIntent(intent)}
                >
                  {INTENT_LABELS[intent]}
                </button>
              ))}
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {data ? (
            <>
              <KpiStrip
                items={[
                  {
                    label: `Revenue (${currency})`,
                    value: `$${data.kpis.totalRevenue.toFixed(0)}`,
                    hint:
                      data.kpis.totalRevenue >= data.alertThreshold
                        ? `Above $${data.alertThreshold} target`
                        : `Below $${data.alertThreshold} target`,
                  },
                  {
                    label: "Completed / Pending",
                    value: `${data.kpis.completedOrders} / ${data.kpis.pendingOrders}`,
                    hint: `${data.kpis.totalUnits} total units`,
                  },
                  {
                    label: "Avg Order / Next Mo Est.",
                    value: `$${data.kpis.averageOrderValue.toFixed(0)} / $${data.kpis.projectedNextMonthRevenue.toFixed(0)}`,
                    hint: data.liveDraft.hasDraft
                      ? `Draft: ${data.liveDraft.itemCount} item(s)`
                      : `${data.activeTasksCount} report task(s)`,
                  },
                ]}
              />

              {(activeIntent === "executive_overview" ||
                activeIntent === "quarterly_forecast") && (
                <div style={{ marginBottom: 14 }}>
                  <div className="sr-sub" style={{ marginBottom: 6 }}>
                    Monthly revenue & run-rate forecast ({currency})
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {series.map((point) => {
                      const pct = Math.max(
                        3,
                        Math.round((point.revenue / maxTrend) * 100),
                      );
                      return (
                        <div
                          key={point.month}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "95px 1fr 90px",
                            gap: 8,
                            alignItems: "center",
                          }}
                        >
                          <div style={{ fontSize: 12 }}>
                            {point.month}
                            {point.projected ? " (Est.)" : ""}
                          </div>
                          <div
                            style={{
                              background: "var(--bg)",
                              border: "1px solid var(--border)",
                              borderRadius: 6,
                              height: 16,
                              overflow: "hidden",
                            }}
                          >
                            <div
                              style={{
                                width: `${pct}%`,
                                height: "100%",
                                background: "var(--accent)",
                                opacity: point.projected ? 0.55 : 1,
                              }}
                            />
                          </div>
                          <div className="sr-num" style={{ fontSize: 12, fontWeight: 600 }}>
                            ${point.revenue.toFixed(0)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {(activeIntent === "customer_pulse" ||
                activeIntent === "executive_overview") &&
              data.topCustomers.length > 0 ? (
                <div style={{ marginBottom: 12 }}>
                  <div className="sr-sub" style={{ marginBottom: 6 }}>
                    Top customers ({currency})
                  </div>
                  <div className="sr-table-wrap">
                    <table className="sr-table">
                      <thead>
                        <tr>
                          <th>Customer</th>
                          <th className="sr-num">Orders</th>
                          <th className="sr-num">Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.topCustomers.map((c) => (
                          <tr key={c.key}>
                            <td>{c.label}</td>
                            <td className="sr-num">{c.orders}</td>
                            <td className="sr-num">${c.revenue.toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}

              {(activeIntent === "operations_health" ||
                activeIntent === "executive_overview") &&
              data.recentOrders.length > 0 ? (
                <div style={{ marginBottom: 12 }}>
                  <div className="sr-sub" style={{ marginBottom: 6 }}>
                    Recent order flow
                  </div>
                  <div className="sr-table-wrap">
                    <table className="sr-table">
                      <thead>
                        <tr>
                          <th>Order</th>
                          <th>Customer</th>
                          <th>Status</th>
                          <th className="sr-num">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.recentOrders.map((order) => (
                          <tr key={order.orderId}>
                            <td>{order.orderId}</td>
                            <td>{order.customerName}</td>
                            <td>
                              <span className={statusBadgeClass(order.orderStatus)}>
                                {order.orderStatus}
                              </span>
                            </td>
                            <td className="sr-num">${order.orderTotal.toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}

              <div className="sr-pills" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="sr-btn"
                  onClick={() =>
                    void sendMessage(
                      "Inspect our top slow-moving or refunded orders and suggest next actions.",
                    )
                  }
                >
                  Ask AI for Exceptions
                </button>
                <button
                  type="button"
                  className="sr-btn"
                  onClick={() =>
                    void sendMessage("Open the Stockroom order entry form.")
                  }
                >
                  New Order
                </button>
              </div>
            </>
          ) : (
            <div className="sr-sub">Waiting for dashboard payload...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<SalesDashboardWidget />);
