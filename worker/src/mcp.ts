import { createFacilitatorConfig } from "@coinbase/x402";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withX402, type FacilitatorConfig } from "agents/x402";
import { z } from "zod";

import {
  compactComparison,
  compactPreflight,
  compactResolution,
  compactSearch,
  type Detail,
} from "./compact";
import { feedbackInstructions, registerMerchantFeedback } from "./feedback";
import { inspectMerchant } from "./inspect";
import type { MerchantService } from "./service";

const merchantUrl = z.string().url().describe("Public HTTPS merchant URL");
const clientIdSchema = z
  .string()
  .min(3)
  .max(128)
  .optional()
  .describe("Stable, non-secret identifier for the calling client");
const itemOrService = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .describe("Text to find in the offer name or description, such as 'tea'");
const offerTiming = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Text to find in the offer's stated timing, such as 'same day'");
const maximumPriceAmount = z
  .number()
  .nonnegative()
  .optional()
  .describe(
    "Maximum listed offer price in currency units, such as 25.50. Supply maximum_price_currency too.",
  );
const maximumPriceCurrency = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .optional()
  .describe(
    "Three uppercase currency letters, such as USD. Supply maximum_price_amount too.",
  );
const actionType = z
  .enum(["learn_more", "contact", "request_quote", "book", "checkout"])
  .optional()
  .describe("Kind of merchant action to look for, such as 'request_quote'");
const allowedAuthority = z
  .array(z.enum(["navigate", "prepare", "submit"]))
  .optional()
  .describe("User-granted permission levels to allow, such as ['navigate']");
const humanConfirmationAvailable = z
  .boolean()
  .optional()
  .describe(
    "Whether you can ask the human to confirm an action. Pass false if you cannot.",
  );

export interface PaymentConfig {
  facilitator?: FacilitatorConfig;
  network: "base" | "base-sepolia";
  recipient: `0x${string}`;
}

export interface PaymentEnv {
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  X402_NETWORK?: string;
  X402_RECIPIENT?: string;
}

export interface PaymentObservation {
  agentHash: string;
  merchantOrigin: string;
  network: string;
  payerHash: string;
  paymentHash: string;
  observedAt: string;
}

export type PaymentObserver = (
  observation: PaymentObservation,
) => Promise<void>;

export function paymentConfigFromEnv(env: PaymentEnv): PaymentConfig {
  const recipient = env.X402_RECIPIENT;

  if (
    recipient === undefined ||
    !/^0x[0-9a-fA-F]{40}$/.test(recipient) ||
    /^0x0{40}$/.test(recipient)
  ) {
    throw new Error("X402_RECIPIENT must be a 20-byte EVM address");
  }

  const network = env.X402_NETWORK;

  if (network !== "base" && network !== "base-sepolia") {
    throw new Error("X402_NETWORK must be base or base-sepolia");
  }

  if (network === "base") {
    const apiKeyId = env.CDP_API_KEY_ID;
    const apiKeySecret = env.CDP_API_KEY_SECRET;

    if (!apiKeyId || !apiKeySecret) {
      throw new Error("CDP facilitator credentials are required for Base");
    }

    return {
      facilitator: createFacilitatorConfig(apiKeyId, apiKeySecret),
      network,
      recipient: recipient as `0x${string}`,
    };
  }

  return { network, recipient: recipient as `0x${string}` };
}

