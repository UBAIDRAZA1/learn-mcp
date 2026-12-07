import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface BreakdownRow {
  key: string;
  label: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

interface SalesSummaryPayload {
  groupBy: "month" | "product" | "customer";
  totals: {
    completedOrders: number;
    totalUnits: number;
    totalRevenue: number;
  };
  breakdown: BreakdownRow[];
}

function SalesChartWidget() {
  const { data, setData, toolInput, error, setError, callTool } =
    useMcpWidget<SalesSummaryPayload, Record<string, unknown>>("StockroomSalesChart");
  const [loading, setLoading] = useState(false);

  async function switchGroup(groupBy: "month" | "product" | "customer") {
    setLoading(true);
    setError(null);
    try {
      const res = await callTool<SalesSummaryPayload>("get_sales_summary", {
        ...(toolInput ?? {}),
        groupBy,
        limit: 12,
      });
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setLoading(false);
    }
  }

  const breakdown = data?.breakdown ?? [];
  const maxRev = Math.max(1, ...breakdown.map((b) => b.revenue));
  const activeGroup = data?.groupBy ?? "month";

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Sales Revenue Breakdown</h2>
              <div className="sr-sub">Completed orders grouped by {activeGroup}</div>
            </div>
            <div className="sr-pills" role="group" aria-label="Group sales by">
              {(["month", "product", "customer"] as const).map((group) => (
                <button
                  key={group}
                  type="button"
                  disabled={loading}
                  className={`sr-btn ${activeGroup === group ? "sr-btn-primary" : ""}`}
                  onClick={() => void switchGroup(group)}
                >
                  By {group}
                </button>
              ))}
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {data ? (
            <>
              <div className="sr-kpis">
                <div className="sr-kpi">
                  <div className="sr-kpi-label">Completed Orders</div>
                  <div className="sr-kpi-val">{data.totals.completedOrders}</div>
                </div>
                <div className="sr-kpi">
                  <div className="sr-kpi-label">Units Sold</div>
                  <div className="sr-kpi-val">{data.totals.totalUnits}</div>
                </div>
                <div className="sr-kpi">
                  <div className="sr-kpi-label">Total Revenue</div>
                  <div className="sr-kpi-val">${data.totals.totalRevenue.toFixed(2)}</div>
                </div>
              </div>

              {breakdown.length === 0 ? (
                <div className="sr-sub">No completed orders in this range.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {breakdown.map((row) => {
                    const pct = Math.max(2, Math.round((row.revenue / maxRev) * 100));
                    return (
                      <div key={row.key} style={{ display: "grid", gridTemplateColumns: "170px 1fr 90px", gap: 10, alignItems: "center" }}>
                        <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13 }} title={row.label}>
                          {row.label}
                        </div>
                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, height: 18, overflow: "hidden" }}>
                          <div
                            style={{
                              width: `${pct}%`,
                              height: "100%",
                              background: "var(--accent)",
                              borderRadius: 5,
                            }}
                          />
                        </div>
                        <div className="sr-num" style={{ fontSize: 13, fontWeight: 600 }}>
                          ${row.revenue.toFixed(0)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="sr-sub">Loading sales chart...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChartWidget />);
