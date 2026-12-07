import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { createAuthOptions } from "./auth-options";

export const publicBaseUrl =
  env.BETTER_AUTH_URL?.replace(/\/$/, "");

if (!publicBaseUrl) {
  throw new Error("BETTER_AUTH_URL must be set to this Worker's public origin.");
}

export const mcpResource = `${publicBaseUrl}/mcp`;

export const auth = betterAuth(
  createAuthOptions({
    database: env.DB,
    baseURL: publicBaseUrl,
    secret: env.BETTER_AUTH_SECRET,
  }),
);
