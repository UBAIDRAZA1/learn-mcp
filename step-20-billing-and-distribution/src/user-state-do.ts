import { DurableObject } from "cloudflare:workers";
import {
  UserStateEngine,
  type AddToDraftPatch,
  type EventSubscriptionState,
  type StoredDeliveredEvent,
} from "./user-state";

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

    if (url.pathname === "/events/subscription" && request.method === "GET") {
      return Response.json({
        subscription: await this.engine.getEventSubscription(),
      });
    }

    if (url.pathname === "/events/subscription" && request.method === "POST") {
      try {
        const patch = (await request.json()) as Omit<
          EventSubscriptionState,
          "updatedAt"
        >;
        return Response.json(await this.engine.setEventSubscription(patch));
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Invalid event subscription payload.";
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (url.pathname === "/events/deliver" && request.method === "POST") {
      try {
        const event = (await request.json()) as Omit<
          StoredDeliveredEvent,
          "deliveredAt"
        >;
        return Response.json(await this.engine.deliverEvent(event));
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Invalid event delivery payload.";
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (url.pathname === "/events/inbox" && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "20");
      const after = url.searchParams.get("after") ?? undefined;
      return Response.json({
        events: await this.engine.listDeliveredEvents(
          Number.isFinite(limit) ? limit : 20,
          after,
        ),
      });
    }

    if (url.pathname === "/events/threshold/check" && request.method === "POST") {
      const body = (await request.json()) as { month: string; threshold: number };
      return Response.json(
        await this.engine.checkAndClaimThreshold(body.month, body.threshold),
      );
    }

    if (url.pathname === "/billing/usage" && request.method === "GET") {
      const monthKey = url.searchParams.get("monthKey") ?? "";
      return Response.json(await this.engine.getCompanyUsage(monthKey));
    }

    if (url.pathname === "/billing/usage/consume" && request.method === "POST") {
      const body = (await request.json()) as {
        monthKey: string;
        limit: number;
        weight?: number;
      };
      return Response.json(await this.engine.consumeCompanyUsage(body));
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.engine.handleAlarm();
  }
}
