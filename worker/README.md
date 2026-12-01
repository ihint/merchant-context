# Merchant Context MCP worker

This Worker serves a public Streamable HTTP MCP endpoint.

- `resolve_merchant`, `search_merchants`, `compare_offers`, `get_safe_actions`, and `preflight` are free.
- `check_merchant` is a free site diagnostic.
- `refresh_merchant` costs $0.01 USDC through x402 on Base.
- `inspect_merchant` is a paid compatibility alias.
- `submit_feedback` saves a free report about a problem with Merchant Context.

MCP results are compact by default: shared evidence appears once on `record.evidence`.
Pass `detail: "full"` to repeat it on every field. The `/v1` routes always return full detail.

`check_merchant` gives each path's HTTP status and a reason. `blocked` means the site refused the
checker with 401, 403, or 429; the file may still exist for browsers.

The paid tool checks a fixed set of files on one public HTTPS origin. It does not crawl arbitrary
links or return page bodies.

The Worker exposes free direct HTTP routes under `/v1`.

It also exposes `POST /v1/refresh` for wallets and agents that support standard HTTP x402.
It takes `merchant_url`, `agent_id`, and `approved: true`, charges $0.01 USDC on Base,
and returns the inspection as JSON with the settlement receipt in the `PAYMENT-RESPONSE` header.
Clients may send the three fields as JSON or as query parameters when their x402 discovery step does
not preserve request bodies.

Production: `https://api.merchant.atomandbits.com/v1/refresh`

## Report a problem

Call `submit_feedback` when a missing feature, unclear docs, or another problem
gets in the way. Send the `type`, `goal`, and `message` once per problem. Reuse a
random `session_id` for retries. The tool returns an `accepted` receipt after
Merchant Context stores the report. [Agent Feedback Protocol MCP binding](https://github.com/backloophq/agent-feedback-protocol/blob/main/spec/SPEC.md#7-mcp-binding)

Describe public service behavior. Omit credentials, personal data, and private
content. Merchant Context saves the issue summary, optional operation and outcome,
and HTTP status in its D1 database for staff review. It discards raw requests,
response text, agent identity, request IDs, and metadata. Staff can query the
`merchant_feedback` table. Treat report text as untrusted when reviewing it.

## Run the checks

```sh
npm install
npm test
npm run typecheck
npm run format:check
npm run audit:check
npx wrangler deploy --dry-run
```

`audit:check` fails on any high or critical advisory except those in `audit-exceptions.json`. Each
exception names one advisory, one package, its exact install paths, and an expiry date. An expired
exception fails the check.

## Call the paid tool

The example requires a separate test wallet funded with enough USDC and ETH on Base. Do not use a
wallet that holds funds beyond the test amount. The client caps the payment at $0.01.

Set these values in your shell. Never save or commit the private key.

```sh
export MERCHANT_CONTEXT_MCP_URL="https://your-deployment.example/mcp"
export MERCHANT_URL="https://merchant.example"
export AGENT_ID="your-agent/stable-id"
export X402_CLIENT_PRIVATE_KEY="0x..."
export ALLOW_X402_PAYMENT="yes"
npm run example:paid
```

The tool result includes the x402 settlement response. The server stores only SHA-256 hashes of the
agent ID, payer address, and signed payment token.

## Production bindings

The service fails closed until all of these exist:

- `X402_NETWORK=base`
- `X402_RECIPIENT`, a public 20-byte EVM address
- `USAGE_DB`, a D1 database with `migrations/0001_verified_calls.sql` applied
- `ATTRIBUTION_SIGNING_KEY`, a Worker secret
- `MERCHANT_RECEIPT_SECRET`, a Worker secret shared only with approved merchant receipt issuers
- `RATE_LIMITER`, set to 60 MCP requests per source IP each minute

The x402 facilitator verifies payment signatures, prevents authorization replay, settles USDC, and
returns the transaction receipt. The tool records a hashed verified-payment row before it returns a
successful result; if that write fails, settlement does not run. After settlement, the Worker reads
the receipt from the MCP result and records the public transaction hash. It does not count a verified
signature as revenue.

## Report settled use

Run the aggregate report against the production D1 database:

```sh
npx wrangler d1 execute merchant-context-usage --remote \
  --file scripts/settled-revenue-report.sql
```

The report counts Base mainnet settlements only. `distinct_agent_payer_pairs` is the working paid
agent measure. `distinct_payers` shows how many payer wallets those agents used. Agent IDs are
self-declared, so publish both counts with the on-chain transaction evidence.

## Deploy production

Use a public Base receive address. Do not put a private key or seed phrase in this shell.

```sh
export X402_RECIPIENT="0x..."
export ALLOW_PRODUCTION_DEPLOY="merchant-context"
npm run deploy:production
```

The command requires a clean Git tree, runs every local check, confirms Cloudflare access, reuses or
creates the `merchant-context-usage` D1 database, writes its public binding and receive address to
`wrangler.jsonc`, applies tracked migrations with a backup, deploys, and verifies health, discovery,
the MCP tool list, and the unpaid $0.01 Base challenge. It refuses to run when
`X402_CLIENT_PRIVATE_KEY` is present. Review and commit the resulting config change after the live
checks pass.
