# PrepBusiness MCP

Read-only inventory and shipment tools for a single PrepBusiness installation over stdio. Runs on Node.js 22+ and uses the published interface of `@prepbusiness/sdk`.

## Connect a merchant

Configure your MCP client to run `npx -y @prepbusiness/mcp@0.1.0` after publication. For a local build run `node /absolute/path/to/dist/cli.js`. Provide these environment variables to the process from your client’s secret store.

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

Run `npm ci` and `npm test` after SDK publication. To test a pre-release SDK, run `npm install --no-save /path/to/prepbusiness-sdk-0.1.0.tgz` before testing. The integration tests use the MCP client over in-memory and stdio transports and require no customer account.
