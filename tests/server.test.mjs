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
        return Response.json({ data: [{ id: 1, merchant_id: 12, merchant_sku: 'ABC', available_quantity: 3,
            stocks: [{ private: 'sensitive' }] }], last_page: 1, total: 1 });
    });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['list_inbound_shipments', 'list_outbound_shipments', 'search_inventory']);
    for (const call of [
        { name: 'list_merchants', arguments: {} },
        { name: 'search_inventory', arguments: { query: 'ABC', merchantId: 13 } },
    ]) assert.equal((await client.callTool(call)).isError, true);
    assert.equal(requests.length, 0);

    const result = await client.callTool({ name: 'search_inventory', arguments: { query: 'ABC' } });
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
    await client.callTool({ name: 'search_merchant_inventory', arguments: { merchantId: 8, query: 'ABC' } });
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
        const result = await client.callTool({ name, arguments: name === 'search_inventory' ? { query: 'abc' } : {} });
        assert.equal(result.isError, true);
        assert.doesNotMatch(JSON.stringify(result), /confidential/);
    }
});

test('generated inputs constrain the public query and provider selection', async test => {
    const requests = [];
    const client = await connect(test, provider, async request => {
        requests.push(request);
        return Response.json({ data: [{ merchant_id: 8, merchant_sku: 'ABC' }], current_page: 2, total: 21, last_page: 2 });
    }, ['inventory.view']);
    const name = 'search_merchant_inventory';
    for (const args of [
        { query: 'ABC' }, { merchantId: 8, query: ' ' }, { merchantId: 8, query: 'ABC', page: 0 },
        { merchantId: 8, query: 'ABC', per_page: 100 }, { merchantId: 8, query: 'ABC', providerId: 3 },
    ]) {
        assert.equal((await client.callTool({ name, arguments: args })).isError, true);
    }
    assert.equal(requests.length, 0);

    const result = await client.callTool({ name, arguments: { merchantId: 8, query: ' ABC ', page: 2 } });
    const url = new URL(requests[0].url);
    assert.equal(url.pathname, '/api/inventory');
    assert.deepEqual(Object.fromEntries(url.searchParams), { q: 'ABC', per_page: '20', page: '2' });
    assert.deepEqual(result.structuredContent, { items: [{ sku: 'ABC' }], page: 2, total: 21, lastPage: 2 });

    const other = await client.callTool({ name, arguments: { merchantId: 9, query: 'ABC' } });
    assert.equal(other.isError, true);
    assert.equal(other.structuredContent, undefined);
});

test('provider lists project only allowed fields and paginate merchants locally', async test => {
    const requests = [];
    const client = await connect(test, provider, async request => {
        const url = new URL(request.url);
        requests.push(url.pathname + url.search);
        const count = url.pathname === '/api/merchants' ? 51 : 1;
        return Response.json({ data: Array.from({ length: count }, (_, i) => ({ id: i + 1, name: 'Visible', secret: true })) });
    });

    const merchants = await client.callTool({ name: 'list_merchants', arguments: { page: 2 } });
    const warehouses = await client.callTool({ name: 'list_warehouses', arguments: {} });

    assert.deepEqual(requests, ['/api/merchants', '/api/warehouses']);
    assert.deepEqual(merchants.structuredContent, { page: 2, total: 51, merchants: [{ id: 51, name: 'Visible' }] });
    assert.deepEqual(warehouses.structuredContent, { warehouses: [{ id: 1, name: 'Visible' }] });
});

test('outbound flag is omitted by default and selects only unshipped orders when enabled', async test => {
    const queries = [];
    const client = await connect(test, merchant, async request => {
        const url = new URL(request.url);
        assert.equal(url.pathname, '/api/shipments/outbound');
        queries.push(Object.fromEntries(url.searchParams));
        return Response.json({ data: [{ merchant_id: 12, shipped_at: null }], current_page: 1, last_page: 1, total: 1 });
    }, ['outbound_shipments.view']);

    const name = 'list_outbound_shipments';
    await client.callTool({ name, arguments: {} });
    const result = await client.callTool({ name, arguments: { notShipped: true } });

    assert.deepEqual(queries, [{ page: '1' }, { page: '1', 'filters[not_shipped]': '1' }]);
    assert.deepEqual(result.structuredContent.shipments, [{ merchantId: 12, shippedAt: null }]);
});

test('both inventory tools reject short searches before calling the unfiltered index', async test => {
    for (const [account, name, selection] of [
        [merchant, 'search_inventory', {}],
        [provider, 'search_merchant_inventory', { merchantId: 12 }],
    ]) {
        const queries = [];
        const client = await connect(test, account, async request => {
            queries.push(new URL(request.url).searchParams.get('q'));
            return Response.json({ data: [], last_page: 1, total: 0 });
        });
        const search = query => client.callTool({ name, arguments: { ...selection, query } });

        for (const query of ['AB', ' A/B ', 'AB\\', '😀B', 'AB\u200b', '\u200bAB', 'A/B\u200c ', '\u0085AB\u00ad', 'AB\u{1d159}', '\0AB']) {
            const result = await search(query);
            assert.equal(result.isError, true);
            assert.match(result.content[0].text, /3 characters/);
        }
        assert.deepEqual(queries, []);

        const match = await search(' \u200bA/BC\u2800 ');
        assert.ok(match.structuredContent);
        const interior = await search('A\u200bB');
        assert.ok(interior.structuredContent);
        assert.deepEqual(queries, ['A/BC', 'A\u200bB']);
        const tool = (await client.listTools()).tools.find(tool => tool.name === name);
        assert.equal(tool.inputSchema.properties.query.minLength, 3);
    }
});

test('a rate-limited REST call surfaces the retry delay without leaking the response or retrying', async test => {
    let calls = 0;
    const client = await connect(test, provider, async () => {
        calls++;
        return new Response('private response', { status: 429, headers: { 'Retry-After': '17' } });
    });

    const result = await client.callTool({ name: 'list_warehouses', arguments: {} });

    assert.equal(calls, 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /429.*Retry after 17/);
    assert.doesNotMatch(JSON.stringify(result), /private response/);
});
