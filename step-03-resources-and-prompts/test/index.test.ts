import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { mcpHandler } from "../src/index";

const endpoint = "https://example.com/mcp";
const requestMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "step-03-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const testNoteSchema = z.object({
  id: z.string().uuid(),
  content: z.string().min(1).max(2000),
  createdAt: z.iso.datetime(),
});

const listNotesResultSchema = z.object({
  notes: z.array(testNoteSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
});

type TestNote = z.infer<typeof testNoteSchema>;

let requestId = 0;

function callMcpRequest(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const id = ++requestId;
  return exports.default.fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": method,
      ...(typeof params.name === "string"
        ? { "mcp-name": params.name }
        : typeof params.uri === "string"
          ? { "mcp-name": params.uri }
          : {}),
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: requestMetadata,
      },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
}

function callTool(name: string, arguments_: Record<string, unknown> = {}) {
  return callMcpRequest("tools/call", { name, arguments: arguments_ });
}

async function expectSuccessfulCall(response: Response) {
  const body = await response.clone().text();
  if (response.status !== 200) {
    throw new Error(`Expected HTTP 200, received ${response.status}: ${body}`);
  }
  return response.json<{
    result: {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
  }>();
}

function getReturnedNote(
  result: Awaited<ReturnType<typeof expectSuccessfulCall>>["result"],
): TestNote {
  return testNoteSchema.parse(result.structuredContent?.note);
}

function expectNotesInText(text: string | undefined, notes: TestNote[]) {
  expect(text).toBeDefined();
  for (const note of notes) {
    expect(text).toContain(note.id);
    expect(text).toContain(note.content);
    expect(text).toContain(note.createdAt);
  }
}

async function clearNotesNamespace() {
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({
      prefix: "note:",
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    await Promise.all(page.keys.map(({ name }) => env.NOTES.delete(name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
}

describe("Step 03 notes tools and resources", () => {
  beforeEach(async () => {
    await clearNotesNamespace();
  });

  it("creates and retrieves a note with structured and readable output", async () => {
    const created = await expectSuccessfulCall(
      await callTool("create_note", {
        content: "Called Ali at Karachi Foods; send a price list Friday.",
      }),
    );
    const note = getReturnedNote(created.result);

    expect(note.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(note.content).toBe(
      "Called Ali at Karachi Foods; send a price list Friday.",
    );
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false);
    expect(created.result.content[0]?.text).toContain(note.id);

    const fetched = await expectSuccessfulCall(
      await callTool("get_note", { id: note.id }),
    );
    expect(fetched.result.structuredContent?.note).toEqual(note);
    expect(fetched.result.content[0]?.text).toContain(note.content);
  });

  it("lists notes with a bounded page and a continuation cursor", async () => {
    const createdNotes = await Promise.all(
      ["First follow-up", "Second follow-up", "Third follow-up"].map(
        async (content) =>
          expectSuccessfulCall(
            await callTool("create_note", { content }),
          ),
      ),
    );
    const expectedIds = new Set(
      createdNotes.map((response) => {
        return getReturnedNote(response.result).id;
      }),
    );

    const firstPage = await expectSuccessfulCall(
      await callTool("list_notes", { limit: 2 }),
    );
    const firstResult = listNotesResultSchema.parse(
      firstPage.result.structuredContent,
    );
    expect(firstResult.notes).toHaveLength(2);
    expect(firstResult.hasMore).toBe(true);
    expect(firstResult.nextCursor).toBeTruthy();
    expect(firstResult.notes.every((note) => expectedIds.has(note.id))).toBe(
      true,
    );
    expectNotesInText(firstPage.result.content[0]?.text, firstResult.notes);
    expect(firstPage.result.content[0]?.text).toContain(
      "Use the next-page cursor",
    );

    const secondPage = await expectSuccessfulCall(
      await callTool("list_notes", {
        limit: 2,
        cursor: firstResult.nextCursor,
      }),
    );
    const secondResult = listNotesResultSchema.parse(
      secondPage.result.structuredContent,
    );
    expect(secondResult.notes).toHaveLength(1);
    expect(secondResult.hasMore).toBe(false);
    expect(secondResult.notes.every((note) => expectedIds.has(note.id))).toBe(
      true,
    );
    expectNotesInText(secondPage.result.content[0]?.text, secondResult.notes);
    expect(secondPage.result.content[0]?.text).toContain(
      "There are no more pages.",
    );
  });

  it("lists notes as resources and reads each note's text", async () => {
    const created = await expectSuccessfulCall(
      await callTool("create_note", {
        content: "Attach this note to the account conversation.",
      }),
    );
    const note = getReturnedNote(created.result);
    const noteUri = `note://${note.id}`;

    const listedResponse = await callMcpRequest("resources/list", {});
    if (listedResponse.status !== 200) {
      throw new Error(
        `Expected HTTP 200 from resources/list, received ${listedResponse.status}: ${await listedResponse.clone().text()}`,
      );
    }
    const listed = await listedResponse.json<{
      result: {
        resources: Array<{
          uri: string;
          name: string;
          mimeType?: string;
        }>;
      };
    }>();
    const resource = listed.result.resources.find(
      (candidate) => candidate.uri === noteUri,
    );
    expect(resource).toMatchObject({
      uri: noteUri,
      name: `Stockroom note ${note.id}`,
      mimeType: "text/plain",
    });

    const templatesResponse = await callMcpRequest(
      "resources/templates/list",
      {},
    );
    if (templatesResponse.status !== 200) {
      throw new Error(
        `Expected HTTP 200 from resources/templates/list, received ${templatesResponse.status}: ${await templatesResponse.clone().text()}`,
      );
    }
    const templates = await templatesResponse.json<{
      result: {
        resourceTemplates: Array<{ uriTemplate: string }>;
      };
    }>();
    expect(templates.result.resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}" }),
    );

    const readResponse = await callMcpRequest("resources/read", {
      uri: noteUri,
    });
    if (readResponse.status !== 200) {
      throw new Error(
        `Expected HTTP 200 from resources/read, received ${readResponse.status}: ${await readResponse.clone().text()}`,
      );
    }
    const read = await readResponse.json<{
      result: {
        contents: Array<{ uri: string; text?: string; mimeType?: string }>;
      };
    }>();
    expect(read.result.contents).toContainEqual({
      uri: noteUri,
      text: note.content,
      mimeType: "text/plain",
    });
  });

  it("discovers summarize_notes with an optional tag argument", async () => {
    const response = await callMcpRequest("prompts/list", {});
    expect(response.status).toBe(200);
    const body = await response.json<{
      result: {
        prompts: Array<{
          name: string;
          description?: string;
          arguments?: Array<{ name: string; required?: boolean }>;
        }>;
      };
    }>();
    const prompt = body.result.prompts.find(
      (candidate) => candidate.name === "summarize_notes",
    );

    expect(prompt?.description).toContain("account notes");
    expect(prompt?.arguments).toContainEqual({
      name: "tag",
      description: "Optional tag to match against note content.",
      required: false,
    });
  });

  it("builds a tagged notes summary prompt using tools and resources", async () => {
    const response = await callMcpRequest("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "follow-up" },
    });
    expect(response.status).toBe(200);
    const body = await response.json<{
      result: {
        messages: Array<{
          role: string;
          content: { type: string; text?: string };
        }>;
      };
    }>();
    const text = body.result.messages[0]?.content.text;

    expect(body.result.messages[0]?.role).toBe("user");
    expect(text).toContain('"follow-up"');
    expect(text).toContain("Focus only on notes matching this tag");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
  });

  it("builds an untagged prompt that requests a summary of all notes", async () => {
    const response = await callMcpRequest("prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    expect(response.status).toBe(200);
    const body = await response.json<{
      result: {
        messages: Array<{ content: { type: string; text?: string } }>;
      };
    }>();
    const text = body.result.messages[0]?.content.text;

    expect(text).toContain("summarize all available notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
  });

  it("notifies the handler when notes are created or deleted", async () => {
    const resourcesChanged = vi.spyOn(
      mcpHandler.notify,
      "resourcesChanged",
    );
    try {
      const created = await expectSuccessfulCall(
        await callTool("create_note", { content: "Notify after creation." }),
      );
      const note = getReturnedNote(created.result);
      await expectSuccessfulCall(await callTool("delete_note", { id: note.id }));
      expect(resourcesChanged).toHaveBeenCalledTimes(2);
    } finally {
      resourcesChanged.mockRestore();
    }
  });

  it("reports missing notes with a recovery hint", async () => {
    const missingId = crypto.randomUUID();

    const fetched = await expectSuccessfulCall(
      await callTool("get_note", { id: missingId }),
    );
    expect(fetched.result.isError).toBe(true);
    expect(fetched.result.content[0]?.text).toContain("list_notes");

    const deleted = await expectSuccessfulCall(
      await callTool("delete_note", { id: missingId }),
    );
    expect(deleted.result.isError).toBe(true);
    expect(deleted.result.content[0]?.text).toContain("nothing was deleted");
  });

  it("deletes only the requested note", async () => {
    const first = await expectSuccessfulCall(
      await callTool("create_note", { content: "Keep this note." }),
    );
    const second = await expectSuccessfulCall(
      await callTool("create_note", { content: "Delete this note." }),
    );
    const firstNote = first.result.structuredContent?.note as { id: string };
    const secondNote = second.result.structuredContent?.note as { id: string };

    const deleted = await expectSuccessfulCall(
      await callTool("delete_note", { id: secondNote.id }),
    );
    expect(deleted.result.structuredContent).toEqual({
      id: secondNote.id,
      deleted: true,
    });

    const stillThere = await expectSuccessfulCall(
      await callTool("get_note", { id: firstNote.id }),
    );
    expect(stillThere.result.isError).not.toBe(true);

    const gone = await expectSuccessfulCall(
      await callTool("get_note", { id: secondNote.id }),
    );
    expect(gone.result.isError).toBe(true);
  });

  it("rejects invalid note content, IDs, and page limits", async () => {
    const invalidCalls = [
      {
        response: callTool("create_note", { content: "   " }),
        expectedText: "content",
      },
      {
        response: callTool("create_note", { content: "x".repeat(2001) }),
        expectedText: "content",
      },
      {
        response: callTool("get_note", { id: "not-a-uuid" }),
        expectedText: "id",
      },
      {
        response: callTool("delete_note", { id: "not-a-uuid" }),
        expectedText: "id",
      },
      {
        response: callTool("list_notes", { limit: 101 }),
        expectedText: "limit",
      },
    ];

    for (const { response: pendingResponse, expectedText } of invalidCalls) {
      const response = await pendingResponse;
      expect(response.status).toBe(200);
      const body = await response.json<{
        result: {
          isError?: boolean;
          content: Array<{ text?: string }>;
        };
      }>();

      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toContain(expectedText);
    }
  });

  it("keeps 20 concurrent note creations isolated and uniquely identified", async () => {
    const contents = Array.from(
      { length: 20 },
      (_, index) => `Concurrent account note ${index}`,
    );
    const responses = await Promise.all(
      contents.map((content) => callTool("create_note", { content })),
    );
    const results = await Promise.all(
      responses.map(expectSuccessfulCall),
    );
    const notes = results.map((response) => {
      expect(response.result.isError).not.toBe(true);
      return getReturnedNote(response.result);
    });

    expect(new Set(notes.map((note) => note.id)).size).toBe(20);
    notes.forEach((note, index) => {
      expect(note.content).toBe(contents[index]);
    });

    const retrieved = await Promise.all(
      notes.map(async (note) => {
        const result = await expectSuccessfulCall(
          await callTool("get_note", { id: note.id }),
        );
        return getReturnedNote(result.result);
      }),
    );
    retrieved.forEach((note, index) => {
      expect(note.id).toBe(notes[index].id);
      expect(note.content).toBe(contents[index]);
    });
  });
});
