import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { createTenantRouter } from "./db";
import { runWithSpan } from "./observability";
import {
  runSalesReportWorkflow,
  type GenerateSalesReportParams,
} from "./reports";

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  GenerateSalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<GenerateSalesReportParams>>,
    step: WorkflowStep,
  ) {
    return runWithSpan(
      {
        spanName: "workflow.sales_report",
        requestId: event.payload.envelope?.requestId,
        orgId: event.payload.envelope?.orgId,
        attributes: {
          reportId: event.payload.reportId,
          reportYear: event.payload.reportYear,
        },
      },
      () =>
        runSalesReportWorkflow({
          params: event.payload,
          step: {
            do: ((name: string, configOrFn: unknown, maybeFn?: unknown) =>
              typeof configOrFn === "function"
                ? step.do(name, configOrFn as () => Promise<never>)
                : step.do(
                    name,
                    configOrFn as never,
                    maybeFn as () => Promise<never>,
                  )) as Parameters<typeof runSalesReportWorkflow>[0]["step"]["do"],
            sleep: (name, duration) =>
              step.sleep(name, duration as never),
            waitForEvent: ((name, options) =>
              step.waitForEvent(name, options as never)) as Parameters<
              typeof runSalesReportWorkflow
            >[0]["step"]["waitForEvent"],
          },
          d1: this.env.DB,
          tenantRouter: createTenantRouter(this.env),
        }),
    );
  }
}
