import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { RecoverableToolError } from "./inventory-queries.ts";
import { InventoryStateEngine } from "./inventory-state";

export class InventoryState extends DurableObject<Env> {
  private readonly engine: InventoryStateEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.engine = new InventoryStateEngine(ctx.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/rate-limit/consume" && request.method === "POST") {
      return Response.json(await this.engine.consumeWriteLimit());
    }
    if (url.pathname === "/draft" && request.method === "GET") {
      return Response.json(await this.engine.getDraft());
    }
    if (url.pathname === "/draft/add" && request.method === "POST") {
      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
      }
      const parsed = z.object({
        supplierId: z.string().trim().min(1).max(100),
        supplierName: z.string().trim().min(1).max(120),
        item: z.object({
          productId: z.string().trim().min(1).max(100),
          sku: z.string().trim().min(1).max(100),
          name: z.string().trim().min(1).max(120),
          unitCost: z.number().finite().min(0).max(1_000_000),
          quantity: z.number().int().min(1).max(5000),
        }),
      }).safeParse(rawBody);
      if (!parsed.success) {
        return Response.json({ error: "Invalid purchase-order draft item." }, { status: 400 });
      }
      try {
        return Response.json(await this.engine.addToDraft(parsed.data));
      } catch (error) {
        if (error instanceof RecoverableToolError) {
          return Response.json({ error: error.message }, { status: 409 });
        }
        console.error("Inventory draft update failed", {
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
        return Response.json({ error: "Unable to update the draft." }, { status: 500 });
      }
    }
    if (url.pathname === "/draft/clear" && request.method === "POST") {
      return Response.json(await this.engine.clearDraft());
    }
    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.engine.handleAlarm();
  }
}
