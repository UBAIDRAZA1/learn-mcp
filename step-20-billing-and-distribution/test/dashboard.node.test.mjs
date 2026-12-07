import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { MONTHLY_SALES_REVIEW_SKILL } from "../src/generated/skills.ts";
import {
  RESOURCE_MIME_TYPE,
  SALES_DASHBOARD_HTML,
} from "../src/generated/widgets.ts";
import { getSalesDashboardData } from "../src/sales-queries.ts";

test("SalesDashboard React widget bundle builds self-contained MCP App HTML without client-specific APIs", () => {
  assert.equal(RESOURCE_MIME_TYPE, "text/html;profile=mcp-app");
  assert.ok(SALES_DASHBOARD_HTML.startsWith("<!doctype html>"));
  assert.ok(SALES_DASHBOARD_HTML.includes('<div id="root"></div>'));
  assert.ok(SALES_DASHBOARD_HTML.includes('<script type="module">'));
  assert.doesNotMatch(SALES_DASHBOARD_HTML, /https:\/\/esm\.sh/i);
  assert.doesNotMatch(SALES_DASHBOARD_HTML, /window\.openai/i);
});

test("getSalesDashboardData scopes all SQL queries to orgId and computes forecast + breakdown", async () => {
  const seenParams = [];
  const db = {
    async query(sql, params = []) {
      seenParams.push(params[0]);
      if (/AS pending_count/i.test(sql)) {
        return [{ pending_count: 3 }];
      }
      if (/to_char/i.test(sql)) {
        return [
          { key: "2026-11", label: "2026-11", order_count: 4, units_sold: 10, revenue: 1200 },
          { key: "2026-10", label: "2026-10", order_count: 3, units_sold: 8, revenue: 900 },
        ];
      }
      if (/FROM public\.orders o/i.test(sql) && /customer_city/i.test(sql)) {
        return [
          {
            order_id: "ORD-19-1",
            order_date: "2026-11-28",
            order_status: "completed",
            customer_id: "C-1",
            customer_name: "Safe Retail <script>alert(1)</script>",
            customer_city: "Lahore",
            item_count: 2,
            order_total: 400,
          },
        ];
      }
      if (/SELECT[\s\S]*coalesce\(sum/i.test(sql) && !/GROUP BY/i.test(sql)) {
        return [{ completed_orders: 7, total_units: 18, total_revenue: 2100 }];
      }
      return [
        { key: "K-1", label: "Key Slice", order_count: 4, units_sold: 10, revenue: 1200 },
      ];
    },
  };

  const dash = await getSalesDashboardData(db, "org-dash-tenant", {
    intent: "quarterly_forecast",
    monthsLimit: 6,
  });

  assert.ok(seenParams.every((p) => p === "org-dash-tenant"));
  assert.equal(dash.intent, "quarterly_forecast");
  assert.equal(dash.kpis.completedOrders, 7);
  assert.equal(dash.kpis.pendingOrders, 3);
  assert.equal(dash.kpis.totalRevenue, 2100);
  assert.equal(dash.kpis.averageOrderValue, 300);
  assert.equal(dash.kpis.projectedNextMonthRevenue, 1050);
  assert.ok(dash.monthlySeries.some((m) => m.projected === true));
  assert.equal(dash.recentOrders[0].orderId, "ORD-19-1");
});

test("monthly-sales-review skill and 20-prompt dashboard eval manifest map intents to registered UI widgets", async () => {
  assert.match(MONTHLY_SALES_REVIEW_SKILL, /get_sales_dashboard/);
  assert.match(MONTHLY_SALES_REVIEW_SKILL, /sales-dashboard\.html/);

  const prompts = JSON.parse(
    await readFile(new URL("../evals/dashboard-20.json", import.meta.url), "utf8"),
  );
  assert.equal(prompts.length, 20);
  assert.ok(prompts.some((p) => p.expectedTool === "get_sales_dashboard"));

  const indexSrc = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(indexSrc, /ui:\/\/stockroom\/sales-dashboard\.html/);
  assert.match(indexSrc, /"get_sales_dashboard"/);
});
