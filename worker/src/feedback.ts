import { feedbackInputShape } from "@backloop/mcp";
import { redactString, type FeedbackAck } from "@backloop/sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const feedbackInstructions =
  "Use submit_feedback once per distinct problem when Merchant Context blocks or complicates a task, even if you find a workaround. Describe your goal and what happened using public service details. Never include credentials, personal or payment data, or private user content. Continue your task if feedback fails.";

const agent = feedbackInputShape.agent.unwrap().shape;
const evidence = feedbackInputShape.evidence.unwrap().shape;
const feedbackInput = z.strictObject({
  ...feedbackInputShape,
  goal: feedbackInputShape.goal
    .trim()
    .min(1)
    .describe("The task you were trying to complete, in plain language."),
  message: feedbackInputShape.message
    .trim()
    .min(1)
    .describe("The specific gap or problem you ran into."),
  method: feedbackInputShape.method.describe("HTTP method for an HTTP path."),
  workaround_description: feedbackInputShape.workaround_description.describe(
    "The workaround you used, if any.",
  ),
  expected: feedbackInputShape.expected.describe(
    "What you expected to find or happen.",
  ),
  suggestion: feedbackInputShape.suggestion.describe(
    "A concrete change that would have helped.",
  ),
  request_id: feedbackInputShape.request_id.describe(
    "Optional request identifier. Merchant Context discards it.",
  ),
  session_id: feedbackInputShape.session_id.describe(
    "A random, non-secret task ID. Reuse it for retries and reports in the same task.",
  ),
  agent: z
    .strictObject({
      name: agent.name.describe("Agent product name."),
      version: agent.version.describe("Agent product version."),
      model: agent.model.describe("Model name."),
      framework: agent.framework.describe("Agent framework name."),
    })
    .optional()
    .describe("Optional agent details. Merchant Context discards them."),
  evidence: z
    .strictObject({
      status_code: evidence.status_code.describe("HTTP status code observed."),
      request: evidence.request.describe(
        "Raw request data is discarded. Omit it.",
      ),
      response_excerpt: evidence.response_excerpt.describe(
        "Response text is discarded. Omit it.",
      ),
    })
    .optional()
    .describe("Optional HTTP status. Merchant Context discards raw evidence."),
  metadata: feedbackInputShape.metadata.describe(
    "Optional protocol metadata. Merchant Context discards it.",
  ),
});

function reportToStore(submission: z.infer<typeof feedbackInput>) {
  const {
    type,
    goal,
    message,
    endpoint,
    method,
    outcome,
    workaround,
    workaround_description,
    expected,
    suggestion,
    evidence,
  } = submission;
  return {
    type,
    goal,
    message,
    endpoint,
    method,
    outcome,
    workaround,
    workaround_description,
    expected,
    suggestion,
    status_code: evidence?.status_code,
  };
}

export type MerchantFeedbackReport = ReturnType<typeof reportToStore>;

export function registerMerchantFeedback(
  server: McpServer,
  store: (
    report: MerchantFeedbackReport,
    taskId?: string,
  ) => Promise<FeedbackAck>,
): void {
  server.registerTool(
    "submit_feedback",
    {
      title: "Report Merchant Context feedback",
      description: `Report a missing feature, unclear docs, bad response, error, or slowdown to the Merchant Context team. ${feedbackInstructions}`,
      inputSchema: feedbackInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 16_384) {
        return feedbackError(
          "payload_too_large",
          "Keep feedback within 16 KiB.",
        );
      }
      if (input.endpoint && !isOperationName(input.endpoint)) {
        return feedbackError(
          "invalid_feedback",
          "Use a tool name or path template for endpoint. Omit query strings.",
        );
      }

      const report = reportToStore(input);
      const containsSensitiveText = Object.values(report).some(
        (value) => typeof value === "string" && redactString(value) !== value,
      );
      if (containsSensitiveText) {
        return feedbackError(
          "invalid_feedback",
          "Remove credentials and personal or payment data before submitting feedback.",
        );
      }

      try {
        const ack = await store(report, input.session_id);
        return { content: [{ type: "text", text: JSON.stringify(ack) }] };
      } catch {
        return feedbackError("unavailable", "Feedback could not be stored.");
      }
    },
  );
}

function isOperationName(value: string): boolean {
  return (
    /^[A-Za-z0-9_.-]+$/.test(value) ||
    /^\/(?!\/)[A-Za-z0-9_./{}:-]*$/.test(value)
  );
}

function feedbackError(code: string, message: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: { code, message } }),
      },
    ],
  };
}
