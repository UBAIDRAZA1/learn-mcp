import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface PoRow {
  poId: string;
  supplierName: string;
  poDate: string;
  status: string;
  totalCost: number;
  lineCount: number;
}

interface PurchaseOrdersPayload {
  orders: PoRow[];
  summary: string;
}

function PurchaseOrdersWidget() {
  const { data, setData, error, setError, callTool } =
    useMcpWidget<PurchaseOrdersPayload>("StockroomPurchaseOrders");
  const [busyPo, setBusyPo] = useState<string | null>(null);

  async function refresh() {
    const res = await callTool<PurchaseOrdersPayload>("list_purchase_orders", {
      limit: 20,
    });
    if (res.data) setData(res.data);
  }

  async function runAction(tool: "approve_purchase_order" | "receive_purchase_order", poId: string) {
    setBusyPo(poId);
    setError(null);
    try {
      const res = await callTool(tool, { poId });
      if (res.error) setError(res.error);
      else await refresh();
    } finally {
      setBusyPo(null);
    }
  }

  const orders = data?.orders ?? [];

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Purchase Orders</h2>
              <div className="sr-sub">{orders.length} purchase order(s)</div>
            </div>
            <button type="button" className="sr-btn" onClick={() => void refresh()}>
              Refresh
            </button>
          </div>
          {error ? <div className="sr-error">{error}</div> : null}
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th>PO ID</th>
                  <th>Supplier</th>
                  <th>Date</th>
                  <th>Status</th>
                  <th className="sr-num">Total</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((po) => (
                  <tr key={po.poId}>
                    <td>{po.poId}</td>
                    <td>{po.supplierName}</td>
                    <td>{po.poDate}</td>
                    <td>
                      <span
                        className={`sr-badge ${
                          po.status === "received"
                            ? "sr-badge-ok"
                            : po.status === "pending_approval"
                              ? "sr-badge-warn"
                              : "sr-badge-err"
                        }`}
                      >
                        {po.status}
                      </span>
                    </td>
                    <td className="sr-num">${po.totalCost.toFixed(2)}</td>
                    <td style={{ display: "flex", gap: 6 }}>
                      {po.status === "pending_approval" ? (
                        <button
                          type="button"
                          disabled={busyPo === po.poId}
                          className="sr-btn sr-btn-primary"
                          onClick={() => void runAction("approve_purchase_order", po.poId)}
                        >
                          Approve
                        </button>
                      ) : null}
                      {(po.status === "approved" || po.status === "ordered") ? (
                        <button
                          type="button"
                          disabled={busyPo === po.poId}
                          className="sr-btn"
                          onClick={() => void runAction("receive_purchase_order", po.poId)}
                        >
                          Receive Stock
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrdersWidget />);
