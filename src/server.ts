import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PrepBusiness, PrepBusinessError } from '@prepbusiness/sdk';
import { z } from 'zod';
import { inputSchema, project, queryFor } from './tool.js';
import { tools } from './tools.generated.js';

const id = z.number().int().positive();
export const accountSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('merchant'), providerId: id, merchantId: id }).strict(),
    z.object({ type: z.literal('service_provider'), providerId: id }).strict(),
]);
type Account = z.infer<typeof accountSchema>;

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
    const merchant = context.type === 'merchant';
    const server = new McpServer({ name: 'prepbusiness', version: '0.2.0' }, {
        instructions: merchant
            ? 'Use PrepBusiness to check your merchant inventory and shipments at this prep center.'
            : 'Use PrepBusiness to check warehouse operations for this service provider. Select a client for inventory.',
    });

    for (const tool of tools) {
        if (!tool.accounts.includes(context.type) || (scopes && !scopes.includes(tool.scope))) continue;

        server.registerTool(tool.name, {
            description: tool.description,
            annotations,
            inputSchema: inputSchema(tool),
        }, args => report(async () => {
            const merchantId = merchant ? context.merchantId : tool.selectMerchant ? id.parse(args.merchantId) : undefined;
            const current = merchantId === undefined ? provider : provider.merchant(merchantId);
            const { data } = await current.api.GET(tool.path, { params: { query: queryFor(tool, args) } });

            return project(tool, data, args, merchantId);
        }));
    }
    return server;
}
