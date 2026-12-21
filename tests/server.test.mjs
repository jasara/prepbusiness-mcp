import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrepBusiness } from '@prepbusiness/sdk';
import { createServer } from '../dist/server.js';

const merchant = { type: 'merchant', merchantId: 12, providerId: 5 };
const provider = { type: 'service_provider', providerId: 5 };

async function connect(test, account, fetch, scopes) {
    const api = new PrepBusiness({ baseUrl: 'https://example.org/api', accessToken: 'test', fetch });
    const server = createServer(api, account, scopes);
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'integration-test', version: '1' });
    await server.connect(remote);
    await client.connect(local);
    test.after(() => client.close());
    return client;
}

test('merchant tools cannot override the merchant or invoke provider tools', async test => {
    const requests = [];
    const client = await connect(test, merchant, async request => {
        requests.push(request);
        return Response.json({ data: [{ id: 1, merchant_id: 12, merchant_sku: 'A', available_quantity: 3,
            stocks: [{ private: 'sensitive' }] }], last_page: 1, total: 1 });
    });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['list_inbound_shipments', 'list_outbound_shipments', 'search_inventory']);
    for (const call of [
        { name: 'list_merchants', arguments: {} },
        { name: 'search_inventory', arguments: { query: 'A', merchantId: 13 } },
    ]) assert.equal((await client.callTool(call)).isError, true);
    assert.equal(requests.length, 0);

    const result = await client.callTool({ name: 'search_inventory', arguments: { query: 'A' } });
    assert.equal(result.structuredContent.items[0].available, 3);
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
    assert.equal(requests[0].headers.get('X-Selected-Client-Id'), '12');
    assert.equal(requests[0].headers.get('X-Service-Provider-Id'), '5');
});

test('provider selects a client for inventory without affecting subsequent shipment requests', async test => {
    const requests = [];
    const client = await connect(test, provider, async request => {
        requests.push(request);
        return Response.json({ data: [], current_page: 1, last_page: 1, total: 0 });
    });
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'list_merchants'));
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
    await client.callTool({ name: 'search_merchant_inventory', arguments: { merchantId: 8, query: 'A' } });
    await client.callTool({ name: 'list_inbound_shipments', arguments: { notReceived: true } });
    assert.deepEqual(requests.map(request => request.headers.get('x-selected-client-id')), ['8', null]);
    assert.equal(new URL(requests[1].url).searchParams.get('filters[not_received]'), '1');
});

test('scopes restrict tools and errors do not expose response bodies', async test => {
    const client = await connect(test, provider, async () =>
        new Response('private reason', { status: 403 }), ['warehouses.index']);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['list_warehouses']);
    const result = await client.callTool({ name: 'list_warehouses', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /403/);
    assert.doesNotMatch(JSON.stringify(result), /private reason/);
});

test('installed CLI negotiates over stdio without contacting the API for discovery', async test => {
    const client = new Client({ name: 'cli-test', version: '1' });
    test.after(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath, args: ['dist/cli.js'],
        env: { PREPBUSINESS_API_URL: 'https://example.org/api', PREPBUSINESS_TOKEN: 'test',
            PREPBUSINESS_ACCOUNT_TYPE: 'merchant', PREPBUSINESS_PROVIDER_ID: '1', PREPBUSINESS_MERCHANT_ID: '2' },
    }));
    assert.equal((await client.listTools()).tools.length, 3);
});

test('a mismatched merchant withholds the entire result including metadata', async test => {
    const client = await connect(test, merchant, async () => Response.json({
        data: [{ id: 2, merchant_id: 44, name: 'confidential' }], total: 1,
    }));
    for (const name of ['list_inbound_shipments', 'list_outbound_shipments', 'search_inventory']) {
        const result = await client.callTool({ name, arguments: name === 'search_inventory' ? { query: 'a' } : {} });
        assert.equal(result.isError, true);
        assert.doesNotMatch(JSON.stringify(result), /confidential/);
    }
});
