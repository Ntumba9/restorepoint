import { getMetadataStorage } from 'class-validator';

/**
 * Request schemas derived from the validators that will reject the request.
 *
 * The alternative is a hand-written document or a second set of annotations,
 * and both drift: the day a field gains a `@MaxLength` or loses `@IsOptional`,
 * the document keeps describing the old rule and the client finds out from a
 * 400. Reading class-validator's own metadata means the published contract is
 * the code path that enforces it, so they cannot disagree.
 *
 * What this does not do: describe responses. There are no response DTOs to
 * derive them from, and inventing them would be the fabrication this project
 * refuses. Response bodies are described in prose in the document's own
 * description, and a client should read the handlers for shape.
 */
/** A class reference, spelled so the linter can see it is a constructor. */
export type ClassRef = new (...args: never[]) => unknown;

export interface JsonSchema {
  type?: string;
  format?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
}

interface ValidationMetadata {
  propertyName: string;
  name: string;
  constraints?: unknown[];
  target: ClassRef;
  each?: boolean;
}

const DESIGN_TYPE = 'design:type';

/** class-validator's storage, with the accessor that respects inheritance. */
function validationsFor(ctor: ClassRef): ValidationMetadata[] {
  const storage = getMetadataStorage() as unknown as {
    getTargetValidationMetadatas?: (
      target: ClassRef,
      targetSchema: string,
      always: boolean,
      strictGroups: boolean,
    ) => ValidationMetadata[];
    validationMetadatas: ValidationMetadata[];
  };
  if (typeof storage.getTargetValidationMetadatas === 'function') {
    return storage.getTargetValidationMetadatas(ctor, '', false, false);
  }
  return storage.validationMetadatas.filter((metadata) => {
    let proto = ctor.prototype as object | null;
    while (proto) {
      if ((proto as unknown) === (metadata.target as unknown)) return true;
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    return false;
  });
}

function baseType(ctor: ClassRef, property: string): JsonSchema {
  const designType = Reflect.getMetadata(DESIGN_TYPE, ctor.prototype, property) as
    (new () => unknown) | undefined;
  if (designType === String) return { type: 'string' };
  if (designType === Number) return { type: 'number' };
  if (designType === Boolean) return { type: 'boolean' };
  if (designType === Date) return { type: 'string', format: 'date-time' };
  if (designType === Array) return { type: 'array', items: {} };
  return {};
}

function applyConstraint(schema: JsonSchema, metadata: ValidationMetadata): JsonSchema {
  const first = metadata.constraints?.[0];
  switch (metadata.name) {
    case 'isInt':
      return { ...schema, type: 'integer' };
    case 'isNumber':
      return { ...schema, type: 'number' };
    case 'isString':
      return { ...schema, type: 'string' };
    case 'isBoolean':
      return { ...schema, type: 'boolean' };
    case 'isDate':
      return { ...schema, type: 'string', format: 'date-time' };
    case 'isUUID':
      return { ...schema, type: 'string', format: 'uuid' };
    case 'isEmail':
      return { ...schema, type: 'string', format: 'email' };
    case 'isUrl':
      return { ...schema, type: 'string', format: 'uri' };
    case 'isISO8601':
      return { ...schema, type: 'string', format: 'date-time' };
    case 'maxLength':
      return { ...schema, maxLength: Number(first) };
    case 'minLength':
      return { ...schema, minLength: Number(first) };
    case 'min':
      return { ...schema, minimum: Number(first) };
    case 'max':
      return { ...schema, maximum: Number(first) };
    case 'matches': {
      const pattern =
        first instanceof RegExp
          ? first.source
          : typeof first === 'object' && first !== null && 'regex' in first
            ? String((first as { regex: string }).regex)
            : undefined;
      return pattern ? { ...schema, pattern } : schema;
    }
    case 'isIn':
      return Array.isArray(first) ? { ...schema, enum: first } : schema;
    case 'isEnum': {
      const values = first as Record<string, unknown> | undefined;
      if (!values) return schema;
      const numericKeys = Object.keys(values).filter((key) => Number.isNaN(Number(key)));
      return { ...schema, enum: numericKeys.map((key) => values[key]) };
    }
    case 'isArray':
      return { ...schema, type: 'array', items: schema.items ?? {} };
    case 'arrayMinSize':
    case 'arrayMaxSize':
      return schema;
    default:
      return schema;
  }
}

/** The JSON Schema for one DTO class, or null when it carries no validators. */
export function schemaForDto(ctor: ClassRef | undefined): JsonSchema | null {
  if (!ctor || ctor === Object || ctor === String || ctor === Number || ctor === Boolean) {
    return null;
  }
  const metadata = validationsFor(ctor);
  if (metadata.length === 0) return null;

  const properties: Record<string, JsonSchema> = {};
  const required = new Set<string>();

  for (const entry of metadata) {
    if (entry.name === 'isOptional' || entry.name === 'isDefined') {
      if (entry.name === 'isDefined') required.add(entry.propertyName);
      continue;
    }
    const current = properties[entry.propertyName] ?? baseType(ctor, entry.propertyName);
    let next = applyConstraint(current, entry);
    if (entry.each) {
      next = { type: 'array', items: next };
    }
    properties[entry.propertyName] = next;
  }

  // A field with validators and no @IsOptional is required; class-validator
  // rejects undefined for it, and the document has to say the same.
  const optionalFields = new Set(
    metadata.filter((entry) => entry.name === 'isOptional').map((entry) => entry.propertyName),
  );
  for (const name of Object.keys(properties)) {
    if (!optionalFields.has(name)) required.add(name);
  }

  return {
    type: 'object',
    properties,
    required: [...required].sort(),
    // The API runs with whitelist and forbidNonWhitelisted, so an unknown field
    // is a 400 rather than something silently ignored.
    additionalProperties: false,
  };
}
