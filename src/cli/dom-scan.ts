/**
 * The command side of the child process of `honeyguide --dom`.
 *
 * jsdom runs in a process of its own. When V8 has no memory left, it ends the
 * process that asked for the memory, and no code can stop that. A limit on a
 * worker thread ends only the thread in most runs, and the whole command in
 * the other runs. A child process ends alone each time, and the command reads
 * how it ended.
 */

import { fork } from 'node:child_process';

import { errorMessage } from '../errors.js';
import type { DomFindings, DomPage, MessageFromChild, MessageToChild } from './dom-child.js';
import type { SheetSource } from './style-sheets.js';

/**
 * The old generation of the heap of the child process. The largest of 56 real
 * pages needs 448 MB. The flag is on the command line of the child process,
 * so a `NODE_OPTIONS` value of the user does not replace it.
 */
const MAX_HEAP_MB = 1536;

/** V8 writes its message in the first kilobytes, before the stack trace. */
const MAX_STDERR_CHARS = 64 * 1024;

const OUT_OF_MEMORY = /^FATAL ERROR: .*out of memory/m;

/** Why the scan stopped before it had findings: a value that a CI job can read. */
export type DomStop = 'memory' | 'deadline' | 'cancelled';

export interface DomFailure {
  readonly error: string;
  readonly stopped?: DomStop;
}

/** Values for a test in place of the defaults. The command itself gives none. */
export interface DomChildOverrides {
  /** The file of the child process. A test that runs from `src/` gives the built file. */
  readonly url?: URL;
  /** The module that the child process imports as jsdom. */
  readonly jsdom?: string;
  readonly maxHeapMb?: number;
}

export interface DomChildScan {
  readonly overrides: DomChildOverrides;
  /**
   * Stops the child process. A reason of `AbortSignal.timeout` is the
   * deadline; each other reason is a cancel by the caller.
   */
  readonly stop: AbortSignal;
  /** The `--deadline` value, for the text of the deadline failure. */
  readonly deadlineMs: number;
  /** Fetches the page. The child process has loaded jsdom when the scan calls this. */
  readonly page: () => Promise<DomPage | DomFailure>;
  readonly sheet: SheetSource;
  /** Gets what the child process wrote to stderr, without the trace of a V8 fatal error. */
  readonly stderr: (text: string) => void;
}

export async function scanInChild(options: DomChildScan): Promise<DomFindings | DomFailure> {
  const { overrides, stop } = options;
  const child = fork(
    overrides.url ?? new URL('./dom-child.js', import.meta.url),
    [overrides.jsdom ?? 'jsdom'],
    {
      execArgv: [`--max-old-space-size=${overrides.maxHeapMb ?? MAX_HEAP_MB}`],
      // The child process reads the end of this command from its stdin.
      stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
    },
  );
  const send = (message: MessageToChild): void => {
    child.send(message);
  };

  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += chunk;
  });
  const ended = new Promise<void>((resolve) => {
    child.once('error', resolve);
    child.once('close', resolve);
  });

  try {
    return await new Promise<DomFindings | DomFailure>((resolve, reject) => {
      const onStop = (): void => {
        const deadline = stop.reason instanceof Error && stop.reason.name === 'TimeoutError';
        resolve(
          deadline
            ? {
                error: `DOM scan stopped: the ${options.deadlineMs}ms deadline ended before the DOM scan`,
                stopped: 'deadline',
              }
            : { error: 'DOM scan stopped: the scan was cancelled', stopped: 'cancelled' },
        );
      };
      if (stop.aborted) onStop();
      else stop.addEventListener('abort', onStop);

      child.on('error', (error) => {
        resolve({ error: `DOM scan failed: ${errorMessage(error)}` });
      });
      child.on('close', (code, signal) => {
        resolve(
          OUT_OF_MEMORY.test(stderr)
            ? {
                error: 'DOM scan stopped: the page was too large for the DOM scan',
                stopped: 'memory',
              }
            : {
                error: `DOM scan failed: the DOM process ended with ${signal ?? `exit code ${code}`}`,
              },
        );
      });
      child.on('message', (message: MessageFromChild) => {
        if (message.type === 'done') {
          resolve(message.result);
        } else if (message.type === 'ready') {
          options.page().then((page) => {
            if ('error' in page) resolve(page);
            else send({ type: 'page', page });
          }, reject);
        } else {
          options.sheet(message.url, message.origins).then((sheet) => {
            send({ type: 'sheet', id: message.id, sheet });
          }, reject);
        }
      });
    });
  } finally {
    child.kill('SIGKILL');
    await ended;
    const text = stderr.trimEnd();
    if (text !== '' && !OUT_OF_MEMORY.test(text)) options.stderr(text);
  }
}
