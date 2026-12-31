import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import { tools } from '../dist/tools.generated.js';
import worker, { handleRequest, hostedConfig } from '../dist/hosted.js';

const config = hostedConfig.parse({
    issuer: 'https://login.example.org', apiOrigin: 'https://api.example.org',
    publicOrigin: 'https://mcp.example.org', clientId: 'connector', clientSecret: 'secret',
});
const merchant = { type: 'merchant', id: 11, scopes: ['inventory.view'], routing_service_providers: [{ id: 7 }] };
const provider = { type: 'service_provider', id: 9, scopes: ['merchants.view'] };

function start(upstream) {
    return (path, headers, body) => {
        const url = new URL(path, config.publicOrigin);
        if (headers?.host) url.host = headers.host;
        const request = new Request(url, {
            method: body ? 'POST' : 'GET',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
            body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
        });
        return handleRequest(request, config, upstream);
    };
}

function exchange(account) {
    return Response.json({
        accounts: [account], expires_in: 60, access_token: 'api-' + account.id,
        token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    });
}
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

test('protected resource discovery, bearer challenge and origin checks precede token exchange', async () => {
    const request = start(() => assert.fail('unexpected upstream call'));
    const metadata = await request('/.well-known/oauth-protected-resource/mcp');
    const data = await metadata.json();
    assert.equal(data.resource, config.publicOrigin + '/mcp');
    assert.equal(metadata.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await (await request('/.well-known/oauth-protected-resource')).json(), data);
    assert.equal((await request('/healthz')).status, 204);
    assert.equal((await request('/not-found')).status, 404);
    assert.deepEqual(data.authorization_servers, [config.issuer]);
    assert.ok(data.scopes_supported.every(scope => scope.endsWith('.view') || scope.endsWith('.index')));
    const challenge = await request('/mcp', {}, list);
    assert.equal(challenge.status, 401);
    assert.deepEqual(data.scopes_supported, [...new Set(tools.map(tool => tool.scope))].sort());
    assert.equal(extractWWWAuthenticateParams(challenge).scope, data.scopes_supported.join(' '));
    assert.match(challenge.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
    assert.equal((await request('/mcp', { origin: 'https://other.test' }, list)).status, 403);
    assert.equal((await request('/mcp', { host: 'other.test' }, list)).status, 403);
    assert.equal((await request('/mcp')).status, 405);
});

test('a missing exchange secret disables the Worker without leaking any configuration', async () => {
    const request = new Request(config.publicOrigin + '/healthz');
    const response = await worker.fetch(request, {
        MCP_PUBLIC_ORIGIN: config.publicOrigin, PREPBUSINESS_ISSUER: config.issuer,
        PREPBUSINESS_API_ORIGIN: config.apiOrigin, MCP_EXCHANGE_CLIENT_ID: 'client',
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
});

test('invalid, oversized and compressed JSON keep their HTTP client errors before exchange', async () => {
    const request = start(() => assert.fail('unexpected upstream call'));
    const headers = { authorization: 'Bearer merchant' };
    const compressed = gzipSync(JSON.stringify(list));

    assert.equal((await request('/mcp', headers, Buffer.from('{'))).status, 400);
    assert.equal((await request('/mcp', headers, [list])).status, 400);
    assert.equal((await request('/mcp', { ...headers, 'content-type': 'text/plain' }, list)).status, 400);
    assert.equal((await request('/mcp', headers, { text: 'x'.repeat(65536) })).status, 413);
    assert.equal((await request('/mcp', { ...headers, 'content-encoding': 'gzip' }, compressed)).status, 415);
});

test('a pre-registered client discovers the issuer and binds PKCE sign-in and refresh to this server', async () => {
    await verifySignIn();
});

test('a CIMD client uses its URL without a secret for PKCE sign-in and refresh', async () => {
    await verifySignIn('https://assistant.example.org/oauth/client.json');
});

async function verifySignIn(clientMetadataUrl) {
    const resource = config.publicOrigin + '/mcp';
    const request = start(async (_url, options) => {
        assert.equal(options.body.get('subject_token'), 'refreshed');
        return exchange(merchant);
    });
    const challenge = extractWWWAuthenticateParams(await request('/mcp', {}, list));
    assert.equal(challenge.resourceMetadataUrl.href, config.publicOrigin + '/.well-known/oauth-protected-resource/mcp');

    const redirectUrl = 'https://assistant.example.org/callback';
    let consent, verifier, tokens;
    let information = clientMetadataUrl ? undefined : { client_id: 'assistant', client_secret: 'test-secret' };
    const assistant = {
        clientMetadata: { redirect_uris: [redirectUrl] },
        redirectUrl,
        clientMetadataUrl,
        clientInformation: () => information,
        saveClientInformation: value => { information = value; },
        redirectToAuthorization: url => { consent = url; },
        saveCodeVerifier: value => { verifier = value; },
        codeVerifier: () => verifier,
        saveTokens: value => { tokens = value; },
        tokens: () => tokens,
    };
    const fetchFn = async (input, options) => {
        const url = new URL(input);
        if (url.href === challenge.resourceMetadataUrl.href) return request(url.pathname);
        if (url.href === config.issuer + '/.well-known/oauth-authorization-server') {
            return Response.json({
                issuer: config.issuer, authorization_endpoint: config.issuer + '/oauth/authorize',
                token_endpoint: config.issuer + '/oauth/token', response_types_supported: ['code'],
                code_challenge_methods_supported: ['S256'],
                client_id_metadata_document_supported: true,
                token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
            });
        }
        assert.equal(url.href, config.issuer + '/oauth/token');
        const form = new URLSearchParams(options.body);
        const authorization = new Headers(options.headers).get('Authorization');
        if (clientMetadataUrl) {
            assert.equal(authorization, null);
            assert.equal(form.get('client_id'), clientMetadataUrl);
            assert.equal(form.has('client_secret'), false);
        } else {
            assert.equal(authorization, 'Basic ' + Buffer.from('assistant:test-secret').toString('base64'));
        }
        assert.equal(form.get('resource'), resource);
        if (form.get('grant_type') === 'authorization_code') {
            assert.equal(form.get('code'), 'approved');
            assert.equal(form.get('code_verifier'), verifier);
            return Response.json({ access_token: 'initial', token_type: 'Bearer', refresh_token: 'rotate' });
        }
        assert.equal(form.get('grant_type'), 'refresh_token');
        assert.equal(form.get('refresh_token'), 'rotate');
        return Response.json({ access_token: 'refreshed', token_type: 'Bearer', refresh_token: 'rotated' });
    };

    const options = { serverUrl: resource, ...challenge, fetchFn };
    assert.equal(await auth(assistant, options), 'REDIRECT');
    assert.equal(consent.searchParams.get('client_id'), clientMetadataUrl ?? 'assistant');
    assert.equal(consent.origin + consent.pathname, config.issuer + '/oauth/authorize');
    assert.equal(consent.searchParams.get('redirect_uri'), redirectUrl);
    assert.equal(consent.searchParams.get('resource'), resource);
    assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
    assert.match(consent.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(consent.searchParams.get('scope'), challenge.scope);
    assert.equal(await auth(assistant, { ...options, authorizationCode: 'approved' }), 'AUTHORIZED');
    assert.equal(tokens.access_token, 'initial');
    assert.equal(await auth(assistant, options), 'AUTHORIZED');
    assert.equal(tokens.refresh_token, 'rotated');

    const tools = await request('/mcp', { authorization: 'Bearer ' + tokens.access_token }, list);
    assert.deepEqual((await tools.json()).result.tools.map(tool => tool.name), ['search_inventory']);
}

test('stateless requests use separate live scopes and only the exchanged credential reaches REST', async () => {
    let revoked = false;
    const request = start(async (input, options) => {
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
        return Response.json({ data: [{ merchant_id: 11, merchant_sku: 'ABC', internal_notes: 'private' }], total: 1 });
    });
    const tools = await Promise.all(['merchant', 'provider'].map(async token => {
        const response = await request('/mcp', { authorization: 'Bearer ' + token }, list);
        assert.equal(response.status, 200);
        return (await response.json()).result.tools.map(tool => tool.name);
    }));
    assert.deepEqual(tools, [['search_inventory'], ['list_merchants']]);

    const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_inventory', arguments: { query: 'ABC' } } };
    const result = await (await request('/mcp', { authorization: 'Bearer merchant' }, call)).json();
    assert.equal(result.result.structuredContent.items[0].sku, 'ABC');
    assert.doesNotMatch(JSON.stringify(result), /private|secret|api-11/);
    revoked = true;
    assert.equal((await request('/mcp', { authorization: 'Bearer merchant' }, call)).status, 401);
});

test('ambiguous routing and invalid upstream credentials fail closed without exposing secrets', async () => {
    const request = start(async (_url, options) => {
        switch (options.body.get('subject_token')) {
            case 'ambiguous': return exchange({ ...merchant, routing_service_providers: [{ id: 7 }, { id: 8 }] });
            case 'missing': return exchange({ ...merchant, routing_service_providers: [] });
            case 'slow': return new Response('secret', { status: 429, headers: { 'retry-after': '15' } });
            case 'upstream': throw Object.assign(new Error('secret'), { status: 415 });
            default: return new Response('secret', { status: 401 });
        }
    });
    for (const token of ['ambiguous', 'missing', 'broken', 'upstream']) {
        const response = await request('/mcp', { authorization: 'Bearer ' + token }, list);
        assert.equal(response.status, 502);
        assert.doesNotMatch(await response.text(), /secret/);
    }
    const response = await request('/mcp', { authorization: 'Bearer slow' }, list);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '15');
});

test('a timeout reading the issuer response is a gateway timeout without a sign-in challenge', async () => {
    const request = start(async () => new Response(new ReadableStream({
        start(controller) {
            controller.error(new DOMException('private issuer details', 'TimeoutError'));
        },
    })));

    const response = await request('/mcp', { authorization: 'Bearer merchant' }, list);
    assert.equal(response.status, 504);
    assert.equal(response.headers.has('www-authenticate'), false);
    assert.doesNotMatch(await response.text(), /private issuer details/);
});

test('an exchange configuration failure does not challenge a valid bearer', async () => {
    const request = start(async (_url, options) => {
        const error = options.body.get('subject_token');
        if (error === 'malformed') return new Response('private issuer details', { status: 400 });
        return Response.json({ error, error_description: 'private issuer details' }, { status: 400 });
    });

    for (const error of ['invalid_target', 'unsupported_grant_type', 'malformed']) {
        const response = await request('/mcp', { authorization: 'Bearer ' + error }, list);
        assert.equal(response.status, 502);
        assert.equal(response.headers.has('www-authenticate'), false);
        assert.doesNotMatch(await response.text(), /private issuer details/);
    }
    for (const error of ['invalid_grant', 'invalid_request', 'invalid_token']) {
        const response = await request('/mcp', { authorization: 'Bearer ' + error }, list);
        assert.equal(response.status, 401);
        assert.match(response.headers.get('www-authenticate'), /oauth-protected-resource/);
    }
});
