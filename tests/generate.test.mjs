import assert from 'node:assert/strict';
import test from 'node:test';
import { inputSchema } from '../dist/tool.js';
import { generateTools } from '../scripts/generate.mjs';

function definition() {
    return {
        scope: 'inventory.view',
        tools: [{ name: 'find_items', accounts: ['merchant'], description: 'Find items.' }],
        query: { search: 'q' },
        collection: 'items',
        fields: { label: 'title' },
    };
}

function operation() {
    return {
        operationId: 'list-items',
        'x-public': true,
        parameters: [{ in: 'query', name: 'q', schema: { type: 'string', maxLength: 5 } }],
        responses: { 200: { content: { 'application/json': { schema: {
            properties: { data: { type: 'array', items: { properties: {
                merchant_id: { type: 'integer' }, title: { type: 'string' },
            } } } },
        } } } } },
    };
}

function generate(get, mapping = definition()) {
    return generateTools({ paths: { '/items': { get } } }, { 'list-items': mapping });
}

test('only locally selected public operations generate tools and local JSON pointers respect private fields', () => {
    const get = operation();
    const unlisted = { ...operation(), operationId: 'list-other' };
    const mappings = { 'list-items': definition() };
    const data = get.responses[200].content['application/json'].schema.properties.data;
    const row = data.items;
    data.items = { allOf: [{ $ref: '#/components/schemas/entry' }] };
    const document = {
        paths: { '/items': { get }, '/unlisted': { get: unlisted } },
        components: { schemas: { entry: { $ref: '#/components/schemas/a~1b~0c' }, 'a/b~c': row } },
    };
    const tools = generateTools(document, mappings);
    assert.deepEqual(tools.map(tool => tool.name), ['find_items']);
    assert.equal(tools[0].path, '/items');
    assert.equal(inputSchema(tools[0]).safeParse({ search: '12345' }).success, true);
    assert.equal(inputSchema(tools[0]).safeParse({ search: '123456' }).success, false);

    row.properties.title['x-public'] = false;
    assert.throws(() => generateTools(document, mappings), /public scalar response field title/);
    get['x-public'] = false;
    assert.throws(() => generateTools(document, mappings), /public GET/);
});

test('the generator follows the operation ID and fails if it disappears or becomes ambiguous', () => {
    const get = operation();
    const mappings = { 'list-items': definition() };
    const document = { paths: { '/renamed': { get } } };
    assert.equal(generateTools(document, mappings)[0].path, '/renamed');

    document.paths['/other'] = { get };
    assert.throws(() => generateTools(document, mappings), /Duplicate.*list-items/);
    assert.throws(() => generateTools({ paths: {} }, mappings), /list-items/);
});

test('generation rejects missing, circular and external references', () => {
    for (const $ref of ['#/missing', '#/parameters/0', 'https://example.org/private.json']) {
        const get = operation();
        get.parameters = [{ $ref }];
        assert.throws(() => generateTools({ paths: { '/items': { get } }, parameters: get.parameters }, { 'list-items': definition() }), /reference/);
    }
});

test('generation rejects writes, duplicate names and unsafe account selection', () => {
    const get = operation();
    const mapping = definition();
    const mappings = { 'list-items': mapping };
    assert.throws(() => generateTools({ paths: { '/items': { post: get } } }, mappings), /public GET/);

    const other = { ...get, operationId: 'list-other' };
    const document = { paths: { '/items': { get }, '/other': { get: other } } };
    assert.throws(() => generateTools(document, { ...mappings, 'list-other': definition() }), /Duplicate MCP tool/);

    mapping.tools[0].selectMerchant = true;
    assert.throws(() => generate(get, mapping), /Only providers/);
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

    const mapping = definition();
    mapping.query.search = { key: 'q', description: 'Enter a label without dashes.', search: { minLength: 3, ignore: '-' } };
    const searchInput = inputSchema(generate(get, mapping)[0]);
    assert.equal(searchInput.shape.search.description, mapping.query.search.description);
    const filtered = searchInput.safeParse({ search: 'A--B' });
    assert.equal(filtered.success, false);
    assert.match(filtered.error.issues[0].message, /3 characters.*-/);
});

test('page cannot be a flag or override local pagination', () => {
    const get = operation();
    const mapping = definition();
    mapping.query = {};
    mapping.flags = { page: 'q' };
    assert.throws(() => generate(get, mapping), /page cannot be a flag/);

    mapping.flags = {};
    mapping.query = { page: 'q' };
    get.parameters[0].schema = { type: 'integer' };
    const page = get.responses[200].content['application/json'].schema.properties;
    for (const key of ['total', 'current_page', 'last_page']) page[key] = { type: 'integer' };
    assert.equal(generate(get, mapping)[0].inputs[0].type, 'page');
    mapping.localPageSize = 10;
    assert.throws(() => generate(get, mapping), /reserved input page/);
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
