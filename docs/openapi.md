# The API document

`docs/openapi.json` is generated from the application, not written by hand.

## What generates it

`npm run openapi:generate` builds the API, starts the Nest container without
initialising providers (no database, no listening port), walks every controller
the application registers, and writes the document.

- **Paths and parameters** come from the controller metadata Nest itself
  dispatches on (`PATH_METADATA`, `METHOD_METADATA`, `ROUTE_ARGS_METADATA`).
  A route that exists in the code exists in the document, and a route removed
  from the code disappears from it.
- **Request bodies** come from class-validator's metadata: the type comes from
  the `design:paramtypes` TypeScript emits, and the constraints from the
  decorators that will reject the request. `@MaxLength(120)` becomes
  `maxLength: 120`, `@Matches` becomes `pattern`, `@IsIn` becomes `enum`, and a
  field without `@IsOptional` is `required`. The published contract is therefore
  the code path that enforces it, and the two cannot disagree. Bodies are
  `additionalProperties: false` because the API runs with `whitelist` and
  `forbidNonWhitelisted`, so an unknown field is a 400 rather than something
  ignored.
- **Generated from the build output**, not from the sources: the DTO schemas
  depend on metadata TypeScript emits and a fast transpiler does not, so running
  it through `tsx` produces a document with no request bodies. That is why the
  script runs `node apps/api/dist/openapi/generate.js`.

## Why it cannot drift

`npm run test:integration:openapi` is part of the integration chain, so CI runs
it on every push and pull request. It:

1. reads the routes the HTTP router actually serves from the Express layer stack
   (a different source than the Nest metadata the document is built from) and
   fails if the two sets differ in either direction;
2. regenerates the document and fails if the committed `docs/openapi.json` is not
   byte-for-byte what the generator produces now, so a stale document is a red
   build rather than a surprise for a client;
3. checks every operation declares responses and every path parameter in the
   template is declared.

## What it does not contain

**Response schemas.** The handlers return database rows and hand-built objects
with no response DTOs behind them, so any schema would be invented. The
document's own description says so, and a client should read the handlers or the
acceptance documents for response shape. Adding response DTOs would be the work
that lets this section be deleted, and it is not done.

**Error bodies beyond the status codes.** The exception filter returns
`{ statusCode, message, error }`; the document names the statuses, not the shape.

## Regenerating

```bash
npm run openapi:generate   # build + write docs/openapi.json
npm run test:integration:openapi
```