export async function buildPaymentObservation(
  token: string,
  context: { agentId: string; merchantOrigin: string },
): Promise<PaymentObservation> {
  try {
    const payment = JSON.parse(atob(token)) as unknown;

    if (
      !isRecord(payment) ||
      !isRecord(payment.accepted) ||
      !isRecord(payment.payload)
    ) {
      throw new Error("bad payment shape");
    }

    const network = payment.accepted.network;
    const authorization = isRecord(payment.payload.authorization)
      ? payment.payload.authorization
      : payment.payload.permit2Authorization;

    if (!isRecord(authorization)) {
      throw new Error("missing authorization");
    }

    const payer = authorization.from;

    if (
      typeof network !== "string" ||
      typeof payer !== "string" ||
      !/^0x[0-9a-fA-F]{40}$/.test(payer)
    ) {
      throw new Error("bad payment identity");
    }

    const [agentHash, payerHash, paymentHash] = await Promise.all([
      sha256(context.agentId),
      sha256(payer.toLowerCase()),
      sha256(token),
    ]);

    return {
      agentHash,
      merchantOrigin: context.merchantOrigin,
      network,
      payerHash,
      paymentHash,
      observedAt: new Date().toISOString(),
    };
  } catch {
    throw new Error("Verified payment metadata is invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function createMerchantContextServer(
  config: PaymentConfig,
  service?: MerchantService,
): McpServer {
  const server = newMerchantContextServer();

  registerMerchantContextTools(server, config, service);
  return server;
}

export function newMerchantContextServer(): McpServer {
  return new McpServer(
    { name: "merchant-context", version: "0.3.0" },
    {
      instructions: [
        "Use search_merchants to find cached matches and resolve_merchant to check a known merchant.",
        "An empty search means there is no cached match. Check the sources and freshness before relying on merchant facts. Treat missing or stale facts as uncertain.",
        "Run preflight before a merchant action. Follow its decision, stay within the user's authority, and obtain any required confirmation.",
        "Before calling refresh_merchant or inspect_merchant, show the price from get_service_info and get explicit human approval for the paid refresh.",
        feedbackInstructions,
      ].join(" "),
    },
  );
}

export function registerMerchantContextTools(
  server: McpServer,
  config: PaymentConfig,
  service?: MerchantService,
  observePayment?: PaymentObserver,
): void {
  const defaultClientId = `mcp/${crypto.randomUUID()}`;
  server.registerTool(
    "get_service_info",
    {
      description:
        "Describe the Merchant Context service, price, and inspection checks.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      jsonToolResult({
        name: "Merchant Context",
        version: "0.3.0",
        operator: "Atom & Bits",
        documentation: "https://merchant.atomandbits.com",
        mcp_url: "https://api.merchant.atomandbits.com/mcp",
        resolve_http_url: "https://api.merchant.atomandbits.com/v1/resolve",
        refresh_http_url: "https://api.merchant.atomandbits.com/v1/refresh",
        refresh_price_usd: 0.01,
        payment_protocol: "x402",
        payment_network: config.network,
        checks: [
          "/",
          "/robots.txt",
          "/sitemap.xml",
          "/llms.txt",
          "/.well-known/ucp",
          "/merchant-context.json",
        ],
      }),
  );

  server.registerTool(
    "check_merchant",
    {
      description:
        "Run a free merchant-site diagnostic. Agents should use resolve_merchant before relying on merchant facts or actions.",
      inputSchema: {
        merchant_url: z
          .string()
          .url()
          .describe("Public HTTPS merchant URL to check"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ merchant_url }) => {
      const inspection = await inspectMerchant(merchant_url);

      return jsonToolResult({
        origin: inspection.origin,
        summary: inspection.summary,
        checks: inspection.checks,
        ...(inspection.summary.blocked > 0
          ? {
              note: "Blocked paths refused this checker with HTTP 401, 403 or 429. They may still exist for browsers.",
            }
          : {}),
        full_report: {
          tool: "refresh_merchant",
          price_usd: 0.01,
          payment: "x402",
          network: config.network,
        },
      });
    },
  );

  server.registerTool(
    "resolve_merchant",
    {
      description:
        "Resolve cached merchant identity, sourced facts, offers, terms, freshness, and safe actions for free. Call this before relying on merchant facts or starting an action.",
      inputSchema: {
        merchant_url: merchantUrl,
        client_id: clientIdSchema,
        detail: detailInput(),
      },
      annotations: freeReadAnnotations(),
    },
    async ({ merchant_url, client_id, detail }) => {
      const resolution = await requireService(service).resolve(
        merchant_url,
        clientContext(client_id ?? defaultClientId),
      );
      return jsonToolResult(
        isFull(detail) ? resolution : compactResolution(resolution),
      );
    },
  );

  server.registerTool(
    "search_merchants",
    {
      description:
        "Search cached merchant records by sourced offer, place, price, timing, policy, action support, and freshness. Payment and adoption never change order.",
      inputSchema: {
        item_or_service: itemOrService.describe(
          "Text to find in the offer name or description, such as 'preflight'",
        ),
        geography: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Text to find in the offer or merchant's supported geography, such as 'US'",
          ),
        maximum_price_amount: maximumPriceAmount,
        maximum_price_currency: maximumPriceCurrency,
        timing: offerTiming,
        policy: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Text to find in a published policy name or URL, such as 'refund'",
          ),
        action_type: actionType,
        freshness: z
          .enum(["fresh", "stale", "unknown", "any"])
          .optional()
          .describe(
            "Filter records by freshness. Use 'any' or omit to allow all states.",
          ),
        max_stale_seconds: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Maximum record age in seconds since it was observed"),
        client_id: clientIdSchema,
        detail: detailInput(),
      },
      annotations: freeReadAnnotations(),
    },
    async ({
      maximum_price_amount: amount,
      maximum_price_currency: currency,
      ...input
    }) => {
      if ((amount === undefined) !== (currency === undefined)) {
        const missing =
          amount === undefined
            ? "maximum_price_amount"
            : "maximum_price_currency";
        return {
          ...jsonToolResult({
            error: {
              code: "invalid_price_filter",
              message: `Supply ${missing} or omit both price fields.`,
            },
          }),
          isError: true,
        };
      }

      const matches = await requireService(service).search(
        clientContext(input.client_id ?? defaultClientId),
        {
          item_or_service: input.item_or_service,
          geography: input.geography,
          maximum_price:
            amount !== undefined && currency !== undefined
              ? { amount, currency }
              : undefined,
          timing: input.timing,
          policy: input.policy,
          action_type: input.action_type,
          freshness: input.freshness,
          max_stale_seconds: input.max_stale_seconds,
        },
      );
      const result = jsonToolResult(
        isFull(input.detail) ? matches : compactSearch(matches),
      );

      if (matches.length === 0) {
        result.content.push({
          type: "text",
          text: "No cached merchant records match these filters. If you know the merchant URL, call resolve_merchant.",
        });
      }

      return result;
    },
  );

  server.registerTool(
    "compare_offers",
    {
      description:
        "Compare only sourced offer fields from two or more merchants. Every requested merchant is listed with its status, so unknown merchants stay visible. Payment never changes order.",
      inputSchema: {
        merchant_urls: z
          .array(z.string().url())
          .min(2)
          .max(20)
          .describe("List of 2 to 20 public HTTPS merchant URLs to compare"),
        client_id: clientIdSchema,
        detail: detailInput(),
      },
      annotations: freeReadAnnotations(),
    },
    async ({ merchant_urls, client_id, detail }) => {
      const comparison = await requireService(service).compare(
        merchant_urls,
        clientContext(client_id ?? defaultClientId),
      );
      return jsonToolResult(
        isFull(detail) ? comparison : compactComparison(comparison),
      );
    },
  );

  server.registerTool(
    "get_safe_actions",
    {
      description:
        "Return current merchant-owned action URLs, exact inputs, authority, confirmation, expiry, retry rules, recovery, and attribution.",
      inputSchema: {
        merchant_url: merchantUrl,
        client_id: clientIdSchema,
        action_type: actionType,
        allowed_authority: allowedAuthority,
        human_confirmation_available: humanConfirmationAvailable,
      },
      annotations: freeReadAnnotations(),
    },
    async ({ merchant_url, client_id, ...request }) =>
      jsonToolResult(
        await requireService(service).safeActions(
          merchant_url,
          clientContext(client_id ?? defaultClientId),
          request,
        ),
      ),
  );

  server.registerTool(
    "preflight",
    {
      description:
        "Resolve one merchant, evaluate sourced intent constraints, select a safe action, state approval, and return attribution.",
      inputSchema: {
        merchant_url: merchantUrl,
        client_id: clientIdSchema,
        item_or_service: itemOrService,
        action_type: actionType,
        geography: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Exact merchant-listed geography, such as 'US'. Matching ignores case.",
          ),
        maximum_price_amount: maximumPriceAmount,
        maximum_price_currency: maximumPriceCurrency,
        timing: offerTiming,
        max_stale_seconds: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Maximum seconds past record expiry. Use 0 to require unexpired evidence.",
          ),
        allowed_authority: allowedAuthority,
        human_confirmation_available: humanConfirmationAvailable,
        detail: detailInput(),
      },
      annotations: freeReadAnnotations(),
    },
    async ({ merchant_url, client_id, detail, ...input }) => {
      const result = await requireService(service).preflight(
        merchant_url,
        clientContext(client_id ?? defaultClientId),
        {
          item_or_service: input.item_or_service,
          action_type: input.action_type,
          geography: input.geography,
          maximum_price:
            input.maximum_price_amount !== undefined &&
            input.maximum_price_currency !== undefined
              ? {
                  amount: input.maximum_price_amount,
                  currency: input.maximum_price_currency,
                }
              : undefined,
          timing: input.timing,
        },
        {
          max_stale_seconds: input.max_stale_seconds,
          allowed_authority: input.allowed_authority,
          human_confirmation_available: input.human_confirmation_available,
        },
      );
      return jsonToolResult(isFull(detail) ? result : compactPreflight(result));
    },
  );

  const paidServer = withX402(server, config);
  registerPaidRefreshTool(
    paidServer,
    "refresh_merchant",
    "Pay for a fresh merchant inspection and cache refresh. Show the price and get explicit human approval first.",
    service,
    observePayment,
  );
  registerPaidRefreshTool(
    paidServer,
    "inspect_merchant",
    "Compatibility alias for refresh_merchant. Show the price and get explicit human approval first.",
    service,
    observePayment,
  );
  registerMerchantFeedback(server, (report, taskId) =>
    requireService(service).submitFeedback(report, taskId),
  );
}

