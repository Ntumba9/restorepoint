# @restorepoint/web

The operational dashboard: a Next.js App Router application that reads the API
and shows what it returned. It is the first slice of Phase 12 in
`docs/roadmap.md`, not the whole of it.

## What it shows

| Page              | Reads                                            |
| ----------------- | ------------------------------------------------ |
| `/`               | `GET /v1/database-instances`, `GET /v1/restores` |
| `/instances`      | `GET /v1/database-instances`                     |
| `/instances/{id}` | `GET /v1/database-instances/{id}` and `.../rpo`  |
| `/restores`       | `GET /v1/restores`                               |
| `/login`          | posts to this app's own `/api/session`           |

Every number and every row comes from a request the API answered. There are no
sample rows, no cached figures and no placeholders: when the API cannot be
reached the page says so, and when a list is empty the page says that instead of
rendering an empty table that looks like missing data.

## How a session works

1. The sign-in form posts the email and password to `/api/session`, a route
   handler in this application. The browser never calls the API's auth routes.
2. The handler calls `POST /v1/auth/login`, then `GET /v1/auth/me` to learn which
   organisation the session works in, and sets four `httpOnly` cookies:
   `rp_access`, `rp_refresh`, `rp_org` and `rp_org_name`.
3. Server components call the API through `sessionFetch`, which reads those
   cookies and sends `authorization` and `x-organisation-id`. The access token is
   never exposed to browser JavaScript.
4. Signing out calls `DELETE /api/session`, which clears all four cookies. It
   does not call the API's logout route, so the session behind the refresh token
   stays live until it expires. That is a gap, listed below.

`GET /v1/auth/me` is the one authenticated route that does not take
`x-organisation-id`, because it exists to tell a client what to put there. It was
added with this dashboard: before it, a client had no way to learn its
organisation id from the API, and the integration tests read it out of the
database instead.

## Running it

```bash
npm run build:packages
npm run build
npm run build:web
API_URL=http://localhost:3000 npm run dev --workspace apps/web
```

`API_URL` is where the API listens. Without it the pages fail loudly rather than
guessing a default.

## What it does not do

- No write actions. Registering an instance, starting a restore and changing a
  retention policy are still API calls.
- No charts, no trends and no metrics view. The observability surface is logs and
  CloudWatch EMF metrics, documented in `docs/hardening-phase-two.md`.
- No audit view, no member management, no organisation switching. The first
  organisation on the account is used and the rest are ignored.
- No CSRF protection on `/api/session`. It relies on `SameSite=Lax` cookies and a
  JSON content type, which blocks a cross-site form post but is not a substitute
  for a token.
- No browser-level end to end test. The integration test drives the real pages
  over HTTP and asserts on the HTML they return; it does not run JavaScript in a
  browser, so the client-side sign-in form is exercised through the route
  handler it posts to, not through a click.
- No access token refresh. A session that outlives the 15-minute access token
  sends the user back to sign in, even though the refresh cookie is still valid.

## The test

`npm run test:integration:dashboard` builds both applications and then runs
`test/dashboard.integration.ts`: an embedded PostgreSQL with the real migrations,
the real API process, the real Next.js server, and HTTP requests against the
pages. It checks the signed-out redirect, the sign-in round trip, the httpOnly
access cookie, the organisation resolved at sign-in, the empty state, a row the
API actually returned, a missing instance reported as missing, and that signing
out clears the session cookies.
