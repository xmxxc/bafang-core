import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';

type Schema = z.core.JSONSchema.BaseSchema;

function variants(schema: Schema): Schema[] {
  return (schema.anyOf ?? schema.oneOf)?.flatMap(variants) ?? [schema];
}

function fieldSchemas(schema: Schema, key: PropertyKey): Schema[] {
  return variants(schema).flatMap(({ properties, items }) => {
    const field =
      typeof key === 'number'
        ? items
        : typeof key === 'string' && properties && Object.hasOwn(properties, key)
          ? properties[key]
          : undefined;
    return field && typeof field === 'object' && !Array.isArray(field) ? [field] : [];
  });
}

function describeVariant(schema: Schema): string {
  if (schema.enum) return `one of ${schema.enum.join(', ')}`;
  if (schema.const !== undefined) return String(schema.const);
  const min = schema.minimum ?? schema.minLength ?? schema.minItems;
  const max = schema.maximum ?? schema.maxLength ?? schema.maxItems;
  const expected =
    schema.format ??
    (schema.pattern ? 'the declared format' : schema.type) ??
    'the declared format';
  const units = schema.type === 'string' ? ' characters' : schema.type === 'array' ? ' items' : '';
  if (min !== undefined && max !== undefined) return `${schema.type}, ${min}..${max}${units}`;
  if (min !== undefined) return `${schema.type}, at least ${min}${units}`;
  if (max !== undefined) return `${schema.type}, at most ${max}${units}`;
  return String(expected);
}

export function invalidToolArguments(schema: Schema, issues: z.core.$ZodIssue[]): McpError {
  // Report array and object constraints before truncating detailed per-element errors.
  const details = [...issues]
    .sort((a, b) => a.path.length - b.path.length)
    .slice(0, 8)
    .map((issue) => {
      // Only paths declared by the tool are public. Ignore Zod's messages, unknown keys and input.
      const fields = issue.path.reduce<Schema[]>(
        (schemas, key) => schemas.flatMap((field) => fieldSchemas(field, key)),
        [schema],
      );
      const path = fields.length > 0 && issue.path.length > 0 ? issue.path.join('.') : 'arguments';
      const allowed = [...new Set(fields.flatMap(variants).map(describeVariant))].join(' or ');
      const message =
        issue.code === 'unrecognized_keys'
          ? 'contains unsupported fields'
          : issue.code === 'custom'
            ? (fields.find((field) => field.description)?.description ??
              'does not satisfy the tool constraints')
            : allowed
              ? `expected ${allowed}`
              : 'invalid value';
      return { path, message };
    });
  const explanation = [...new Set(details.map(({ path, message }) => `${path} (${message})`))];
  return new McpError(
    ErrorCode.InvalidParams,
    `Invalid tool arguments. ${explanation.join('. ')}`,
    {
      issues: details,
    },
  );
}
