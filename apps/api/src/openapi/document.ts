import { type INestApplication, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { type ClassRef, schemaForDto, type JsonSchema } from './dto-schema';

/**
 * The OpenAPI document, built from the running application rather than written
 * by hand.
 *
 * Every path comes from the controller metadata Nest itself dispatches on, and
 * every request body from the class-validator metadata that rejects a bad one.
 * Nothing here is a second description of the API that can fall behind it: if a
 * route is added, removed or moved, the document changes with it, and the
 * conformance test fails if the committed document and the application disagree.
 *
 * What is deliberately absent: response schemas. The handlers return Prisma
 * rows and hand-built objects with no response DTOs behind them, so any schema
 * here would be invented. The description says so instead of pretending.
 */
export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description: string };
  servers: { url: string; description: string }[];
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, JsonSchema>;
  };
  security: Record<string, string[]>[];
  paths: Record<string, Record<string, OperationObject>>;
}

interface OperationObject {
  operationId: string;
  summary: string;
  tags: string[];
  parameters?: ParameterObject[];
  requestBody?: { required: boolean; content: Record<string, { schema: JsonSchema }> };
  responses: Record<string, { description: string }>;
  security?: Record<string, string[]>[];
}

interface ParameterObject {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schema: JsonSchema;
}

/** Nest's RouteParamtypes, spelled out so a version bump cannot silently shift them. */
const PARAM_TYPE = {
  BODY: 3,
  QUERY: 4,
  PARAM: 5,
  HEADERS: 6,
} as const;

const METHOD_NAMES: Record<number, string> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
  [RequestMethod.OPTIONS]: 'options',
  [RequestMethod.HEAD]: 'head',
};

const PUBLIC_ROUTES = new Set(['get /v1/health']);

