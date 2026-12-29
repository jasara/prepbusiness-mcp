# PrepBusiness MCP

Read-only inventory and shipment tools for a single PrepBusiness installation over stdio. Runs on Node.js 22+ and uses the published interface of `@prepbusiness/sdk`.

## Connect a merchant

Configure your MCP client to run `npx -y @prepbusiness/mcp@0.1.0`. For a local build run `node /absolute/path/to/dist/cli.js`. Provide these environment variables to the process from your client’s secret store.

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

## Development

Run `npm ci` and `npm test` to verify the registry release. To test a pre-release SDK, run `npm install --no-save /path/to/prepbusiness-sdk-0.1.0.tgz` before testing. The integration tests use the MCP client over in-memory and stdio transports and require no customer account.

## Hosted HTTP service

The container serves a stateless Streamable HTTP endpoint at `/mcp`. It requires the PrepBusiness OAuth token exchange. Configure the server from a secret manager and run `npm ci && npm run build && npm run start:http`, or build the Dockerfile. The CLI remains available independently.

| Variable | Purpose |
| --- | --- |
| MCP_PUBLIC_ORIGIN | Public HTTPS origin of the connector, without the path or trailing slash |
| PREPBUSINESS_ISSUER | HTTPS origin from the authorization server metadata |
| PREPBUSINESS_API_ORIGIN | HTTPS origin of the REST API. The resource is this origin plus `/api` |
| MCP_EXCHANGE_CLIENT_ID | Dedicated confidential client ID for token exchange |
| MCP_EXCHANGE_CLIENT_SECRET | Corresponding secret, supplied only to the hosted process |
| MCP_ALLOWED_ORIGINS | Optional comma-separated HTTPS origins allowed to send an Origin header |
| HOST and PORT | Defaults to 127.0.0.1 and 8080 outside Docker |

Terminate TLS at an ingress that preserves the public Host, limits requests and keeps authorization headers, request bodies, and response bodies out of logs. The container listens on all interfaces on port 8080. Use `/healthz` for probes.

The assistant discovers the issuer through `/.well-known/oauth-protected-resource/mcp`. If the issuer advertises `client_id_metadata_document_supported` and has approved the assistant's [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) (CIMD), the assistant uses the exact HTTPS document URL as its client ID without a secret. Otherwise configure a pre-registered confidential client. Both use S256 PKCE and request the published resource URL in the authorization and code exchange requests. The user selects one account and, for a merchant, one connected service provider. A new consent replaces the previous authorization for the same client ID and user. Assistants sharing one metadata URL also share this grant.

Each request exchanges the MCP credential at the issuer for an API credential valid for at most 60 seconds. The server builds tools from the returned account and scopes and discards that request's context on completion. It never accepts an account choice from the assistant as authorization. A provider may supply a client ID for inventory within its existing API permissions.

Test the hosted service with `npm test`. Before making a directory submission, connect the public URL in the target application and test both account types, including revocation.

### Configure the issuer

1. For CIMD, verify the publisher and all HTTPS callbacks, then add the exact client ID URL to `PLATFORM_OAUTH_MCP_CIMD_URLS` on the issuer. For a confidential assistant, register its exact HTTPS callback, approve only the five read scopes in the discovery response, enable its ID in `PLATFORM_OAUTH_MCP_CLIENT_IDS` and provide its credentials through the assistant's secure OAuth settings.
2. Register a separate token exchange client. Store its ID and secret under the two `MCP_EXCHANGE_*` keys above in the hosted server’s secret store. Set `PLATFORM_OAUTH_MCP_EXCHANGE_CLIENT_ID` on the issuer. Never share the exchange secret with an assistant. Verify the public resource URL, issuer and API audience (`apiOrigin` plus `/api`) match across both services.
