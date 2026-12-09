import { loadEnv } from '@restorepoint/config';

/**
 * Worker entry point. Phase 2 scope: validate configuration and report which
 * role this process would run. Queue polling, job claiming and execution land
 * in Phase 4 (backup), Phase 6 (verification) and Phase 7 (restore) per
 * docs/roadmap.md. This process deliberately does not pretend to consume jobs.
 */

const env = loadEnv(process.env);

if (!env.WORKER_ROLE) {
  console.error('WORKER_ROLE is required: backup | verification | restore');
  process.exit(1);
}

console.log(
  JSON.stringify({
    level: 'info',
    msg: 'worker scaffold ready (no queue consumption until Phase 4+)',
    role: env.WORKER_ROLE,
    environment: env.NODE_ENV,
    awsEndpoint: env.AWS_ENDPOINT_URL ?? 'aws (real endpoints)',
  }),
);
