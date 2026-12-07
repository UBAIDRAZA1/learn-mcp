import React from "react";
import { createRoot } from "react-dom/client";
import { KpiStrip } from "./kpi-strip.tsx";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface InventoryDashboardPayload {
  currency: string;
  kpis: {
    totalSkus: number;
    totalUnits: number;
    lowStockSkus: number;
    inventoryValue: number;
    openPoCount: number;
    openPoValue: number;
  };
  supplierSpend: Array<{
    supplierId: string;
    supplierName: string;
    poCount: number;
    totalSpend: number;
  }>;
  lowStockItems: Array<{
    productId: string;
    sku: string;
    name: string;
    onHand: number;
    reorderPoint: number;
  }>;
}

function InventoryDashboardWidget() {
  const { data, error, sendMessage } =
    useMcpWidget<InventoryDashboardPayload>("StockroomInventoryDashboard");
  const spend = data?.supplierSpend ?? [];
  const maxSpend = Math.max(1, ...spend.map((s) => s.totalSpend));

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Stockroom Inventory Pulse</h2>
              <div className="sr-sub">Live warehouse valuation, low-stock alerts & supplier spend</div>
            </div>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              onClick={() => void sendMessage("Open the Stockroom reorder form.")}
            >
              + New Reorder PO
            </button>
          </div>
          {error ? <div className="sr-error">{error}</div> : null}

          {data ? (
            <>
              <KpiStrip
                items={[
                  {
                    label: `Stock Valuation (${data.currency})`,
                    value: `$${data.kpis.inventoryValue.toFixed(0)}`,
                    hint: `${data.kpis.totalSkus} SKUs · ${data.kpis.totalUnits} units`,
                  },
                  {
                    label: "Low Stock Alerts",
                    value: data.kpis.lowStockSkus,
                    hint: data.kpis.lowStockSkus > 0 ? "Needs reorder" : "Healthy levels",
                  },
                  {
                    label: "Open Purchase Orders",
                    value: `${data.kpis.openPoCount} ($${data.kpis.openPoValue.toFixed(0)})`,
                    hint: "Pending / approved / in-transit",
                  },
                ]}
              />

              <div style={{ margin: "12px 0" }}>
                <div className="sr-sub" style={{ marginBottom: 6 }}>Supplier Spend Breakdown</div>
                {spend.map((s) => (
                  <div
                    key={s.supplierId}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "150px 1fr 80px",
                      gap: 8,
                      alignItems: "center",
                      marginBottom: 6,
                    }}
                  >
                    <div style={{ fontSize: 12 }}>{s.supplierName}</div>
                    <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, height: 15 }}>
                      <div
                        style={{
                          width: `${Math.max(4, Math.round((s.totalSpend / maxSpend) * 100))}%`,
                          height: "100%",
                          background: "var(--accent)",
                          borderRadius: 5,
                        }}
                      />
                    </div>
                    <div className="sr-num" style={{ fontSize: 12 }}>${s.totalSpend.toFixed(0)}</div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="sr-sub">Waiting for dashboard data...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryDashboardWidget />);
