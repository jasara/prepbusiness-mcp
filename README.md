# PrepBusiness MCP

Read-only PrepBusiness inventory, warehouse, merchant and shipment tools. The local CLI and hosted Cloudflare Worker share the same generated tools and use the [PrepBusiness TypeScript SDK](https://github.com/jasara/prepbusiness-sdk-typescript) for every API operation.

## Hosted sign-in

The hosted endpoint is `https://mcp.prepbusiness.com/mcp`. Connect with a Streamable HTTP client that supports PrepBusiness OAuth. Sign in and select one account. A merchant selects one connected service provider. A provider can choose an authorized merchant for an inventory search.

The client discovers the issuer through `/.well-known/oauth-protected-resource/mcp` and uses PKCE with a supported Client ID Metadata Document (CIMD) or a pre-registered client. The Worker exchanges the connector bearer for an API credential valid for up to 60 seconds. Every request gets a new server with the account and read permissions returned by the issuer. No session database or Durable Object is required.

## Local stdio

On Node.js 22+, configure your MCP client to run `npx -y @prepbusiness/mcp`. Pin a reviewed version for reproducible installs. For a local build run `node /absolute/path/to/dist/cli.js`. Provide these environment variables to the process from your client’s secret store.

| Variable | Merchant example | Service provider example |
| --- | --- | --- |
| PREPBUSINESS_API_URL | https://portal.yourcompany.com/api | https://portal.yourcompany.com/api |
| PREPBUSINESS_TOKEN | Merchant API token | Provider API token |
| PREPBUSINESS_ACCOUNT_TYPE | merchant | service_provider |
| PREPBUSINESS_PROVIDER_ID | 123 | 123 |
| PREPBUSINESS_MERCHANT_ID | 405 | Omit |

The installation configuration chooses the tool list and request headers. Use a credential with the intended privileges. PrepBusiness enforces access on every API request. A local configuration cannot grant additional rights. Never expose this process as a shared service with one token.

## Example questions

- Merchant — “How many units of WIDGET-001 are available?” uses `search_inventory`.
- Either account — “Which shipments still need receiving?” uses `list_inbound_shipments`. Ask about shipping status with `list_outbound_shipments`.
- Service provider — “Which clients use this prep center?” uses `list_merchants`. Use `search_merchant_inventory` with a merchant ID to look up stock. Use `list_warehouses` for warehouse names.

Results contain selected fields only. For long lists, request the next page. Each call is independent. Switching accounts requires a separate installation or restarting with new settings.

## Generating tools

`npm run build` generates `src/tools.generated.ts` from `@prepbusiness/sdk/openapi.json` and compiles the server. No backend checkout, private schema or network access is needed after installing dependencies. The JSON is only used at build time.

Choose public GET collections in [tools.json](tools.json) by their OpenAPI `operationId`. Each entry defines the read scope, tool names, account types, query mappings, search constraints and selected response fields. The [generator](scripts/generate.mjs) resolves the current path and validates each mapping against the SDK. New API endpoints stay hidden until selected here. A provider tool can opt into merchant selection. A merchant tool always uses the merchant from the installation. Generation fails when a selected operation is missing, ambiguous or private, a required parameter is missing, a field becomes unavailable or a tool name collides. The Worker advertises the resulting scopes in discovery and authentication challenges.

Change tool behavior in this repository. The [SDK refresh](https://github.com/jasara/prepbusiness-sdk-typescript/blob/main/.github/workflows/refresh.yml) tracks the deployed document. After an SDK release, the [daily SDK check](.github/workflows/refresh-sdk.yml) proposes an exact dependency update and tests both transports before review. It can also run on demand. Review the resulting tool list and permissions before release.

## Development

Use Node.js 24 for Worker development. The tests use simulated credentials and upstream responses.

```sh
npm ci
npm test
npm run test:worker
```

The first suite exercises generation, stdio, discovery, OAuth sign-in, refresh, revocation and account isolation. The second uses Wrangler to build the Worker without deploying and runs the bundle in Cloudflare's local runtime. It verifies token exchange, inventory access and redirect rejection. For an unpublished SDK, install its tarball with `npm install --no-save /path/to/sdk.tgz` after `npm ci`.

## Releases

The [CLI release workflow](.github/workflows/release.yml) publishes the executable and tool definitions to npm from a reviewed GitHub release. The tag must match the package version and the SDK must be pinned to a released npm version.

DevOps owns the [hosted deployment](.github/workflows/worker.yml). It runs manually on `main`, separately from npm publication. Protect the GitHub `production` environment with DevOps reviewers. Configure the `CLOUDFLARE_ACCOUNT_ID` variable and a scoped `CLOUDFLARE_API_TOKEN` secret in that environment. Only the deployment step receives this token.

The [Worker configuration](wrangler.jsonc) binds the custom domain, disables preview and workers.dev URLs, and declares the public origins. Keep `fetch_redirect_error` enabled so credential-bearing requests reject redirects.

| Worker binding | Purpose |
| --- | --- |
| MCP_PUBLIC_ORIGIN | HTTPS origin of the connector. Appending `/mcp` must match its OAuth audience. |
| PREPBUSINESS_ISSUER | HTTPS origin serving the existing authorization server and token endpoint. |
| PREPBUSINESS_API_ORIGIN | HTTPS REST origin. Appending `/api` must match the API audience. |
| MCP_ALLOWED_ORIGINS | Optional comma-separated list of additional trusted HTTPS browser origins. |
| MCP_EXCHANGE_CLIENT_ID | Confidential exchange client identifier from Infisical. |
| MCP_EXCHANGE_CLIENT_SECRET | Confidential exchange credential from Infisical. |

Provision the Worker in the target account and use [Infisical's Workers sync](https://infisical.com/docs/integrations/secret-syncs/cloudflare-workers) for the two exchange bindings. Keep credentials out of source control, build artifacts and logs. The Worker returns 503 until its required configuration is present. Ensure the issuer supports token exchange, recognizes the MCP audience and permits the intended assistant clients.

Before enabling traffic, confirm `GET /healthz` returns 204, discovery identifies the expected resource and an unauthenticated `POST /mcp` returns a 401 Bearer challenge. Verify sign-in, refresh, tool calls and revocation with both account types. Check the issuer's rate limits under shared outbound IPs. Keep request bodies and authorization headers out of logs.
