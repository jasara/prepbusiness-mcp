import assert from 'node:assert/strict';
import test from 'node:test';
import { inputSchema } from '../dist/tool.js';
import { generateTools } from '../scripts/generate.mjs';

function operation() {
    return {
        'x-public': true,
        'x-mcp': {
            scope: 'inventory.view',
            tools: [{ name: 'find_items', accounts: ['merchant'], description: 'Find items.' }],
            query: { search: 'q' },
            collection: 'items',
            fields: { label: 'title' },
        },
        parameters: [{ in: 'query', name: 'q', schema: { type: 'string', maxLength: 5 } }],
        responses: { 200: { content: { 'application/json': { schema: {
            properties: { data: { type: 'array', items: { properties: {
                merchant_id: { type: 'integer' }, title: { type: 'string' },
            } } } },
        } } } } },
    };
}

function generate(get) {
    return generateTools({ paths: { '/items': { get } } });
}

test('only public opt-ins generate tools and local JSON pointers respect private fields', () => {
    const get = operation();
    const unlisted = operation();
    delete unlisted['x-mcp'];
    const data = get.responses[200].content['application/json'].schema.properties.data;
    const row = data.items;
    data.items = { allOf: [{ $ref: '#/components/schemas/entry' }] };
    const document = {
        paths: { '/items': { get }, '/unlisted': { get: unlisted } },
        components: { schemas: { entry: { $ref: '#/components/schemas/a~1b~0c' }, 'a/b~c': row } },
    };
    const tools = generateTools(document);
    assert.deepEqual(tools.map(tool => tool.name), ['find_items']);
    assert.equal(tools[0].path, '/items');
    assert.equal(inputSchema(tools[0]).safeParse({ search: '12345' }).success, true);
    assert.equal(inputSchema(tools[0]).safeParse({ search: '123456' }).success, false);

    row.properties.title['x-public'] = false;
    assert.throws(() => generateTools(document), /public scalar response field title/);
    get['x-public'] = false;
    assert.throws(() => generateTools(document), /public GET/);
});

test('generation rejects missing, circular and external references', () => {
    for (const $ref of ['#/missing', '#/parameters/0', 'https://example.org/private.json']) {
        const get = operation();
        get.parameters = [{ $ref }];
        assert.throws(() => generateTools({ paths: { '/items': { get } }, parameters: get.parameters }), /reference/);
    }
});

test('generation rejects writes, duplicate names and unsafe account selection', () => {
    const get = operation();
    assert.throws(() => generateTools({ paths: { '/items': { post: get } } }), /public GET/);
    assert.throws(() => generateTools({ paths: { '/items': { get }, '/other': { get } } }), /Duplicate MCP tool/);

    get['x-mcp'].tools[0].selectMerchant = true;
    assert.throws(() => generate(get), /Only providers/);
});

test('text length errors use the constraints and leave the field description for discovery', () => {
    const get = operation();
    const description = 'Find an item by label.';
    const schema = get.parameters[0].schema;
    Object.assign(schema, { description, minLength: 4 });
    const input = inputSchema(generate(get)[0]);
    assert.equal(input.shape.search.description, description);
    const short = input.safeParse({ search: 'ABC' });
    assert.equal(short.success, false);
    assert.match(short.error.issues[0].message, /4 characters/);

    schema['x-mcp-search'] = { minLength: 3, ignore: '-' };
    const filtered = inputSchema(generate(get)[0]).safeParse({ search: 'A--B' });
    assert.equal(filtered.success, false);
    assert.match(filtered.error.issues[0].message, /3 characters.*-/);
});

test('page cannot be a flag or override local pagination', () => {
    const get = operation();
    get['x-mcp'].query = {};
    get['x-mcp'].flags = { page: 'q' };
    assert.throws(() => generate(get), /page cannot be a flag/);

    get['x-mcp'].flags = {};
    get['x-mcp'].query = { page: 'q' };
    get.parameters[0].schema = { type: 'integer' };
    const page = get.responses[200].content['application/json'].schema.properties;
    for (const key of ['total', 'current_page', 'last_page']) page[key] = { type: 'integer' };
    assert.equal(generate(get)[0].inputs[0].type, 'page');
    get['x-mcp'].localPageSize = 10;
    assert.throws(() => generate(get), /reserved input page/);
});

test('generation rejects drift in query parameters and response shapes', () => {
    const get = operation();
    get.parameters.push({ in: 'query', name: 'extra', required: true });
    assert.throws(() => generate(get), /Missing required query parameter extra/);

    get.parameters = [];
    assert.throws(() => generate(get), /query parameter q/);

    const changed = operation();
    changed.responses[200].content['application/json'].schema.properties.data.items.properties.title = { type: 'object' };
    assert.throws(() => generate(changed), /public scalar response field title/);
});
