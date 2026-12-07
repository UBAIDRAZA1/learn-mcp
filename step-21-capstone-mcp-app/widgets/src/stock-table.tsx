import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface StockItem {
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

interface StockTablePayload {
  items: StockItem[];
  lowStockCount: number;
  summary: string;
}

function StockTableWidget() {
  const { data, setData, error, setError, callTool, sendMessage } =
    useMcpWidget<StockTablePayload>("StockroomStockTable");
  const [lowOnly, setLowOnly] = useState(false);
  const [busy, setBusy] = useState(false);

  async function toggleFilter(nextLowOnly: boolean) {
    setLowOnly(nextLowOnly);
    setBusy(true);
    setError(null);
    try {
      const res = await callTool<StockTablePayload>("list_inventory", {
        lowStockOnly: nextLowOnly,
        limit: 25,
      });
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Warehouse Stock Levels</h2>
              <div className="sr-sub">
                {data ? `${data.items.length} SKU(s) shown · ${data.lowStockCount} low stock` : "Loading stock..."}
              </div>
            </div>
            <div className="sr-pills">
              <button
                type="button"
                disabled={busy}
                className={`sr-btn ${!lowOnly ? "sr-btn-primary" : ""}`}
                onClick={() => void toggleFilter(false)}
              >
                All SKUs
              </button>
              <button
                type="button"
                disabled={busy}
                className={`sr-btn ${lowOnly ? "sr-btn-primary" : ""}`}
                onClick={() => void toggleFilter(true)}
              >
                Low Stock Only
              </button>
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {data ? (
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Product</th>
                    <th>Supplier</th>
                    <th className="sr-num">On Hand</th>
                    <th className="sr-num">Reorder Pt</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.productId}>
                      <td>{item.sku}</td>
                      <td>{item.name}</td>
                      <td>{item.supplierName}</td>
                      <td className="sr-num">{item.onHand}</td>
                      <td className="sr-num">{item.reorderPoint}</td>
                      <td>
                        <span className={`sr-badge ${item.lowStock ? "sr-badge-err" : "sr-badge-ok"}`}>
                          {item.lowStock ? "LOW" : "OK"}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="sr-btn"
                          onClick={() =>
                            void sendMessage(
                              `Open the reorder form for ${item.sku} (${item.name}) to order ${item.reorderQty} units from ${item.supplierName}.`,
                            )
                          }
                        >
                          Reorder +{item.reorderQty}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="sr-sub">Waiting for stock data...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StockTableWidget />);
