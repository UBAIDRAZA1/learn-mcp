import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ORDERS_TABLE_HTML,
  ORDER_FORM_HTML,
  RESOURCE_MIME_TYPE,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
} from "../src/generated/widgets.ts";
import { getOrderFormContext } from "../src/sales-queries.ts";

test("widget bundles are self-contained HTML with mcp-app MIME type and no external CDN scripts", () => {
  assert.equal(RESOURCE_MIME_TYPE, "text/html;profile=mcp-app");

  for (const [label, html] of [
    ["OrdersTable", ORDERS_TABLE_HTML],
    ["SalesChart", SALES_CHART_HTML],
    ["OrderForm", ORDER_FORM_HTML],
    ["TaskStatus", TASK_STATUS_HTML],
  ]) {
    assert.ok(html.startsWith("<!doctype html>"), `${label} missing doctype`);
    assert.ok(html.includes('<div id="root"></div>'), `${label} missing root`);
    assert.ok(html.includes('<script type="module">'), `${label} missing module script`);
    assert.doesNotMatch(html, /https:\/\/esm\.sh/i);
    assert.doesNotMatch(html, /window\.openai/i);
  }
});

test("getOrderFormContext loads only the active company's customers and products", async () => {
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM public\.customers/i.test(sql)) {
        return [{ customer_id: "CUST-01", name: "Bilal Hardware", city: "Karachi" }];
      }
      return [
        {
          product_id: "SKU-POS-01",
          sku: "SKU-POS-01",
          name: "Wireless POS Terminal",
          unit_price: 249,
        },
      ];
    },
  };

  const context = await getOrderFormContext(db, "org-shared");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params[0], "org-shared");
  assert.equal(calls[1].params[0], "org-shared");
  assert.equal(context.customers[0].customerId, "CUST-01");
  assert.equal(context.products[0].unitPrice, 249);
  assert.match(context.defaultOrderDate, /^\d{4}-\d{2}-\d{2}$/);
});

test("server links ui:// resources to list_orders, get_sales_summary, open_order_form, and generate_sales_report without client-specific APIs", async () => {
  const indexSrc = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(indexSrc, /ui:\/\/stockroom\/orders-table\.html/);
  assert.match(indexSrc, /ui:\/\/stockroom\/sales-chart\.html/);
  assert.match(indexSrc, /ui:\/\/stockroom\/order-form\.html/);
  assert.match(indexSrc, /ui:\/\/stockroom\/task-status\.html/);
  assert.doesNotMatch(indexSrc, /window\.openai/);
});
