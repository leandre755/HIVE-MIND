/**
 * utils/toolValidator.ts
 *
 * Global Tool validation logic to verify parameters against JSON Schema
 * before allowing tool execution. Employs Ajv for strict validation
 * and formats errors in a clear, natural language format for the LLM.
 */

import createAjv from 'ajv';
import { describeValue, readToolArguments, repairValue } from './toolArguments.js';

// `verbose` joint à chaque erreur la valeur reçue et le schéma attendu.
const ajv = new createAjv({ allErrors: true, strict: false, verbose: true });

export interface ToolDefParameter {
  type?: string;
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, unknown>;
}

export interface ToolDef {
  function?: {
    name?: string;
    parameters?: ToolDefParameter;
  };
}

/**
 * Retire les champs refusés dont la valeur est vide : le modèle remplit ainsi un champ facultatif
 * qu'il n'utilise pas. Un texte vide accepté par le schéma est une vraie valeur et reste.
 */
function withoutRejectedBlanks(
  args: Record<string, unknown>,
  errors: SchemaError[],
): Record<string, unknown> {
  const rejected = new Set(
    errors.map(({ instancePath, params }) =>
      instancePath ? instancePath.split('/')[1] : params.additionalProperty,
    ),
  );
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => !(rejected.has(key) && (value === null || value === '')),
    ),
  );
}

function prepareSchema(toolName: string, parameters: ToolDefParameter): Record<string, unknown> {
  const schema = { ...parameters } as Record<string, unknown>;

  // [FALLBACK] Dynamically remove 'name' constraint for browser_screenshot
  if (toolName === 'browser_screenshot' && Array.isArray(schema.required)) {
    schema.required = schema.required.filter((param) => param !== 'name');
  }

  // Enforce no additional properties to detect LLM hallucinations
  if (schema.type === 'object' && schema.additionalProperties === undefined) {
    schema.additionalProperties = false;
  }

  return schema;
}

interface SchemaError {
  readonly keyword: string;
  readonly params: Record<string, unknown>;
  readonly instancePath: string;
  readonly message?: string;
  readonly data?: unknown;
  readonly parentSchema?: { readonly properties?: Record<string, unknown> };
}

/** `/files/0/path` devient `files.0.path`. */
const readablePath = (path: string): string => path.slice(1).replaceAll('/', '.');

function describeExpected(property: unknown): string {
  const { type, description } = (property ?? {}) as { type?: unknown; description?: unknown };
  const parts = [type, description].filter((part) => typeof part === 'string' && part !== '');
  return parts.length > 0 ? ` Expected: ${parts.join(', ')}.` : '';
}

function formatSchemaError(error: SchemaError): string {
  const { keyword, params, instancePath, message, data, parentSchema } = error;
  const properties = new Map(Object.entries(parentSchema?.properties ?? {}));
  const location = instancePath ? ` in '${readablePath(instancePath)}'` : '';
  const name = readablePath(instancePath);

  switch (keyword) {
    case 'required': {
      const missing = String(params.missingProperty);
      return `The required parameter '${missing}' is missing${location}.${describeExpected(properties.get(missing))}`;
    }
    case 'additionalProperties': {
      const accepted = [...properties.keys()].join(', ') || 'none';
      return `An unexpected parameter '${String(params.additionalProperty)}' was provided${location}. Accepted parameters: ${accepted}.`;
    }
    case 'type':
      return `The parameter '${name}' type is expected as '${String(params.type)}' but received ${describeValue(data)}.`;
    case 'enum':
      return `The parameter '${name}' must be one of ${JSON.stringify(params.allowedValues)} but received ${describeValue(data)}.`;
    default:
      return `The parameter '${name}' ${message ?? 'is invalid'} but received ${describeValue(data)}.`;
  }
}

const inputError = (details: string): string =>
  `<tool_use_error>InputValidationError: ${details}</tool_use_error>`;

export interface ArgsValidation {
  readonly valid: boolean;
  readonly missing: string[];
  readonly schema: unknown;
  readonly formattedError?: string;
  /** Arguments à exécuter et à garder dans l'historique : toujours du JSON lisible. */
  readonly args: string;
}

const validators = new Map<string, ReturnType<typeof ajv.compile>>();

/** Les définitions d'outils sont recréées à chaque message : sans cache, Ajv les garderait toutes. */
function compileSchema(schema: Record<string, unknown>): ReturnType<typeof ajv.compile> {
  const key = JSON.stringify(schema);
  const validate = validators.get(key) ?? ajv.compile(schema);
  validators.set(key, validate);
  return validate;
}

/** Vérifie les arguments, après avoir corrigé les fautes de forme sans ambiguïté. */
export function validateToolArgs(
  toolName: string,
  toolArgs: string,
  toolDefs: ToolDef[],
): ArgsValidation {
  const parameters = toolDefs.find((t) => t.function?.name === toolName)?.function?.parameters;
  const parsed = readToolArguments(toolArgs);
  if (parsed.error !== undefined) {
    return {
      valid: false,
      missing: ['(unparseable JSON)'],
      schema: parameters ?? null,
      formattedError: inputError(parsed.error),
      args: '{}',
    };
  }

  if (!parameters) {
    return { valid: true, missing: [], schema: null, args: JSON.stringify(parsed.value) };
  }

  const schema = prepareSchema(toolName, parameters);
  const validate = compileSchema(schema);
  // Des arguments déjà valides ne sont jamais modifiés.
  let args = parsed.value;
  if (!validate(args)) {
    args = repairValue(args, parameters, parsed.hasReformattedNumber) as Record<string, unknown>;
    if (!validate(args)) {
      args = withoutRejectedBlanks(args, (validate.errors ?? []) as SchemaError[]);
      validate(args);
    }
  }
  if (!validate.errors) return { valid: true, missing: [], schema, args: JSON.stringify(args) };

  const errors = validate.errors as SchemaError[];
  return {
    valid: false,
    missing: errors
      .filter(({ keyword }) => keyword === 'required')
      .map(({ params }) => String(params.missingProperty)),
    schema,
    formattedError: inputError(errors.map(formatSchemaError).join(' ')),
    args: JSON.stringify(parsed.value),
  };
}
