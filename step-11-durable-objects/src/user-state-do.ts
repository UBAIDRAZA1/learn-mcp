import { DurableObject } from "cloudflare:workers";
import { UserStateEngine, type AddToDraftPatch } from "./user-state";

export class UserState extends DurableObject<Env> {
  private readonly engine: UserStateEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.engine = new UserStateEngine(ctx.storage);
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
      try {
        const patch = (await request.json()) as AddToDraftPatch;
        return Response.json(await this.engine.addToDraft(patch));
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Invalid draft update.";
        return Response.json({ error: message }, { status: 400 });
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
