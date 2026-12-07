import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface OrderRow {
  orderId: string;
  orderDate: string;
  orderStatus: "completed" | "cancelled" | "refunded";
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  orderTotal: number;
}

interface OrdersPayload {
  orders: OrderRow[];
  hasMore: boolean;
  nextCursor?: string;
}

function OrdersTableWidget() {
  const {
    data,
    setData,
    toolInput,
    error,
    setError,
    callTool,
    sendMessage,
  } = useMcpWidget<OrdersPayload, Record<string, unknown>>("StockroomOrdersTable");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [loading, setLoading] = useState(false);

  async function runQuery(args: Record<string, unknown>) {
    setLoading(true);
    setError(null);
    try {
      const res = await callTool<OrdersPayload>("list_orders", args);
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setLoading(false);
    }
  }

  async function handleStatusChange(nextStatus: string) {
    setStatusFilter(nextStatus);
    const args: Record<string, unknown> = { ...(toolInput ?? {}), limit: 10 };
    delete args.cursor;
    if (nextStatus === "all") delete args.status;
    else args.status = nextStatus;
    await runQuery(args);
  }

  async function handleNextPage() {
    if (!data?.nextCursor) return;
    const args: Record<string, unknown> = {
      ...(toolInput ?? {}),
      limit: (toolInput?.limit as number) ?? 10,
      cursor: data.nextCursor,
    };
    if (statusFilter !== "all") args.status = statusFilter;
    await runQuery(args);
  }

  const orders = data?.orders ?? [];

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Company Orders</h2>
              <div className="sr-sub">
                {orders.length} order(s) shown{data?.hasMore ? " • more pages available" : ""}
              </div>
            </div>
            <div className="sr-pills" role="group" aria-label="Filter order status">
              {["all", "completed", "cancelled", "refunded"].map((status) => (
                <button
                  key={status}
                  type="button"
                  disabled={loading}
                  className={`sr-btn ${statusFilter === status ? "sr-btn-primary" : ""}`}
                  onClick={() => void handleStatusChange(status)}
                >
                  {status === "all" ? "All" : status}
                </button>
              ))}
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {orders.length === 0 ? (
            <div className="sr-sub">
              {data ? "No orders matched the current filter." : "Loading company orders..."}
            </div>
          ) : (
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Date</th>
                    <th>Customer</th>
                    <th>City</th>
                    <th className="sr-num">Lines</th>
                    <th>Status</th>
                    <th className="sr-num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => (
                    <tr
                      key={order.orderId}
                      style={{ cursor: "pointer" }}
                      onClick={() =>
                        void sendMessage(
                          `Show details for order ${order.orderId} (${order.customerName}, $${order.orderTotal.toFixed(2)}).`,
                        )
                      }
                    >
                      <td><strong>{order.orderId}</strong></td>
                      <td>{order.orderDate}</td>
                      <td>{order.customerName}</td>
                      <td>{order.customerCity}</td>
                      <td className="sr-num">{order.itemCount}</td>
                      <td>
                        <span className={`sr-badge sr-badge-${order.orderStatus}`}>
                          {order.orderStatus}
                        </span>
                      </td>
                      <td className="sr-num">${order.orderTotal.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {data?.hasMore && data.nextCursor ? (
            <div style={{ marginTop: 12, display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={loading}
                onClick={() => void handleNextPage()}
              >
                {loading ? "Loading..." : "Next Page →"}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTableWidget />);
