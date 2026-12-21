import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PrepBusiness, PrepBusinessError } from '@prepbusiness/sdk';
import { z } from 'zod';

const id = z.number().int().positive();
const page = id.default(1);
export const accountSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('merchant'), providerId: id, merchantId: id }).strict(),
    z.object({ type: z.literal('service_provider'), providerId: id }).strict(),
]);
type Account = z.infer<typeof accountSchema>;

function verifyMerchant(rows: readonly { merchant_id: number }[], merchantId: number): void {
    if (rows.some(row => row.merchant_id !== merchantId)) {
        throw new Error('PrepBusiness returned a different merchant. Results withheld.');
    }
}

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

async function report(load: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
    try {
        const data = await load();
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
        if (!(error instanceof PrepBusinessError)) throw error;
        const wait = error.status === 429 && error.retryAfter ? ` Retry after ${error.retryAfter}.` : '';
        return { isError: true, content: [{ type: 'text', text: error.message + wait }] };
    }
}

// Build a fresh server from trusted installation settings. Tool arguments never choose the acting account.
export function createServer(client: PrepBusiness, account: Account, scopes?: readonly string[]): McpServer {
    const context = accountSchema.parse(account);
    const provider = client.serviceProvider(context.providerId);
    const merchant = context.type === 'merchant' ? provider.merchant(context.merchantId) : undefined;
    const server = new McpServer({ name: 'prepbusiness', version: '0.1.0' }, {
        instructions: merchant
            ? 'Use PrepBusiness to check your merchant inventory and shipments at this prep center.'
            : 'Use PrepBusiness to check warehouse operations for this service provider. Select a client for inventory.',
    });
    const allowed = (scope: string) => scopes === undefined || scopes.includes(scope);

    if (context.type === 'service_provider' && allowed('merchants.view')) {
        server.registerTool('list_merchants', {
            description: 'List merchant IDs and names for this service provider.',
            annotations,
            inputSchema: z.strictObject({ page }),
        }, ({ page }) => report(async () => {
            const { data } = await provider.merchants.list();
            const start = (page - 1) * 50;
            return { page, total: data.length, merchants: data.slice(start, start + 50).map(({ id, name }) => ({ id, name })) };
        }));
    }

    if (context.type === 'service_provider' && allowed('warehouses.index')) {
        server.registerTool('list_warehouses', {
            description: 'List this service provider’s warehouse names and IDs.',
            annotations,
            inputSchema: z.strictObject({}),
        }, () => report(async () => {
            const { data } = await provider.warehouses.list();
            return { warehouses: data.map(({ id, name }) => ({ id, name })) };
        }));
    }

    if (allowed('inventory.view')) {
        const filters = { query: z.string().trim().min(1).max(200), page };
        const search = (merchantId: number, query: string, page: number) => report(async () => {
            const result = await provider.merchant(merchantId).inventory.list({ q: query, page, per_page: 20 });
            verifyMerchant(result.data, merchantId);
            return {
                page, total: result.total, lastPage: result.last_page,
                items: result.data.map(item => ({
                    id: item.id, sku: item.merchant_sku, title: item.title,
                    inStock: item.quantity_in_stock, available: item.available_quantity,
                    allocated: item.allocated_quantity, inbound: item.inbound_quantity,
                })),
            };
        });

        if (context.type === 'merchant') {
            server.registerTool('search_inventory', {
                description: 'Find your inventory by SKU or title and check stock availability.',
                annotations,
                inputSchema: z.strictObject(filters),
            }, ({ query, page }) => search(context.merchantId, query, page));
        } else {
            server.registerTool('search_merchant_inventory', {
                description: 'Find inventory by SKU or title for a merchant served by this provider.',
                annotations,
                inputSchema: z.strictObject({ merchantId: id, ...filters }),
            }, ({ merchantId, query, page }) => search(merchantId, query, page));
        }
    }

    const current = merchant ?? provider;
    if (allowed('inbound_shipments.view')) {
        server.registerTool('list_inbound_shipments', {
            description: 'Check incoming shipments, receiving status and quantities, newest first.',
            annotations,
            inputSchema: z.strictObject({ page, notReceived: z.boolean().default(false) }),
        }, parameters => report(async () => {
            const result = await current.inboundShipments.list(parameters);
            if (context.type === 'merchant') verifyMerchant(result.data, context.merchantId);
            return {
                page: result.current_page, lastPage: result.last_page, total: result.total,
                shipments: result.data.map(item => ({
                    id: item.id, name: item.name, merchantId: item.merchant_id, status: item.status,
                    expected: item.expected_quantity, received: item.received_quantity, eta: item.eta,
                })),
            };
        }));
    }

    if (allowed('outbound_shipments.view')) {
        server.registerTool('list_outbound_shipments', {
            description: 'Check outbound shipment status and shipping dates, newest first.',
            annotations,
            inputSchema: z.strictObject({ page, notShipped: z.boolean().default(false) }),
        }, parameters => report(async () => {
            const result = await current.outboundShipments.list(parameters);
            if (context.type === 'merchant') verifyMerchant(result.data, context.merchantId);
            return {
                page: result.current_page, lastPage: result.last_page, total: result.total,
                shipments: result.data.map(item => ({
                    id: item.id, name: item.name, merchantId: item.merchant_id,
                    status: item.status, shippedAt: item.shipped_at,
                })),
            };
        }));
    }
    return server;
}
