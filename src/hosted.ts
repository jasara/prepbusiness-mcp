import express, { type Request, type Response, type NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { PrepBusiness } from '@prepbusiness/sdk';
import { z } from 'zod';
import { createServer } from './server.js';

const scopes = ['inventory.view', 'merchants.view', 'warehouses.index', 'inbound_shipments.view', 'outbound_shipments.view'];
const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';
const id = z.number().int().positive();
const account = z.object({ id, scopes: z.array(z.string()).min(1) });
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

export function hostedApp(configuration: Configuration, request: typeof fetch = fetch) {
    const config = hostedConfig.parse(configuration);
    const app = express();
    app.disable('x-powered-by');
    const resource = config.publicOrigin + '/mcp';
    const metadata = config.publicOrigin + '/.well-known/oauth-protected-resource/mcp';
    const api = config.apiOrigin + '/api';
    const authorization = 'Basic ' + Buffer.from(encodeURIComponent(config.clientId) + ':' + encodeURIComponent(config.clientSecret)).toString('base64');

    app.get('/healthz', (_request, response) => response.sendStatus(204));
    app.use((incoming, response, next) => {
        response.set('Cache-Control', 'no-store');
        const origin = incoming.get('Origin');
        if (incoming.get('Host') !== new URL(config.publicOrigin).host ||
            (origin !== undefined && origin !== config.publicOrigin && !config.allowedOrigins.includes(origin))) {
            response.sendStatus(403);
            return;
        }
        next();
    });

    app.get(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'], (_request, response) => {
        response.json({
            resource, authorization_servers: [config.issuer], bearer_methods_supported: ['header'],
            scopes_supported: scopes, resource_name: 'PrepBusiness',
        });
    });

    function challenge(response: Response): void {
        response.set('WWW-Authenticate', 'Bearer resource_metadata="' + metadata + '", scope="' + scopes.join(' ') + '"');
        response.status(401).json({ error: 'invalid_token' });
    }

    app.post('/mcp', express.json({ limit: '64kb', inflate: false }), async (incoming, response) => {
        const token = incoming.get('Authorization')?.match(/^Bearer ([a-zA-Z0-9._~-]+)$/i)?.[1];
        if (!token) return challenge(response);
        if (!incoming.is('application/json') || Array.isArray(incoming.body)) {
            response.sendStatus(400);
            return;
        }

        const exchange = await request(config.issuer + '/oauth/token', {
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
            response.set('Retry-After', exchange.headers.get('retry-after') ?? '60').sendStatus(429);
            return;
        }
        if (exchange.status === 400) return challenge(response);
        if (!exchange.ok) {
            response.sendStatus(502);
            return;
        }

        const result = exchangeResult.safeParse(await exchange.json());
        if (!result.success || result.data.access_token === token) {
            response.sendStatus(502);
            return;
        }
        const [acting] = result.data.accounts;
        const context = acting.type === 'merchant'
            ? { type: acting.type, merchantId: acting.id, providerId: acting.routing_service_providers[0].id }
            : { type: acting.type, providerId: acting.id };

        const client = new PrepBusiness({
            baseUrl: api,
            accessToken: result.data.access_token,
            fetch: apiRequest => request(apiRequest, { signal: AbortSignal.timeout(15000) }),
        });
        const server = createServer(client, context, acting.scopes);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        try {
            await server.connect(transport);
            await transport.handleRequest(incoming, response, incoming.body);
        } finally {
            await server.close();
        }
    });
    app.all('/mcp', (_request, response) => response.set('Allow', 'POST').sendStatus(405));
    app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
        if (response.headersSent) return response.end();
        if (error instanceof SyntaxError) return response.sendStatus(400);
        if (error instanceof Error && 'status' in error && error.status === 413) return response.sendStatus(413);
        return response.sendStatus(502);
    });
    return app;
}
