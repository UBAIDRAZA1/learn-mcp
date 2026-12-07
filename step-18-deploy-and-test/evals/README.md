# Stockroom Step 17 Evals (30 Prompts)

This folder contains Stockroom's 30-prompt tool-and-widget selection benchmark (`evals/prompts.json`), structural verification output (`evals/results.json`), and manual client verification checklist across **claude.ai**, **Claude Desktop**, and **ChatGPT**.

## Running Evals

- **Structural & manifest validation (offline / CI):**
  ```bash
  npm run evals -- --validate-only
  ```
- **Automated Claude API MCP connector run:**
  Add `ANTHROPIC_API_KEY=...` (and `EVAL_AUTH_TOKEN=...` for OAuth bearer auth) to `.dev.vars`, then run:
  ```bash
  npm run evals
  ```
- **Retrieval benchmark (10 answerable + 2 abstention prompts):**
  ```bash
  npm run eval:retrieval
  ```

## Prompt Coverage Summary (`evals/prompts.json`)

- `30` realistic prompts from `sales_manager` and `sales_staff` personas
- Covers all `4` React MCP Apps widgets:
  - `ui://stockroom/orders-table.html` (`list_orders`)
  - `ui://stockroom/sales-chart.html` (`get_sales_summary`)
  - `ui://stockroom/order-form.html` (`open_order_form`)
  - `ui://stockroom/task-status.html` (`start_sales_report`, `get_report_status`)
- Covers read, draft, write, confirmed destructive (`cancel_order`, `clear_draft`, `cancel_sales_report`), semantic search (`find_products`, `search_sales_policy`), bulk import queue, durable workflows & approvals, events, company admin, and security audit tools.

## Client Results Matrix

| Eval ID | Prompt Persona | Expected Tool | Expected Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| `eval-01` | sales_staff | `list_orders` | `orders-table` | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-02` | sales_manager | `list_orders` | `orders-table` | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-03` | sales_manager | `get_sales_summary` | `sales-chart` | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-06` | sales_staff | `open_order_form` | `order-form` | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-07` | sales_staff | `find_products` | — | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-08` | sales_staff | `search_sales_policy` | — | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-13` | sales_staff | `add_to_draft` | — | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-18` | sales_manager | `cancel_order` | — | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-21` | sales_manager | `start_sales_report` | `task-status` | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-25` | sales_manager | `subscribe_events` | — | Pending manual pass | Pending manual pass | Pending manual pass |
| `eval-30` | sales_manager | `list_audit_logs` | — | Pending manual pass | Pending manual pass | Pending manual pass |

> Complete all 30 prompts or update the client columns above after running the live manual pass in `claude.ai`, `Claude Desktop`, and `ChatGPT`.
