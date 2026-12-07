import React, { useState } from "react";
import { App } from "@modelcontextprotocol/ext-apps";
import { createRoot } from "react-dom/client";
import { KpiStrip } from "./kpi-strip.tsx";
import { WIDGET_BASE_CSS } from "./styles.ts";
import { useMcpWidget } from "./use-mcp-app.ts";

interface PlanUsagePayload {
  planId: "free" | "pro" | "team";
  planName: string;
  billingStatus: "active" | "past_due" | "canceled";
  monthlyPriceUsd: number;
  monthKey: string;
  used: number;
  limit: number;
  remaining: number;
  allowBulkImport: boolean;
  allowAnnualReports: boolean;
  upgradeUrl?: string;
}

function PlanUsageWidget() {
  const { data, setData, error, setError, callTool } =
    useMcpWidget<PlanUsagePayload, Record<string, unknown>>("StockroomPlanUsage");
  const [busy, setBusy] = useState(false);
  const [openedNote, setOpenedNote] = useState<string | null>(null);

  async function requestUpgrade(targetPlan: "pro" | "team") {
    setBusy(true);
    setError(null);
    setOpenedNote(null);
    try {
      const res = await callTool<{ checkoutUrl?: string }>("upgrade_plan", {
        targetPlan,
      });
      if (res.error) {
        setError(res.error);
        return;
      }
      const url = res.data?.checkoutUrl;
      if (url) {
        const app = new App({ name: "StockroomPlanUsage", version: "1.0.0" }, {});
        await app.connect().catch(() => {});
        const linkRes = await app.openLink({ url }).catch(() => ({ isError: true }));
        setOpenedNote(
          linkRes?.isError
            ? `Open Stripe Checkout outside chat: ${url}`
            : "Opened Stripe Checkout in a browser window outside the chat.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function refreshPlan() {
    setBusy(true);
    setError(null);
    try {
      const res = await callTool<PlanUsagePayload>("get_my_plan", {});
      if (res.error) setError(res.error);
      else if (res.data) setData(res.data);
    } finally {
      setBusy(false);
    }
  }

  const used = data?.used ?? 0;
  const limit = Math.max(1, data?.limit ?? 25);
  const pct = Math.min(100, Math.round((used / limit) * 100));

  return (
    <>
      <style>{WIDGET_BASE_CSS}</style>
      <div className="sr-root">
        <div className="sr-card">
          <div className="sr-header">
            <div>
              <h2 className="sr-title">Plan & Monthly Usage</h2>
              <div className="sr-sub">
                Payments run on Stripe Checkout outside the chat
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              className="sr-btn"
              onClick={() => void refreshPlan()}
            >
              Refresh
            </button>
          </div>

          {error ? <div className="sr-error">{error}</div> : null}
          {openedNote ? <div className="sr-sub" style={{ marginBottom: 8 }}>{openedNote}</div> : null}

          {data ? (
            <>
              <KpiStrip
                items={[
                  {
                    label: "Active Plan",
                    value: `${data.planName} ($${data.monthlyPriceUsd}/mo)`,
                    hint: `Status: ${data.billingStatus}`,
                  },
                  {
                    label: `Usage (${data.monthKey})`,
                    value: `${data.used} / ${data.limit}`,
                    hint: `${data.remaining} units remaining`,
                  },
                  {
                    label: "Pro Features",
                    value: data.allowBulkImport ? "Enabled" : "Upgrade Required",
                    hint: data.allowAnnualReports ? "Bulk CSV + Annual Reports" : "Read/orders only",
                  },
                ]}
              />

              <div style={{ margin: "10px 0 14px" }}>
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
                      background: pct >= 90 ? "#dc2626" : "var(--accent)",
                    }}
                  />
                </div>
              </div>

              <div className="sr-pills">
                {data.planId === "free" ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="sr-btn sr-btn-primary"
                    onClick={() => void requestUpgrade("pro")}
                  >
                    Upgrade to Pro ($29/mo) via Stripe
                  </button>
                ) : null}
                {data.planId !== "team" ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="sr-btn"
                    onClick={() => void requestUpgrade("team")}
                  >
                    Upgrade to Team ($99/mo) via Stripe
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <div className="sr-sub">Loading company plan and usage...</div>
          )}
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsageWidget />);
