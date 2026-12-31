import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import specification from '@prepbusiness/sdk/openapi.json' with { type: 'json' };
import definitions from '../tools.json' with { type: 'json' };

const name = z.string().regex(/^[a-z][a-zA-Z0-9_]*$/);
const mapping = z.record(name, z.string().min(1));
const searchConstraints = z.strictObject({
    minLength: z.int().positive(),
    ignore: z.string().min(1),
});
const queryParameter = z.union([
    z.string().min(1),
    z.strictObject({ key: z.string().min(1), description: z.string().min(1).optional(), search: searchConstraints }),
]);
const toolMapping = z.strictObject({
    scope: z.string().regex(/^[a-z_]+\.(view|index)$/),
    tools: z.array(z.strictObject({
        name,
        accounts: z.array(z.enum(['merchant', 'service_provider'])).min(1),
        selectMerchant: z.boolean().default(false),
        description: z.string().min(1),
    })).min(1),
    query: z.record(name, queryParameter).default({}),
    flags: mapping.default({}),
    fixedQuery: z.record(name, z.int().positive()).default({}),
    localPageSize: z.int().positive().optional(),
    collection: name,
    fields: mapping,
});

function types(schema) {
    return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function queryInput(input, parameter, take) {
    const { key, description, search } = typeof parameter === 'string' ? { key: parameter } : parameter;
    const schema = take(key);
    const page = input === 'page';
    if (page && search) throw new Error('Search constraints require a text input');
    const supported = page ? types(schema).includes('integer') : schema.type === 'string';
    if (!supported) throw new Error('Unsupported query schema for ' + key);

    const minimum = Math.max(search?.minLength ?? 1, (page ? schema.minimum : schema.minLength) ?? 1);
    const limit = page ? Number.MAX_SAFE_INTEGER : 200;
    const maximum = Math.min(limit, (page ? schema.maximum : schema.maxLength) ?? limit);
    if (minimum > maximum) throw new Error('Unsatisfiable bounds for ' + key);

    return { input, key, type: page ? 'page' : 'text', description: description ?? schema.description, minimum, maximum, search };
}

function inputsFor(parameters, config, resolve) {
    const query = new Map();
    for (const entry of parameters) {
        const parameter = resolve(entry);
        if (parameter.in === 'query') query.set(parameter.name, parameter);
        else if (parameter.required) throw new Error('Unsupported required parameter ' + parameter.name);
    }

    function take(key) {
        const parameter = query.get(key);
        if (!parameter || parameter['x-public'] === false) throw new Error('Missing or duplicate public query parameter ' + key);
        query.delete(key);
        return resolve(parameter.schema);
    }

    const inputs = Object.entries(config.query).map(([input, parameter]) => queryInput(input, parameter, take));
    for (const [input, key] of Object.entries(config.flags)) {
        if (input === 'page') throw new Error('page cannot be a flag');
        const required = query.get(key)?.required;
        const schema = take(key);
        if (required || schema.type !== 'string') throw new Error('Expected optional string flag ' + key);
        inputs.push({ input, key, type: 'flag', description: schema.description });
    }

    for (const [key, value] of Object.entries(config.fixedQuery)) {
        const schema = take(key);
        if (schema.type !== 'integer' || value < schema.minimum || value > schema.maximum) {
            throw new Error('Invalid fixed query value for ' + key);
        }
    }
    for (const parameter of query.values()) {
        if (parameter.required) throw new Error('Missing required query parameter ' + parameter.name);
    }

    const names = new Set(['merchantId', 'providerId']);
    if (config.localPageSize) names.add('page');
    for (const { input } of inputs) {
        if (names.has(input)) throw new Error('Duplicate or reserved input ' + input);
        names.add(input);
    }
    return inputs;
}

function checkResponse(operation, config, resolve) {
    function properties(schema) {
        const target = resolve(schema);
        return Object.assign({}, ...(target.allOf ?? []).map(properties), target.properties);
    }

    const response = resolve(operation.responses[200]);
    const page = properties(response.content['application/json'].schema);
    const data = resolve(page.data);
    if (data.type !== 'array') throw new Error('Expected a data array');

    const row = properties(data.items);
    const fields = new Set(Object.values(config.fields));
    if (!fields.size) throw new Error('Expected an explicit field projection');
    const checksMerchant = config.tools.some(tool => tool.selectMerchant || tool.accounts.includes('merchant'));
    if (checksMerchant && (!row.merchant_id || resolve(row.merchant_id).type !== 'integer')) {
        throw new Error('Expected a public integer merchant_id');
    }

    const scalars = new Set(['string', 'number', 'integer', 'boolean', 'null']);
    for (const key of fields) {
        if (!row[key] || resolve(row[key])['x-public'] === false || !types(resolve(row[key])).every(type => scalars.has(type))) {
            throw new Error('Expected a public scalar response field ' + key);
        }
    }

    if (config.query.page) {
        for (const key of ['total', 'current_page', 'last_page']) {
            if (!page[key] || resolve(page[key]).type !== 'integer') throw new Error('Missing pagination field ' + key);
        }
    }
}

function operationTools(path, item, config, resolve) {
    const operation = item.get;
    const collectionPath = /^\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/.test(path);
    if (operation['x-public'] !== true || !collectionPath || operation.requestBody) {
        throw new Error('Only public GET collections are supported');
    }

    const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
    const inputs = inputsFor(parameters, config, resolve);
    checkResponse(operation, config, resolve);

    return config.tools.map(tool => {
        if (tool.selectMerchant && tool.accounts.includes('merchant')) throw new Error('Only providers can select a merchant');

        return {
            ...tool, path, scope: config.scope, inputs, fixedQuery: config.fixedQuery,
            collection: config.collection, fields: config.fields, localPageSize: config.localPageSize,
        };
    });
}

export function generateTools(document, mappings) {
    function resolve(schema) {
        const seen = new Set();
        while (schema.$ref !== undefined) {
            const pointer = decodeURIComponent(schema.$ref);
            if (!pointer.startsWith('#/') || seen.has(pointer)) throw new Error('Invalid bundled reference ' + pointer);
            seen.add(pointer);
            schema = document;
            for (const part of pointer.slice(2).split('/')) {
                const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
                if (!Object.hasOwn(schema, key)) throw new Error('Unknown reference ' + pointer);
                schema = schema[key];
            }
        }
        return schema;
    }

    const operations = new Map();
    for (const [path, item] of Object.entries(document.paths)) {
        const id = item.get?.operationId;
        if (!id || !Object.hasOwn(mappings, id)) continue;
        if (operations.has(id)) throw new Error('Duplicate GET operation ID ' + id);
        operations.set(id, { path, item });
    }

    const tools = new Map();
    for (const [id, mapping] of Object.entries(mappings)) {
        const operation = operations.get(id);
        if (!operation) throw new Error('Missing public GET operation ' + id);

        const { path, item } = operation;
        try {
            const config = toolMapping.parse(mapping);
            for (const tool of operationTools(path, item, config, resolve)) {
                if (tools.has(tool.name)) throw new Error('Duplicate MCP tool ' + tool.name);
                tools.set(tool.name, tool);
            }
        } catch (error) {
            throw new Error('GET ' + path + ' (' + id + '): ' + error.message, { cause: error });
        }
    }
    if (!tools.size) throw new Error('No public MCP tools found');
    return [...tools.values()];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const tools = generateTools(specification, definitions);
    const paths = [...new Set(tools.map(tool => tool.path))].map(path => JSON.stringify(path));
    const source = '// Generated by npm run generate from public OpenAPI operations.\n'
        + "import type { Tool } from './tool.js';\n"
        + 'export const tools: Tool<' + paths.join(' | ') + '>[] = ' + JSON.stringify(tools, null, 4) + ';\n';
    writeFileSync(new URL('../src/tools.generated.ts', import.meta.url), source);
}
