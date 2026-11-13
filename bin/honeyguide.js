#!/usr/bin/env node
// Thin shim. Everything, including the exit code, is decided in src/cli/main.ts,
// so the command can be tested in-process rather than by spawning it.
import { main } from '../dist/cli/main.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`honeyguide: ${error instanceof Error ? error.message : String(error)}`);
    // 22: the scan did not finish. `main` lists the codes in `--help`.
    process.exitCode = 22;
  },
);