function normalisePath(...parts: (string | string[] | undefined)[]): string {
  const joined = parts
    .flat()
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('/')
    .replace(/\/+/g, '/');
  const withLeading = joined.startsWith('/') ? joined : `/${joined}`;
  const cleaned = withLeading.length > 1 ? withLeading.replace(/\/$/, '') : withLeading;
  // Nest spells a parameter `:id`; OpenAPI spells it `{id}`.
  return `/v1${cleaned === '/' ? '' : cleaned}`.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

export function buildOpenApiDocument(app: INestApplication, version: string): OpenApiDocument {
  const document: OpenApiDocument = {
    openapi: '3.0.3',
    info: {
      title: 'RestorePoint API',
      version,
      description: [
        'Backup and restore control plane: organisations, database instances, backup jobs,',
        'schedules, retention policies, restores with four-eyes approval, and the audit trail.',
        '',
        'This document is generated from the running application. Paths and parameters come',
        'from the controller metadata Nest dispatches on, and request bodies from the',
        'class-validator rules that reject a malformed request, so the contract cannot drift',
        'from the code without the conformance test failing.',
        '',
        'Response bodies are not described here. The handlers return database rows and',
        'hand-built objects with no response DTOs behind them, and a schema written by hand',
        'would be a guess that reads like a promise. Read the handlers, or the acceptance',
        'documents, for response shape.',
        '',
        'Authentication is a bearer access token from POST /v1/auth/login. Errors are',
        'JSON: { statusCode, message, error }.',
      ].join('\n'),
    },
    servers: [{ url: '/', description: 'This deployment' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {},
    },
    security: [{ bearerAuth: [] }],
    paths: {},
  };

  const modules = app.get(ModulesContainer);

  for (const moduleRef of modules.values()) {
    for (const wrapper of moduleRef.controllers.values()) {
      // The controller class, not its instance: the metadata lives on the
      // prototype, so the document can be built without starting the providers
      // (and therefore without a database).
      const { metatype } = wrapper;
      if (!metatype) continue;
      const controllerPath = (Reflect.getMetadata(PATH_METADATA, metatype) ?? '') as string;
      const prototype = metatype.prototype as Record<string, unknown>;

      for (const methodName of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[methodName] as ((...args: unknown[]) => unknown) | undefined;
        if (typeof handler !== 'function' || methodName === 'constructor') continue;
        const methodPath = Reflect.getMetadata(PATH_METADATA, handler) as
          string | string[] | undefined;
        const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as number | undefined;
        if (methodPath === undefined || requestMethod === undefined) continue;

        const httpMethod = METHOD_NAMES[requestMethod];
        if (!httpMethod) continue;
        const path = normalisePath(controllerPath, methodPath);

        const parameters: ParameterObject[] = [];
        const routeArgs = (Reflect.getMetadata(ROUTE_ARGS_METADATA, metatype, methodName) ??
          {}) as Record<string, { index: number; data?: unknown }>;
        // TypeScript's decorator metadata lands on the prototype under the
        // method name, not on the function itself.
        const paramTypes = (Reflect.getMetadata('design:paramtypes', prototype, methodName) ??
          []) as ClassRef[];

        let requestBody: OperationObject['requestBody'];
        for (const [key, value] of Object.entries(routeArgs)) {
          const type = Number(key.split(':')[0]);
          if (type === PARAM_TYPE.PARAM && typeof value.data === 'string') {
            parameters.push({
              name: value.data,
              in: 'path',
              required: true,
              schema: { type: 'string' },
            });
          }
          if (type === PARAM_TYPE.QUERY && typeof value.data === 'string') {
            parameters.push({
              name: value.data,
              in: 'query',
              required: false,
              schema: { type: 'string' },
            });
          }
          if (type === PARAM_TYPE.HEADERS && typeof value.data === 'string') {
            parameters.push({
              name: value.data,
              in: 'header',
              required: false,
              schema: { type: 'string' },
            });
          }
          if (type === PARAM_TYPE.BODY) {
            const schema = schemaForDto(paramTypes[value.index]);
            if (schema) {
              requestBody = {
                required: true,
                content: { 'application/json': { schema } },
              };
            }
          }
        }

        // Path parameters come from the template, whether or not a handler
        // decorator names them, because OpenAPI requires every one declared.
        for (const match of path.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
          const name = match[1] ?? '';
          if (!parameters.some((parameter) => parameter.in === 'path' && parameter.name === name)) {
            parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
          }
        }

        const key = `get /v1${controllerPath === '/' ? '' : controllerPath}`;
        const isPublic = PUBLIC_ROUTES.has(`${httpMethod} ${path}`);
        const operation: OperationObject = {
          operationId: `${methodName}${controllerPath.replace(/[^A-Za-z0-9]/g, '')}`,
          summary: `${httpMethod.toUpperCase()} ${path}`,
          tags: [controllerPath.replace(/^\//, '') || 'root'],
          responses: {
            [httpMethod === 'post' ? '201' : '200']: {
              description:
                'Success. The response body is not described in this document; see the handlers.',
            },
            '400': { description: 'The request failed validation.' },
            '401': { description: 'Missing or invalid access token.' },
            '403': { description: 'The token does not carry the required role.' },
            '404': { description: 'The resource does not exist in this organisation.' },
          },
          ...(isPublic ? { security: [] } : {}),
          ...(parameters.length > 0 ? { parameters } : {}),
          ...(requestBody ? { requestBody } : {}),
        };
        void key;

        document.paths[path] = document.paths[path] ?? {};
        document.paths[path][httpMethod] = operation;
      }
    }
  }

  // Stable output: a document that reorders itself on every run is a diff nobody
  // reads, and a conformance test that fails for no reason.
  const sortedPaths: Record<string, Record<string, OperationObject>> = {};
  for (const path of Object.keys(document.paths).sort()) {
    const operations = document.paths[path];
    if (!operations) continue;
    const sorted: Record<string, OperationObject> = {};
    for (const method of Object.keys(operations).sort()) {
      const operation = operations[method];
      if (operation) sorted[method] = operation;
    }
    sortedPaths[path] = sorted;
  }
  document.paths = sortedPaths;
  return document;
}
