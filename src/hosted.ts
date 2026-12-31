import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { PrepBusiness } from '@prepbusiness/sdk';
import { z } from 'zod';
import { createServer } from './server.js';
import { tools } from './tools.generated.js';

export const scopes = [...new Set(tools.map(tool => tool.scope))].sort();
const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';
const id = z.number().int().positive();
const account = z.object({ id, scopes: z.array(z.string()).min(1) });
const rejectedSubject = z.object({ error: z.enum(['invalid_request', 'invalid_grant', 'invalid_token']) });
const maxBodyBytes = 64 * 1024;
const exchangeResult = z.object({
    access_token: z.string().min(1),
    token_type: z.literal('Bearer'),
    issued_token_type: z.literal(accessTokenType),
    expires_in: z.number().int().min(1).max(60),
    accounts: z.tuple([z.discriminatedUnion('type', [
        account.extend({ type: z.literal('merchant'), routing_service_providers: z.tuple([z.object({ id })]) }),
        account.extend({ type: z.literal('service_provider') }),
    ])]),
});

const httpsOrigin = z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
});
export const hostedConfig = z.object({
    publicOrigin: httpsOrigin,
    issuer: httpsOrigin,
    apiOrigin: httpsOrigin,
    clientId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    clientSecret: z.string().min(1),
    allowedOrigins: z.array(httpsOrigin).default([]),
});
type Configuration = z.infer<typeof hostedConfig>;

interface Bindings {
    MCP_PUBLIC_ORIGIN: string;
    PREPBUSINESS_ISSUER: string;
    PREPBUSINESS_API_ORIGIN: string;
    MCP_EXCHANGE_CLIENT_ID: string;
    MCP_EXCHANGE_CLIENT_SECRET: string;
    MCP_ALLOWED_ORIGINS?: string;
}

export default {
    fetch(request: Request, env: Bindings): Promise<Response> | Response {
        const configuration = hostedConfig.safeParse({
            publicOrigin: env.MCP_PUBLIC_ORIGIN,
            issuer: env.PREPBUSINESS_ISSUER,
            apiOrigin: env.PREPBUSINESS_API_ORIGIN,
            clientId: env.MCP_EXCHANGE_CLIENT_ID,
            clientSecret: env.MCP_EXCHANGE_CLIENT_SECRET,
            allowedOrigins: env.MCP_ALLOWED_ORIGINS?.split(',').map(origin => origin.trim()),
        });
        if (!configuration.success) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
        return handleRequest(request, configuration.data, fetch);
    },
};

function challenge(metadata: string) {
    return Response.json({ error: 'invalid_token' }, {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer resource_metadata="' + metadata + '", scope="' + scopes.join(' ') + '"' },
    });
}

// Bound the stream even if a client omits Content-Length.
async function readBody(request: Request): Promise<object | Response> {
    const encoding = request.headers.get('content-encoding')?.toLowerCase();
    if (encoding && encoding !== 'identity') return new Response(null, { status: 415 });
    const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json' || !request.body) return new Response(null, { status: 400 });
    if (Number(request.headers.get('content-length')) > maxBodyBytes) return new Response(null, { status: 413 });

    const reader = request.body.getReader();
    const bytes = new Uint8Array(maxBodyBytes);
    let size = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (size + chunk.value.byteLength > maxBodyBytes) {
                await reader.cancel();
                return new Response(null, { status: 413 });
            }
            bytes.set(chunk.value, size);
            size += chunk.value.byteLength;
        }

        const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
        if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch {
        return new Response(null, { status: 400 });
    }
    return new Response(null, { status: 400 });
}

export async function handleRequest(request: Request, configuration: Configuration, sendRequest: typeof fetch) {
    try {
        const response = await route(request, configuration, sendRequest);
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } catch (error) {
        const status = error instanceof DOMException && error.name === 'TimeoutError' ? 504 : 502;
        return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
    }
}

async function route(request: Request, configuration: Configuration, sendRequest: typeof fetch) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (url.origin !== configuration.publicOrigin ||
        (origin !== null && origin !== configuration.publicOrigin && !configuration.allowedOrigins.includes(origin))) {
        return new Response(null, { status: 403 });
    }

    const resource = configuration.publicOrigin + '/mcp';
    const discovery = '/.well-known/oauth-protected-resource';
    if (request.method === 'GET') {
        if (url.pathname === '/healthz') return new Response(null, { status: 204 });
        if (url.pathname === discovery || url.pathname === discovery + '/mcp') {
            return Response.json({
                resource, authorization_servers: [configuration.issuer], bearer_methods_supported: ['header'],
                scopes_supported: scopes, resource_name: 'PrepBusiness',
            });
        }
    }
    if (url.pathname !== '/mcp') return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });

    const metadata = configuration.publicOrigin + discovery + '/mcp';
    const token = request.headers.get('Authorization')?.match(/^Bearer ([a-zA-Z0-9._~-]+)$/i)?.[1];
    if (!token) return challenge(metadata);
    const body = await readBody(request);
    if (body instanceof Response) return body;

    const result = await exchangeToken(configuration, token, metadata, sendRequest);
    if (result instanceof Response) return result;
    const [acting] = result.accounts;
    const accountContext = acting.type === 'merchant'
        ? { type: acting.type, merchantId: acting.id, providerId: acting.routing_service_providers[0].id }
        : { type: acting.type, providerId: acting.id };

    const client = new PrepBusiness({
        baseUrl: configuration.apiOrigin + '/api',
        accessToken: result.access_token,
        fetch: apiRequest => sendRequest(apiRequest, { signal: AbortSignal.timeout(15000) }),
    });
    const server = createServer(client, accountContext, acting.scopes);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
        await server.connect(transport);
        return await transport.handleRequest(request, { parsedBody: body });
    } finally {
        await server.close();
    }
}

async function exchangeToken(configuration: Configuration, token: string, metadata: string, sendRequest: typeof fetch) {
    const api = configuration.apiOrigin + '/api';
    const authorization = 'Basic ' + btoa(encodeURIComponent(configuration.clientId) + ':' + encodeURIComponent(configuration.clientSecret));
    const exchange = await sendRequest(configuration.issuer + '/oauth/token', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: authorization, Accept: 'application/json' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
            subject_token_type: accessTokenType, subject_token: token, resource: api,
        }),
        signal: AbortSignal.timeout(10000),
    });
    if (exchange.status === 429) {
        return new Response(null, { status: 429, headers: { 'Retry-After': exchange.headers.get('retry-after') ?? '60' } });
    }
    const payload: unknown = await exchange.json();
    if (!exchange.ok) {
        // RFC 8693 uses invalid_request for a rejected subject. A bad target needs an operator.
        if (exchange.status === 400 && rejectedSubject.safeParse(payload).success) {
            return challenge(metadata);
        }

        return new Response(null, { status: 502 });
    }

    const result = exchangeResult.safeParse(payload);
    if (!result.success || result.data.access_token === token) {
        return new Response(null, { status: 502 });
    }
    return result.data;
}
