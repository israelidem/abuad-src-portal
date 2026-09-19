/**
 * Minimal Cloudflare deployment probe.
 *
 * This is intentionally separate from worker/index.js. The API Worker scaffold
 * imports backend source modules and returns 501 for unported endpoints; deploying
 * it as staging would validate the wrong thing and make a health URL look like an
 * API deployment. This file validates only that a Worker can be deployed and
 * reached in the account.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== '/health') {
      return Response.json(
        {
          error: 'Health-only staging probe. API routes are not deployed here.',
          path: url.pathname,
        },
        { status: 501 }
      );
    }

    return Response.json({
      status: 'ok',
      service: 'abuad-src-api-staging-health-probe',
      environment: env.NODE_ENV ?? 'staging',
      timestamp: new Date().toISOString(),
    });
  },
};
