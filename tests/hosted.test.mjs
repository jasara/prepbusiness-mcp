import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { hostedApp } from '../dist/hosted.js';

const config = {
    issuer: 'https://login.example.org', apiOrigin: 'https://api.example.org',
    publicOrigin: 'https://mcp.example.org', clientId: 'connector', clientSecret: 'secret',
};
const merchant = { type: 'merchant', id: 11, scopes: ['inventory.view'], routing_service_providers: [{ id: 7 }] };
const provider = { type: 'service_provider', id: 9, scopes: ['merchants.view'] };

async function start(test, upstream) {
    const server = hostedApp(config, upstream).listen(0, '127.0.0.1');
    await once(server, 'listening');
    test.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    return async (path, headers, body) => {
        const outgoing = httpRequest(url + path, {
            method: body ? 'POST' : 'GET',
            headers: { host: 'mcp.example.org', accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
        });
        outgoing.end(body && JSON.stringify(body));
        const [incoming] = await once(outgoing, 'response');
        return new Response(await buffer(incoming), { status: incoming.statusCode, headers: incoming.headers });
    };
}

function exchange(account) {
    return Response.json({
        accounts: [account], expires_in: 60, access_token: 'api-' + account.id,
        token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    });
}
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

test('protected resource discovery, bearer challenge and origin checks precede token exchange', async test => {
    const request = await start(test, () => assert.fail('unexpected upstream call'));
    const metadata = await request('/.well-known/oauth-protected-resource/mcp');
    const data = await metadata.json();
    assert.equal(data.resource, config.publicOrigin + '/mcp');
    assert.deepEqual(data.authorization_servers, [config.issuer]);
    assert.ok(data.scopes_supported.every(scope => scope.endsWith('.view') || scope.endsWith('.index')));
    const challenge = await request('/mcp', {}, list);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
    assert.equal((await request('/mcp', { origin: 'https://other.test' }, list)).status, 403);
    assert.equal((await request('/mcp', { host: 'other.test' }, list)).status, 403);
    assert.equal((await request('/mcp')).status, 405);
});

test('stateless requests use separate live scopes and only the exchanged credential reaches REST', async test => {
    let revoked = false;
    const request = await start(test, async (input, options) => {
        if (typeof input === 'string') {
            assert.equal(input, config.issuer + '/oauth/token');
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from('connector:secret').toString('base64'));
            assert.equal(options.body.get('resource'), config.apiOrigin + '/api');
            if (revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
            return exchange(options.body.get('subject_token') === 'merchant' ? merchant : provider);
        }
        assert.equal(new URL(input.url).origin, config.apiOrigin);
        assert.equal(input.headers.get('authorization'), 'Bearer api-11');
        assert.equal(input.headers.get('x-service-provider-id'), '7');
        assert.equal(input.headers.get('x-selected-client-id'), '11');
        return Response.json({ data: [{ merchant_id: 11, merchant_sku: 'A', internal_notes: 'private' }], total: 1 });
    });
    const tools = await Promise.all(['merchant', 'provider'].map(async token => {
        const response = await request('/mcp', { authorization: 'Bearer ' + token }, list);
        assert.equal(response.status, 200);
        return (await response.json()).result.tools.map(tool => tool.name);
    }));
    assert.deepEqual(tools, [['search_inventory'], ['list_merchants']]);

    const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_inventory', arguments: { query: 'A' } } };
    const result = await (await request('/mcp', { authorization: 'Bearer merchant' }, call)).json();
    assert.equal(result.result.structuredContent.items[0].sku, 'A');
    assert.doesNotMatch(JSON.stringify(result), /private|secret|api-11/);
    revoked = true;
    assert.equal((await request('/mcp', { authorization: 'Bearer merchant' }, call)).status, 401);
});

test('ambiguous routing and invalid upstream credentials fail closed without exposing secrets', async test => {
    const request = await start(test, async (_url, options) => {
        switch (options.body.get('subject_token')) {
            case 'ambiguous': return exchange({ ...merchant, routing_service_providers: [{ id: 7 }, { id: 8 }] });
            case 'missing': return exchange({ ...merchant, routing_service_providers: [] });
            case 'slow': return new Response('secret', { status: 429, headers: { 'retry-after': '15' } });
            default: return new Response('secret', { status: 401 });
        }
    });
    for (const token of ['ambiguous', 'missing', 'broken']) {
        const response = await request('/mcp', { authorization: 'Bearer ' + token }, list);
        assert.equal(response.status, 502);
        assert.doesNotMatch(await response.text(), /secret/);
    }
    const response = await request('/mcp', { authorization: 'Bearer slow' }, list);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '15');
});
