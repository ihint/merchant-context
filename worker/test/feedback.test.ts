import type { FeedbackAck } from "@backloop/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  registerMerchantFeedback,
  type MerchantFeedbackReport,
} from "../src/feedback";

const baseReport = {
  type: "missing_capability",
  goal: "Compare two offers",
  message: "The offer had no renewal price.",
};
const ack = {
  id: "fb_test",
  status: "accepted",
  received_at: "2026-11-30T16:00:00.000Z",
} satisfies FeedbackAck;

describe("submit_feedback", () => {
  const store =
    vi.fn<
      (report: MerchantFeedbackReport, taskId?: string) => Promise<FeedbackAck>
    >();
  let client: Client;
  let server: McpServer;

  beforeEach(async () => {
    store.mockReset().mockResolvedValue(ack);
    client = new Client({ name: "feedback-test", version: "1" });
    server = new McpServer({ name: "feedback-test", version: "1" });
    registerMerchantFeedback(server, store);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it("stores the report summary and discards raw evidence and identity", async () => {
    const result = await client.callTool({
      name: "submit_feedback",
      arguments: {
        ...baseReport,
        endpoint: "compare_offers",
        request_id: "sample-request",
        session_id: "sample-task",
        agent: { name: "sample-agent" },
        evidence: {
          status_code: 200,
          request: { value: "sample-raw-request" },
          response_excerpt: "sample-raw-response",
        },
        metadata: { sample: true },
      },
    });

    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(ack) },
    ]);
    expect(store).toHaveBeenCalledExactlyOnceWith(
      { ...baseReport, endpoint: "compare_offers", status_code: 200 },
      "sample-task",
    );
  });

  it.each([
    { type: "unknown_type" },
    { unexpected: true },
    { goal: "   " },
    { endpoint: "/offers?private=value" },
    { message: "The body contained sample@example.invalid" },
    { metadata: { extra: "x".repeat(16_384) } },
  ])("rejects invalid feedback without writing it", async (invalid) => {
    const result = await client.callTool({
      name: "submit_feedback",
      arguments: { ...baseReport, ...invalid },
    });

    expect(result.isError).toBe(true);
    expect(store).not.toHaveBeenCalled();
  });

  it("returns a generic error when storage fails", async () => {
    store.mockRejectedValueOnce(new Error("sample database internals"));
    const result = await client.callTool({
      name: "submit_feedback",
      arguments: baseReport,
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code: "unavailable",
            message: "Feedback could not be stored.",
          },
        }),
      },
    ]);
  });
});
