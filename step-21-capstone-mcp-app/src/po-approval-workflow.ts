import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { createTenantRouter } from "./db";
import { runWithSpan } from "./observability";
import {
  ensureTenantsTable,
  type D1DatabaseLike,
  type TenantEnvelope,
} from "./tenant";

export interface PoWorkflowParams {
  envelope: TenantEnvelope;
  poId: string;
}

export async function runPoApprovalWorkflow(options: {
  params: PoWorkflowParams;
  step: Pick<WorkflowStep, "do" | "waitForEvent">;
  d1: D1DatabaseLike;
  tenantRouter: ReturnType<typeof createTenantRouter>;
}) {
  const { envelope, poId } = options.params;

  const approvedEvent = await options.step.waitForEvent<{
    approverUserId: string;
  }>("wait-for-manager-approval", {
    type: "po-approved",
    timeout: "7 days",
  });

  // Authority at run time: re-verify approver is STILL an active admin in D1.
  const verification = await options.step.do("verify-approver-authority", async () => {
    const member = await options.d1
      .prepare(
        `SELECT role FROM member WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`,
      )
      .bind(approvedEvent.payload.approverUserId, envelope.orgId)
      .first<{ role: string }>();

    const allowed = Boolean(member && member.role === "admin");
    await ensureTenantsTable(options.d1);
    const tenantRow = await options.d1
      .prepare(
        `SELECT tier, database_binding
         FROM tenants
         WHERE org_id = ?
         LIMIT 1`,
      )
      .bind(envelope.orgId)
      .first<{ tier: string; database_binding: string }>();
    const tier = tenantRow?.tier === "enterprise" ? "enterprise" : "shared";
    const runner = options.tenantRouter({
      orgId: envelope.orgId,
      userId: envelope.userId,
      role: "member",
      tier,
      databaseBinding:
        tenantRow?.database_binding ??
        (tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE"),
    });

    await runner((tx) =>
      tx.query(
        `UPDATE public.inv_purchase_orders
         SET status = $3, updated_at = now()
         WHERE org_id = $1 AND po_id = $2 AND status IN ('pending_approval', 'approved')`,
        [envelope.orgId, poId, allowed ? "ordered" : "refused"],
      ),
    );
    return { allowed };
  });

  if (!verification.allowed) {
    return { poId, status: "refused" as const };
  }

  return { poId, status: "ordered" as const };
}

export class GeneratePoApprovalWorkflow extends WorkflowEntrypoint<
  Env,
  PoWorkflowParams
> {
  async run(event: Readonly<WorkflowEvent<PoWorkflowParams>>, step: WorkflowStep) {
    return runWithSpan(
      {
        spanName: "workflow.po_approval",
        requestId: event.payload.envelope.requestId,
        orgId: event.payload.envelope.orgId,
        attributes: { poId: event.payload.poId },
      },
      () =>
        runPoApprovalWorkflow({
          params: event.payload,
          step,
          d1: this.env.DB,
          tenantRouter: createTenantRouter(this.env),
        }),
    );
  }
}
