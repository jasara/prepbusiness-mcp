import { hostedApp, hostedConfig } from './hosted.js';
import { z } from 'zod';

const config = hostedConfig.safeParse({
    publicOrigin: process.env.MCP_PUBLIC_ORIGIN,
    issuer: process.env.PREPBUSINESS_ISSUER,
    apiOrigin: process.env.PREPBUSINESS_API_ORIGIN,
    clientId: process.env.MCP_EXCHANGE_CLIENT_ID,
    clientSecret: process.env.MCP_EXCHANGE_CLIENT_SECRET,
    allowedOrigins: process.env.MCP_ALLOWED_ORIGINS?.split(',').map(origin => origin.trim()),
});
if (!config.success) throw new Error('Check hosted MCP configuration and HTTPS origins');
const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? 8080);
const listener = hostedApp(config.data).listen(port, process.env.HOST ?? '127.0.0.1');
listener.requestTimeout = 30000;
listener.headersTimeout = 10000;
process.on('SIGTERM', () => listener.close());
