#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PrepBusiness } from '@prepbusiness/sdk';
import { accountSchema, createServer } from './server.js';

const { PREPBUSINESS_API_URL: baseUrl, PREPBUSINESS_TOKEN: accessToken,
    PREPBUSINESS_ACCOUNT_TYPE: type, PREPBUSINESS_PROVIDER_ID: providerId,
    PREPBUSINESS_MERCHANT_ID: merchantId } = process.env;

if (!baseUrl || !accessToken) throw new Error('Set PREPBUSINESS_API_URL and PREPBUSINESS_TOKEN');
const account = accountSchema.parse({
    type, providerId: Number(providerId),
    ...(merchantId !== undefined ? { merchantId: Number(merchantId) } : {}),
});
const server = createServer(new PrepBusiness({ baseUrl, accessToken }), account);
await server.connect(new StdioServerTransport());
