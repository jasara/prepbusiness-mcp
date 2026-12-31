import type { paths } from '@prepbusiness/sdk';
import { z } from 'zod';

type Input = { input: string; key: string; description?: string } & (
    | { type: 'flag' }
    | { type: 'page'; minimum: number; maximum: number }
    | { type: 'text'; minimum: number; maximum: number; search?: { minLength: number; ignore: string } }
);

export interface Tool<Path extends keyof paths = keyof paths> {
    name: string;
    description: string;
    path: Path;
    scope: string;
    accounts: ('merchant' | 'service_provider')[];
    selectMerchant: boolean;
    inputs: Input[];
    fixedQuery: Record<string, number>;
    localPageSize?: number;
    collection: string;
    fields: Record<string, string>;
}

type Argument = string | number | boolean;
type Arguments = Record<string, Argument>;

// Laravel's Str::trim also strips invisible characters that JavaScript trim() keeps.
const apiWhitespace = /[\p{White_Space}\0\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2060-\u2065\u206a-\u206f\u2800\u3164\ufeff\uffa0\u{1d159}\u{1d173}-\u{1d17a}\u{e0020}]+/gu;

function trimApiInput(value: string): string {
    return value.replace(apiWhitespace, (run: string, offset: number) =>
        offset === 0 || offset + run.length === value.length ? '' : run);
}

function inputField(parameter: Input) {
    if (parameter.type === 'flag') return z.boolean().default(false);

    const { minimum, maximum } = parameter;
    if (parameter.type === 'page') return z.int().min(minimum).max(maximum).default(minimum);

    const { search } = parameter;
    const field = z.string().overwrite(trimApiInput).min(minimum, { abort: true }).max(maximum);
    if (!search) return field;

    // Count Unicode characters like mb_strlen, preserving the original query for the index.
    return field.refine(value => [...value].filter(character => !search.ignore.includes(character)).length >= search.minLength,
        `Enter at least ${search.minLength} characters excluding ${[...search.ignore].join(' and ')}`);
}

export function inputSchema(tool: Tool) {
    const shape: Record<string, z.ZodType<Argument>> = {};
    if (tool.selectMerchant) shape.merchantId = z.int().positive();
    if (tool.localPageSize) shape.page = z.int().positive().default(1);

    for (const parameter of tool.inputs) {
        const field = inputField(parameter);
        shape[parameter.input] = parameter.description ? field.describe(parameter.description) : field;
    }
    return z.strictObject(shape);
}

export function queryFor(tool: Tool, toolArguments: Arguments) {
    const query: Record<string, string | number> = { ...tool.fixedQuery };
    for (const { input, key, type } of tool.inputs) {
        const value = toolArguments[input];
        if (type === 'flag') {
            if (value) query[key] = '1';
        } else if (typeof value === 'number' || typeof value === 'string') {
            query[key] = value;
        }
    }
    return query;
}

const collection = z.object({
    data: z.array(z.record(z.string(), z.unknown())),
    current_page: z.int().optional(),
    last_page: z.int().optional(),
    total: z.int().optional(),
});
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export function project(tool: Tool, body: unknown, toolArguments: Arguments, merchantId?: number) {
    const result = collection.parse(body);
    if (merchantId !== undefined && result.data.some(row => row.merchant_id !== merchantId)) {
        throw new Error('PrepBusiness returned a different merchant. Results withheld.');
    }

    let rows = result.data;
    let pagination: Record<string, Argument | undefined> = {};
    if (tool.localPageSize) {
        const page = z.int().positive().parse(toolArguments.page);
        const start = (page - 1) * tool.localPageSize;
        pagination = { page, total: rows.length };
        rows = rows.slice(start, start + tool.localPageSize);
    } else if (tool.inputs.some(parameter => parameter.type === 'page')) {
        pagination = { page: result.current_page ?? toolArguments.page, lastPage: result.last_page, total: result.total };
    }

    const fields = Object.entries(tool.fields);
    const projected = rows.map(row => Object.fromEntries(fields
        .filter(([, key]) => Object.hasOwn(row, key))
        .map(([name, key]) => [name, scalar.parse(row[key])])));

    return { ...pagination, [tool.collection]: projected };
}
