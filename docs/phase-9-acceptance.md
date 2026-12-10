# Phase 9 acceptance: CI/CD automation

Status: **the pipeline is built and green on `main`. The Docker images build and
scan on GitHub Actions; they have never been built anywhere else, because no
Docker daemon exists in the development sandbox. Nothing has been deployed: no
AWS account is attached to this repository, so the deploy workflow is written,
gated and unexecuted.**

## What was built

**Workflows** (`.github/workflows/`)

| Workflow     | Trigger                  | Jobs                                                                                                                     |
| ------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `ci.yml`     | push to `main`, every PR | `secrets`, `static`, `unit`, `integration`, `images`, `dependencies`, `dependency-review`, `terraform`, `terraform-plan` |
| `deploy.yml` | `workflow_dispatch` only | one approval-gated job that builds, pushes to ECR and stops                                                              |

**`ci.yml` jobs, and what each one proves**

| Job                 | What it does                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secrets`           | gitleaks over full history plus a credential-shaped-literal grep, with test fakes excluded by name                                                                   |
| `static`            | `npm ci`, `typecheck`, `eslint`, `prettier --check` across every workspace                                                                                           |
| `unit`              | 23 pure-function tests (`node --test` through `tsx`, no new dependency): the environment contract, the backup failure/backoff policy, the `pg_restore --list` parser |
| `integration`       | the seven integration suites against a real PostgreSQL 19, with real `pg_dump`/`pg_restore` installed from the PostgreSQL apt repository                             |
| `images`            | builds the API and worker images on the runner's Docker, smoke-tests the API image against a PostgreSQL service container, scans both with Trivy                     |
| `dependencies`      | `npm audit --omit=dev`: a critical advisory fails the job, high advisories are written to the job summary                                                            |
| `dependency-review` | on pull requests only: fails a PR that introduces a critically vulnerable dependency                                                                                 |
| `terraform`         | `terraform fmt -check -recursive` and `terraform validate` on all eleven configurations (Phase 8, unchanged)                                                         |
| `terraform-plan`    | `plan` for dev and prod, skipped until `vars.AWS_PLAN_ROLE_ARN` exists                                                                                               |

**Container images.** `apps/api/Dockerfile` and `apps/worker/Dockerfile` are
multi-stage builds from the repository root (npm workspaces need the whole
tree). Both run as an unprivileged user (uid 10001), set `NODE_ENV=production`,
and start the compiled entrypoint. The worker image additionally installs
`postgresql-client` and asserts at build time that `pg_dump` and `pg_restore`
are present, because the worker shells out to them.

**Dependency updates.** `.github/dependabot.yml` opens weekly pull requests for
npm (grouped: AWS SDK, Nest, dev dependencies), GitHub Actions, both Dockerfiles
and the Terraform compute module. Every one of them runs the full `ci` workflow.

**Deploy gate.** `deploy.yml` runs only on `workflow_dispatch`, requires the
operator to type `deploy`, binds the prod path to the `production` GitHub
environment, assumes a role through OIDC (no stored AWS keys), pushes images to
ECR and prints the image references for the Terraform variables. It does not
apply Terraform and does not run migrations.

## How it was verified

**Locally, in the development sandbox (no Docker daemon):**

| Check                                         | Result                                                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                           | passes for every workspace                                                                                                                                 |
| `npm run lint`                                | passes (eslint strict, no `any`)                                                                                                                           |
| `npm run format:check`                        | passes                                                                                                                                                     |
| `npm run test:unit`                           | 23 tests, 4 suites, 0 failures                                                                                                                             |
| `npm run test:integration` (all seven suites) | all pass against embedded PostgreSQL 19 with real `pg_dump`/`pg_restore` 19                                                                                |
| `terraform fmt -check -recursive`, `validate` | pass on all eleven configurations (unchanged from Phase 8)                                                                                                 |
| image build steps, executed without Docker    | `npm ci`, `build:packages`, app builds, then the API booted against a real PostgreSQL and answered `/v1/health` with `{"status":"ok",...,"database":"up"}` |

**On GitHub Actions:** run
[48520264944](https://github.com/Ntumba9/restorepoint/actions/runs/48520264944)
on commit `fcec69d` is green in every job: `secrets` 8s, `static` 37s, `unit`
33s, `integration` 1m43s (all seven suites against PostgreSQL 19 with matching
`pg_dump`/`pg_restore`), `dependencies` 21s, `terraform` 1m34s, `images (api)`
1m36s and `images (worker)` both green. The api leg built the image in 53s, ran
the container against a PostgreSQL service container and got a healthy answer
from `/v1/health` in 5s, then passed the trivy critical gate in 13s.

## What the first real runs found

The pipeline did not pass on the first push, and the reasons are worth keeping:

1. `${{ GITHUB_SHA }}` in a workflow `with:` block is not a valid expression
   context, so the first run did not parse at all and no job ran.
2. `gpg --dearmor` needs a terminal the runner does not have, which broke the
   PostgreSQL client install; the armored key is now used directly through
   `signed-by`.
3. `aquasecurity/trivy-action@0.28.0` could not be resolved, so the scan runs
   the trivy CLI installed from its own install script instead.
4. The first image scan found five critical, fixable CVEs in Debian base
   packages. Upgrading base packages in the images brought that to two.
5. The remaining two were the `cross-spawn` bundled inside the node image's own
   npm. Replacing npm cleared them, but `npm@latest` is now npm 12, which
   requires Node 22 and failed the build with `EBADENGINE`; the images install
   npm 11, the newest major that still supports Node 20.
6. One `secrets` job failure was a GitHub API rate limit inside the gitleaks
   action, not a finding; the re-run passed without any change.

The gate is doing its job: it found real, fixable issues in the images on the
first attempt, which is exactly what a scan that only ever passes does not.

## Decisions taken, with reasons

**The integration suites run in CI with a matching client, not a convenient
one.** The suites refuse to pretend: if `pg_dump` is a different major version
than the server, they skip the dump-and-restore checks and say so. A runner
image ships PostgreSQL 16, so the job installs `postgresql-client-19` from
`apt.postgresql.org`. Without that, CI would have gone green while quietly
skipping the checks that matter most in this product.

**Unit tests use `node --test` and `tsx`, not a new test framework.** The
repository already depends on `tsx`; adding Jest or Vitest for pure functions
would add a second runner, a second config and a second set of transforms for
no gain. The integration suites keep their own explicit PASS/FAIL runner.

**The Trivy gate is critical-only, and high findings are reported.** Base images
and the npm tree carry high advisories that have no fix available yet. A gate
that is permanently red stops being a signal: the next real finding would hide
inside the noise. Critical, fixable findings fail the build; high findings are printed into
the job log, where they are visible without turning the pipeline permanently
red.

**`npm audit` gates on critical, not high.** The current production tree reports
four high advisories (`@nestjs/platform-express`, `body-parser`, `multer`,
`zod`), none of which has a non-breaking fix in the versions this project pins.
Failing on high would mean a red pipeline from day one. The job prints every
high advisory into its summary so they stay visible, and Dependabot opens the
upgrade pull requests when fixes ship.

**The deploy workflow stops at "images published".** A workflow that pretends to
run migrations and roll out services it has never touched would be fiction. It
does the part that is unambiguous (build, push, print the references), and the
reviewed operator steps stay manual until a real AWS account exists.

**`apps/web` is not built.** It has no sources yet (dashboard is Phase 12), so
there is no web image to build or scan.

## Known gaps (untested or not delivered, stated plainly)

- **Docker builds and image scans have never run locally.** No Docker daemon is
  available in the development sandbox. The Dockerfiles were written against the
  same commands that were executed without Docker (dependency install, package
  and app builds, Prisma generation, a boot against a live database), but the
  image layers themselves, the Trivy scans and the container smoke test first
  execute on GitHub Actions. If the build fails there, it fails on the first
  push and is fixed from the log.
- **Nothing has been deployed.** `deploy.yml` has never run. ECR repositories do
  not exist yet: no Terraform module creates them, so the first deploy needs
  either a module or repositories created by hand.
- **No migration task definition.** `prisma migrate deploy` has no ECS task
  definition in the Terraform compute module. Until it exists, migrations run as
  a one-off task started by the operator.
- **The merge-blocking exit criterion is half demonstrated.** A scratch branch
  (`ci/failing-test-demo`) with one deliberately failing test was pushed, its
  run went red with `unit` failing while every other job passed
  ([run 48521548026](https://github.com/Ntumba9/restorepoint/actions/runs/48521548026)),
  and the branch was deleted afterwards. Making that red run _block a merge_
  needs branch protection on `main` (Settings, Branches, require the `ci`
  checks, no direct pushes), a repository setting on the owner's account that
  no workflow file can apply, so it is not done.

- **The production approval gate is a repository setting.** `deploy.yml` binds
  to the `production` environment, but the required reviewers on that
  environment are configured in Settings, Environments. Until they are, the job
  would run unattended.
- **The images carry dev dependencies.** Pruning them is an image-size
  optimisation that needs a Prisma generate step after the prune; it is not done
  yet. The trade is documented in both Dockerfiles.
- **The worker image ships PostgreSQL 15 client tools** (Debian bookworm). A
  backup of a PostgreSQL 16+ source fails its pre-flight version check until the
  image is rebuilt against that client major. That is a real limitation of a
  single-image build, not a hidden one.
- **`npm audit` advisories are reported, not fixed.** Four high advisories in
  production dependencies remain open, listed above.

## Found by the new tests, and fixed

The first unit tests paid for themselves twice, both in code this phase did not
set out to change:

1. `AWS_ENDPOINT_URL` accepted `localhost:4566`, because `z.string().url()`
   accepts any scheme and `localhost:` parses as one. The schema now requires an
   `http(s)` URL, which is what the AWS SDK accepts.
2. `parseArchiveToc` (Phase 7) parsed `pg_restore --list` header lines as
   objects. The only caller filtered those lines first, so nothing was broken in
   production, but the function now skips comment lines itself instead of
   relying on its caller.
