#!/usr/bin/env node
// Thin shim. Everything, including the exit code, is decided in src/cli/main.ts,
// so the command can be tested in-process rather than by spawning it.
import { main } from '../dist/cli/main.js';

// With a listener, Node no longer exits on SIGINT. `once`, so that a second
// Ctrl-C stops a scan that does not end.
const interrupt = new AbortController();
process.once('SIGINT', () => {
  interrupt.abort();
});

main(process.argv.slice(2), { signal: interrupt.signal }).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`honeyguide: ${error instanceof Error ? error.message : String(error)}`);
    // 22: the scan did not finish. `main` lists the codes in `--help`.
    process.exitCode = 22;
  },
);
