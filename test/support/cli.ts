/**
 * Runs the `honeyguide` command in the test process, against a route table.
 *
 * The target is a literal loopback address and the transport is a stub, so a
 * run sends no DNS lookup and no network request.
 */

import { main } from '../../src/cli/main.js';
import type { MainDependencies } from '../../src/cli/main.js';
import { RICH_HOME } from './fixtures.js';
import { routedFetch } from './readiness.js';
import type { Routes } from './readiness.js';

export const CLI_TARGET = 'http://127.0.0.1:8080';

/** The options that each run against `CLI_TARGET` needs. */
export const CLI_SCAN_ARGS = [CLI_TARGET, '--allow-private-addresses', '--no-ua-probes'];

export const CLI_ROUTES: Routes = {
  '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/robots.txt': {
    chunks: ['User-agent: *\nAllow: /\nSitemap: http://127.0.0.1:8080/sitemap.xml\n'],
  },
  '/sitemap.xml': { chunks: ['<urlset/>'] },
};

export interface CliRun {
  readonly code: number;
  /** The lines on stdout. */
  readonly out: readonly string[];
  /** The lines on stderr. */
  readonly err: readonly string[];
  /** The URL of each request that the command sent. */
  readonly requests: readonly string[];
}

export async function runCli(
  argv: readonly string[],
  routes: Routes = CLI_ROUTES,
  dependencies: Pick<MainDependencies, 'progress' | 'fetch' | 'signal' | 'colour'> = {},
): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const routed = routedFetch(routes);
  const code = await main(argv, {
    output: { log: (message) => out.push(message), error: (message) => err.push(message) },
    colour: false,
    fetch: routed.fetch,
    ...dependencies,
  });
  return { code, out, err, requests: routed.requests.map((request) => request.url) };
}
