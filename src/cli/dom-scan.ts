/**
 * The main thread side of the worker of `honeyguide --dom`.
 *
 * The main thread stays free while jsdom runs, so the deadline timer and the
 * signal of the caller can fire, and `terminate()` then stops the worker in
 * the middle of synchronous code.
 */

import { Worker } from 'node:worker_threads';

import { errorMessage } from '../errors.js';
import type {
  DomFindings,
  DomPage,
  DomWorkerData,
  MessageFromWorker,
  MessageToWorker,
} from './dom-worker.js';
import type { SheetSource } from './style-sheets.js';

/**
 * The heap of the worker. Node stops the worker at this limit and the command
 * continues. Of 56 real pages, measured in November 2026, the largest needs
 * 448 MB and the next one 256 MB; half of them need 96 MB or less. A style
 * sheet of 272 kB that makes jsdom use 3 GB stops here.
 *
 * `node --max-old-space-size` replaces this limit with its own value.
 */
const MAX_HEAP_MB = 1536;

/** Why the scan stopped before it had findings: a value that a CI job can read. */
export type DomStop = 'memory' | 'deadline' | 'cancelled';

export interface DomFailure {
  readonly error: string;
  readonly stopped?: DomStop;
}

/** Values for a test in place of the defaults. The command itself gives none. */
export interface DomWorkerOverrides {
  /** The worker file. A test that runs from `src/` gives the built file. */
  readonly url?: URL;
  /** The module that the worker imports as jsdom. */
  readonly jsdom?: string;
  readonly maxHeapMb?: number;
}

export interface DomWorkerScan {
  readonly overrides: DomWorkerOverrides;
  /**
   * Stops the worker. A reason of `AbortSignal.timeout` is the deadline; each
   * other reason is a cancel by the caller.
   */
  readonly stop: AbortSignal;
  /** The `--deadline` value, for the text of the deadline failure. */
  readonly deadlineMs: number;
  /** Fetches the page. The worker has loaded jsdom when the scan calls this. */
  readonly page: () => Promise<DomPage | DomFailure>;
  readonly sheet: SheetSource;
}

export async function scanInWorker(options: DomWorkerScan): Promise<DomFindings | DomFailure> {
  const { overrides, stop } = options;
  const data: DomWorkerData = { jsdom: overrides.jsdom ?? 'jsdom' };
  const worker = new Worker(overrides.url ?? new URL('./dom-worker.js', import.meta.url), {
    workerData: data,
    resourceLimits: { maxOldGenerationSizeMb: overrides.maxHeapMb ?? MAX_HEAP_MB },
  });
  const send = (message: MessageToWorker): void => {
    worker.postMessage(message);
  };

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
      else stop.addEventListener('abort', onStop, { once: true });

      worker.on('error', (error: Error & { code?: string }) => {
        resolve(
          error.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? {
                error: 'DOM scan stopped: the page was too large for the DOM scan',
                stopped: 'memory',
              }
            : { error: `DOM scan failed: ${errorMessage(error)}` },
        );
      });
      worker.on('message', (message: MessageFromWorker) => {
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
    await worker.terminate();
  }
}
