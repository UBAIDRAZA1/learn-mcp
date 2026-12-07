import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { loadEnvVar } from "./load-env.mjs";
import {
  EMBEDDING_MODEL,
  assertValidEmbeddings,
  deterministicTestEmbed,
  splitDocumentIntoPassages,
  toPgVectorLiteral,
} from "../src/embeddings.ts";

const { Pool } = pg;

const SHARED_ORG_ID = "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
const ENTERPRISE_ORG_ID = "ccee3054-93dc-40d8-9a34-0ef5d028189e";

const PRODUCT_DESCRIPTIONS = {
  "SKU-POS-01":
    "Wireless POS Terminal with dual-band Wi-Fi, built-in receipt printer, EMV chip reader, and all-day countertop or mobile checkout battery.",
  "SKU-SCN-02":
    "Omnidirectional 2D Barcode Scanner for rapid retail checkout, warehouse receiving, and damaged label scanning over USB or Bluetooth.",
  "SKU-PRN-01":
    "High-speed direct Thermal Label Printer for 4x6 shipping labels, warehouse bin barcodes, and high-volume fulfillment desks without ink.",
  "SKU-LBL-02":
    "Shipping Label Roll (1000pk) of weather-resistant direct-thermal adhesive labels compatible with desktop thermal printers.",
  "SKU-PKG-01":
    "Heavy-Duty Corrugated Boxes (50pk) double-walled cardboard shipping cartons engineered to protect fragile stock in transit.",
  "SKU-PKG-02":
    "Tamper-Evident Packing Tape (24pk) security carton-sealing tape that leaves a visible pattern if opened during delivery.",
  "SKU-CLD-01":
    "Insulated Thermal Tote engineered for cold-chain delivery, keeping vaccines, pharmaceuticals, and chilled food cold at controlled temperature.",
};

export async function createCliEmbedder() {
  const forceTest =
    process.argv.includes("--test-embedder") ||
    (await loadEnvVar("USE_TEST_EMBEDDER")) === "true";
  const accountId = await loadEnvVar("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = await loadEnvVar("CLOUDFLARE_API_TOKEN");
  const migrationSecret = await loadEnvVar("MIGRATION_SECRET");
  const workerEmbedUrl =
    (await loadEnvVar("EMBED_WORKER_URL")) ||
    "https://learn-mcp-step-15.ubaid-raza.workers.dev/ai/embed";

  if (!forceTest && accountId && apiToken) {
    console.log(`Embedding with Cloudflare Workers AI ${EMBEDDING_MODEL} (REST API)...`);
    return async (texts) => {
      if (texts.length === 0) return [];
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: texts }),
        },
      );
      const payload = await response.json();
      if (!response.ok || !payload?.success) {
        throw new Error(
          `Workers AI embedding failed (${response.status}): ${JSON.stringify(payload?.errors ?? payload)}`,
        );
      }
      return assertValidEmbeddings(payload.result?.data, texts.length);
    };
  }

  if (!forceTest && migrationSecret) {
    console.log(`Embedding with Cloudflare Workers AI ${EMBEDDING_MODEL} via ${workerEmbedUrl}...`);
    return async (texts) => {
      if (texts.length === 0) return [];
      const response = await fetch(workerEmbedUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-migration-secret": migrationSecret,
        },
        body: JSON.stringify({ texts }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.data) {
        throw new Error(
          `Worker /ai/embed failed (${response.status}). Deploy Step 8 Worker first or pass --test-embedder.`,
        );
      }
      return assertValidEmbeddings(payload.data, texts.length);
    };
  }

  console.log("Using deterministic test embedder (1,024 dims).");
  return async (texts) =>
    assertValidEmbeddings(
      texts.map((t) => deterministicTestEmbed(t)),
      texts.length,
    );
}

async function embedCompanyData(label, connectionString, orgId, policyDir, embed) {
  const pool = new Pool({ connectionString });
  try {
    const files = (await readdir(policyDir))
      .filter((name) => name.endsWith(".md"))
      .sort();

    let totalPassages = 0;
    for (const filename of files) {
      const raw = await readFile(new URL(filename, policyDir), "utf8");
      const firstLine = raw.split(/\r?\n/)[0] ?? filename;
      const title = firstLine.replace(/^#\s*/, "").trim() || filename;
      const passages = splitDocumentIntoPassages(raw);
      const vectors = await embed(passages.map((p) => p.content));

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
           VALUES ($1, $2, $3, 1, now())
           ON CONFLICT (org_id, document_id) DO UPDATE SET
             title = EXCLUDED.title,
             updated_at = now()`,
          [orgId, filename, title],
        );
        await client.query(
          `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
          [orgId, filename],
        );
        for (let i = 0; i < passages.length; i += 1) {
          const p = passages[i];
          await client.query(
            `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
             VALUES ($1, $2, $3, $4, $5::vector)`,
            [orgId, filename, p.line, p.content, toPgVectorLiteral(vectors[i])],
          );
        }
        await client.query("COMMIT");
        totalPassages += passages.length;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    const skus = Object.keys(PRODUCT_DESCRIPTIONS);
    const descriptions = skus.map((sku) => PRODUCT_DESCRIPTIONS[sku]);
    const prodVectors = await embed(descriptions);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      for (let i = 0; i < skus.length; i += 1) {
        await client.query(
          `UPDATE public.products
           SET description = $3,
               description_embedding = $4::vector
           WHERE org_id = $1 AND sku = $2`,
          [orgId, skus[i], descriptions[i], toPgVectorLiteral(prodVectors[i])],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    console.log(
      `[${label}] Embedded ${files.length} policy doc(s) (${totalPassages} passages) and ${skus.length} product(s) for org=${orgId}.`,
    );
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("embed.mjs")) {
  const embed = await createCliEmbedder();
  const sharedUrl =
    (await loadEnvVar("CONNECTOR_DATABASE_URL")) ||
    (await loadEnvVar("DATABASE_URL"));
  if (!sharedUrl) {
    throw new Error("Set CONNECTOR_DATABASE_URL or DATABASE_URL in .dev.vars.");
  }

  await embedCompanyData(
    "shared",
    sharedUrl,
    SHARED_ORG_ID,
    new URL("../policies/shared/", import.meta.url),
    embed,
  );

  const enterpriseUrl =
    (await loadEnvVar("ENTERPRISE_CONNECTOR_DATABASE_URL")) ||
    (await loadEnvVar("ENTERPRISE_DATABASE_URL"));
  if (enterpriseUrl && !enterpriseUrl.includes("ep-enterprise.us-east-2")) {
    await embedCompanyData(
      "enterprise",
      enterpriseUrl,
      ENTERPRISE_ORG_ID,
      new URL("../policies/enterprise/", import.meta.url),
      embed,
    );
  }
}