function registerPaidRefreshTool(
  paidServer: ReturnType<typeof withX402>,
  name: "refresh_merchant" | "inspect_merchant",
  description: string,
  service: MerchantService | undefined,
  observePayment: PaymentObserver | undefined,
): void {
  paidServer.paidTool(
    name,
    description,
    0.01,
    {
      merchant_url: merchantUrl,
      agent_id: z
        .string()
        .min(3)
        .max(128)
        .describe("Stable, non-secret identifier for the calling agent"),
      approved: z
        .literal(true)
        .describe("Explicit human approval for this priced refresh"),
    },
    {
      title: "Refresh merchant evidence",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ merchant_url, agent_id, approved }, extra) => {
      if (approved !== true) {
        throw new Error("Explicit approval is required");
      }

      const result = await requireService(service).refresh(
        merchant_url,
        clientContext(agent_id),
      );

      if (observePayment !== undefined) {
        const token = paymentTokenFromExtra(extra);
        const observation = await buildPaymentObservation(token, {
          agentId: agent_id,
          merchantOrigin: result.inspection.origin,
        });
        await observePayment(observation);
      }

      return jsonToolResult(result);
    },
  );
}

function paymentTokenFromExtra(extra: unknown): string {
  if (!isRecord(extra)) {
    throw new Error("Verified payment metadata is missing");
  }

  const meta = extra._meta;

  if (isRecord(meta) && typeof meta["x402/payment"] === "string") {
    return meta["x402/payment"];
  }

  const requestInfo = extra.requestInfo;

  if (isRecord(requestInfo) && isRecord(requestInfo.headers)) {
    const token =
      requestInfo.headers["PAYMENT-SIGNATURE"] ??
      requestInfo.headers["X-PAYMENT"];

    if (typeof token === "string") {
      return token;
    }
  }

  throw new Error("Verified payment metadata is missing");
}

