import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  unitPrice: number;
}

interface OrderFormPayload {
  customers: CustomerOption[];
  products: ProductOption[];
  defaultOrderDate: string;
}

interface CreatedOrderResult {
  orderId: string;
  orderDate: string;
  customerName: string;
  orderTotal: number;
}

function OrderFormWidget() {
  const { data, error, setError, callTool, sendMessage } =
    useMcpWidget<OrderFormPayload>("StockroomOrderForm");
  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [orderDate, setOrderDate] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderResult | null>(null);

  useEffect(() => {
    if (!data) return;
    if (!customerId && data.customers[0]) setCustomerId(data.customers[0].customerId);
    if (!productId && data.products[0]) setProductId(data.products[0].productId);
    if (!orderDate && data.defaultOrderDate) setOrderDate(data.defaultOrderDate);
  }, [data, customerId, productId, orderDate]);

  const selectedProduct = data?.products.find((p) => p.productId === productId);
  const estimatedTotal = selectedProduct
    ? Math.round(selectedProduct.unitPrice * quantity * 100) / 100
    : 0;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!customerId || !productId || quantity < 1) {
      setError("Please choose a customer, a product, and a valid quantity.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setCreatedOrder(null);
    try {
      const res = await callTool<CreatedOrderResult>("create_order", {
        customerId,
        ...(orderDate ? { orderDate } : {}),
        items: [{ productId, quantity }],
      });
      if (res.error) {
        setError(res.error);
      } else if (res.data) {
        setCreatedOrder(res.data);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Create Sales Order</h2>
              <div className="sr-sub">
                Submits directly through <code>create_order</code> inside your company transaction
              </div>
            </div>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}

          {!data ? (
            <div className="sr-sub">Loading company customers and product catalog...</div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)}>
              <div className="sr-field">
                <label htmlFor="customer">Customer</label>
                <select
                  id="customer"
                  className="sr-select"
                  value={customerId}
                  onChange={(e) => setCustomerId(e.target.value)}
                >
                  {data.customers.map((c) => (
                    <option key={c.customerId} value={c.customerId}>
                      {c.name} ({c.city}) — {c.customerId}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sr-field">
                <label htmlFor="product">Product</label>
                <select
                  id="product"
                  className="sr-select"
                  value={productId}
                  onChange={(e) => setProductId(e.target.value)}
                >
                  {data.products.map((p) => (
                    <option key={p.productId} value={p.productId}>
                      {p.name} ({p.sku}) — ${p.unitPrice.toFixed(2)}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div className="sr-field">
                  <label htmlFor="qty">Quantity</label>
                  <input
                    id="qty"
                    type="number"
                    min={1}
                    max={1000}
                    className="sr-input"
                    value={quantity}
                    onChange={(e) => setQuantity(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>
                <div className="sr-field">
                  <label htmlFor="date">Order Date</label>
                  <input
                    id="date"
                    type="date"
                    className="sr-input"
                    value={orderDate}
                    onChange={(e) => setOrderDate(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6 }}>
                <div style={{ fontWeight: 650 }}>
                  Estimated Total: ${estimatedTotal.toFixed(2)}
                </div>
                <button
                  type="submit"
                  className="sr-btn sr-btn-primary"
                  disabled={submitting || !customerId || !productId}
                >
                  {submitting ? "Creating..." : "Create Order"}
                </button>
              </div>
            </form>
          )}

          {createdOrder ? (
            <div className="sr-success">
              <div>
                Created <strong>{createdOrder.orderId}</strong> for {createdOrder.customerName} (${createdOrder.orderTotal.toFixed(2)}) on {createdOrder.orderDate}.
              </div>
              <button
                type="button"
                className="sr-btn"
                style={{ marginTop: 8 }}
                onClick={() =>
                  void sendMessage(
                    `Order ${createdOrder.orderId} was created for $${createdOrder.orderTotal.toFixed(2)}. Please show the updated recent orders.`,
                  )
                }
              >
                Post confirmation to chat
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormWidget />);
