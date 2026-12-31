import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Miniflare } from 'miniflare';

const configuration = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const { MCP_PUBLIC_ORIGIN, PREPBUSINESS_ISSUER, PREPBUSINESS_API_ORIGIN } = configuration.vars;

test('the bundled Worker exchanges per request and calls the public API with the selected merchant', async test => {
    const calls = [];
    async function upstream(request) {
        const url = new URL(request.url);
        calls.push([request.method, url.origin + url.pathname, request.headers.get('authorization')]);
        if (url.origin === PREPBUSINESS_ISSUER) {
            const form = new URLSearchParams(await request.text());
            assert.equal(form.get('resource'), PREPBUSINESS_API_ORIGIN + '/api');
            if (form.get('subject_token') === 'redirect') return Response.redirect('https://other.example/token', 307);
            assert.equal(form.get('subject_token'), 'assistant');
            return Response.json({
                accounts: [{ type: 'merchant', id: 11, routing_service_providers: [{ id: 7 }], scopes: ['inventory.view'] }],
                token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
                access_token: 'short-lived', expires_in: 60,
            });
        }
        assert.equal(request.headers.get('x-selected-client-id'), '11');
        assert.equal(request.headers.get('x-service-provider-id'), '7');
        assert.equal(url.searchParams.get('q'), 'ABC');
        return Response.json({ data: [{ merchant_id: 11, merchant_sku: 'ABC' }], total: 1 });
    }

    const bindings = { ...configuration.vars, MCP_EXCHANGE_CLIENT_ID: 'worker', MCP_EXCHANGE_CLIENT_SECRET: 'example' };
    const bundle = await readFile('.wrangler/bundle/hosted.js', 'utf8');
    const worker = new Miniflare({
        workers: [{
            config: {
                name: configuration.name,
                compatibilityDate: configuration.compatibility_date,
                compatibilityFlags: configuration.compatibility_flags,
                manifest: {
                    mainModule: 'hosted.js',
                    modules: { 'hosted.js': { type: 'esm', contents: bundle } },
                },
                env: Object.fromEntries(Object.entries(bindings).map(([key, value]) => [key, { type: 'text', value }])),
            },
            dev: { outboundService: { type: 'fetcher', handler: upstream } },
        }],
    });
    test.after(() => worker.dispose());
    const endpoint = MCP_PUBLIC_ORIGIN + '/mcp';
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    const unauthenticated = await worker.dispatchFetch(endpoint, { method: 'POST', headers, body: '{}' });
    assert.equal(unauthenticated.status, 401);
    assert.ok(unauthenticated.headers.get('www-authenticate').includes(MCP_PUBLIC_ORIGIN + '/.well-known/oauth-protected-resource/mcp'));
    assert.deepEqual(calls, []);

    async function send(method, params) {
        const response = await worker.dispatchFetch(endpoint, {
            method: 'POST', headers: { ...headers, authorization: 'Bearer assistant' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return (await response.json()).result;
    }

    const { tools } = await send('tools/list');
    assert.deepEqual(tools.map(tool => tool.name), ['search_inventory']);
    const result = await send('tools/call', { name: 'search_inventory', arguments: { query: 'ABC' } });
    assert.equal(result.structuredContent.items[0].sku, 'ABC');

    const exchange = ['POST', PREPBUSINESS_ISSUER + '/oauth/token', 'Basic ' + btoa('worker:example')];
    const redirect = await worker.dispatchFetch(endpoint, {
        method: 'POST', headers: { ...headers, authorization: 'Bearer redirect' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(redirect.status, 502);
    assert.deepEqual(calls, [exchange, exchange, ['GET', PREPBUSINESS_API_ORIGIN + '/api/inventory', 'Bearer short-lived'], exchange]);
});