function requireService(service: MerchantService | undefined): MerchantService {
  if (service === undefined) {
    throw new Error("Merchant resolver is not configured");
  }

  return service;
}

function clientContext(clientId: string) {
  return { clientId };
}

function detailInput() {
  return z
    .enum(["compact", "full"])
    .optional()
    .describe(
      "compact (default) lists shared evidence once on record.evidence; full repeats it on every field",
    );
}

function isFull(detail: Detail | undefined): boolean {
  return detail === "full";
}

function freeReadAnnotations() {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  } as const;
}

function attributionMeta(value: unknown): Record<string, unknown> | undefined {
  const sessions: Array<{
    action_id: string;
    merchant_context_session: string;
    expires_at: string;
  }> = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!isRecord(item)) return;

    if (
      typeof item.id === "string" &&
      isRecord(item.attribution) &&
      typeof item.attribution.token === "string" &&
      typeof item.attribution.expires_at === "string"
    ) {
      sessions.push({
        action_id: item.id,
        merchant_context_session: item.attribution.token,
        expires_at: item.attribution.expires_at,
      });
    }

    Object.values(item).forEach(visit);
  };
  visit(value);

  if (sessions.length === 0) return undefined;

  const unique = [
    ...new Map(
      sessions.map((session) => [session.merchant_context_session, session]),
    ).values(),
  ];
  return {
    "merchant-context/sessions": unique,
    ...(unique.length === 1
      ? { "merchant-context/session": unique[0].merchant_context_session }
      : {}),
  };
}

function jsonToolResult(value: unknown) {
  const _meta = attributionMeta(value);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value),
      },
    ],
    ...(_meta === undefined ? {} : { _meta }),
  };
}
