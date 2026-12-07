import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface ReorderContext {
  suppliers: Array<{ supplierId: string; name: string; leadTimeDays: number }>;
  products: Array<{
    productId: string;
    sku: string;
    name: string;
    supplierId: string;
    unitCost: number;
    reorderQty: number;
    onHand: number;
  }>;
}

function ReorderFormWidget() {
  const { data, error, setError, callTool } =
    useMcpWidget<ReorderContext>("StockroomReorderForm");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("25");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [createdMsg, setCreatedMsg] = useState<string | null>(null);

  const products = data?.products ?? [];
  const selected =
    products.find((p) => p.productId === productId) ?? products[0] ?? null;

  async function submitPo(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setBusy(true);
    setError(null);
    setCreatedMsg(null);
    try {
      const res = await callTool<{ poId: string; status: string; totalCost: number }>(
        "create_purchase_order",
        {
          supplierId: selected.supplierId,
          items: [{ productId: selected.productId, quantity: Number(quantity) || 1 }],
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      );
      if (res.error) setError(res.error);
      else if (res.data) {
        setCreatedMsg(
          `Created ${res.data.poId} ($${res.data.totalCost.toFixed(2)}, status=${res.data.status}).`,
        );
      }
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
              <h2 className="sr-title">Quick Reorder Purchase Order</h2>
              <div className="sr-sub">Creates a company-scoped PO with auto-approval threshold check</div>
            </div>
          </div>
          {error ? <div className="sr-error">{error}</div> : null}
          {createdMsg ? <div className="sr-badge sr-badge-ok">{createdMsg}</div> : null}

          {selected ? (
            <form onSubmit={(e) => void submitPo(e)} style={{ display: "grid", gap: 10 }}>
              <label>
                <div className="sr-kpi-label">Product SKU</div>
                <select
                  className="sr-btn"
                  style={{ width: "100%" }}
                  value={selected.productId}
                  onChange={(e) => {
                    const p = products.find((x) => x.productId === e.target.value);
                    setProductId(e.target.value);
                    if (p) setQuantity(String(p.reorderQty));
                  }}
                >
                  {products.map((p) => (
                    <option key={p.productId} value={p.productId}>
                      {p.sku} — {p.name} (On hand: {p.onHand}, ${p.unitCost})
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <div className="sr-kpi-label">Quantity</div>
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                  className="sr-btn"
                  style={{ width: "100%" }}
                />
              </label>

              <label>
                <div className="sr-kpi-label">Optional Receiving Note</div>
                <input
                  type="text"
                  maxLength={200}
                  placeholder="Standard dock delivery"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="sr-btn"
                  style={{ width: "100%" }}
                />
              </label>

              <button type="submit" disabled={busy} className="sr-btn sr-btn-primary">
                {busy ? "Creating PO..." : `Submit Purchase Order ($${((Number(quantity) || 1) * selected.unitCost).toFixed(2)})`}
              </button>
            </form>
          ) : (
            <div className="sr-sub">Loading suppliers and products...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormWidget />);
