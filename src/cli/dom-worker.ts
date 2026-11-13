/**
 * The worker thread of `honeyguide --dom`: jsdom and the DOM rules.
 *
 * jsdom parses a page and resolves its cascade in synchronous code, and a page
 * can make that code use gigabytes of memory or run for minutes. In a worker
 * thread, Node stops the code at the heap limit of the worker, and the main
 * thread stops it at the deadline.
 *
 * This thread sends no request. It asks the main thread for each style sheet,
 * so the URL policy, the pinned connection and the budget stay in one place.
 */

import { parentPort, workerData } from 'node:worker_threads';

import type { JSDOM as JsdomConstructor } from 'jsdom';

import { JSDOM_WITH_CASCADE, jsdomMajor } from '../dom-utils.js';
import { errorMessage } from '../errors.js';
import { scan } from '../index.js';
import { countStyleSheets, loadStyleSheets } from './style-sheets.js';
import type { Sheet, SheetSource } from './style-sheets.js';

export interface DomWorkerData {
  /** The module that the worker imports as jsdom. */
  readonly jsdom: string;
}

export interface DomPage {
  readonly html: string;
  /** The URL that answered, so a relative sheet URL resolves as in a browser. */
  readonly url: string;
  /** False for `--no-style-sheets`: the worker then asks for no sheet. */
  readonly styleSheets: boolean;
}

export interface DomFindings {
  readonly violations: readonly { id: string; agentImpact: string | null; nodes: number }[];
  readonly incomplete: readonly { id: string; nodes: number }[];
  /** The external style sheets that jsdom applied for the findings. */
  readonly readStyleSheets: number;
  /**
   * The external style sheets that a browser applies and this scan did not
   * read. The scan cannot see what they hide or which cursor they give.
   */
  readonly unreadStyleSheets: number;
}

export type MessageToWorker =
  | { readonly type: 'page'; readonly page: DomPage }
  | { readonly type: 'sheet'; readonly id: number; readonly sheet: Sheet | null };

export type MessageFromWorker =
  /** jsdom is loaded. The main thread sends no request before this message. */
  | { readonly type: 'ready' }
  | {
      readonly type: 'sheet';
      readonly id: number;
      readonly url: string;
      readonly origins: readonly string[];
    }
  | { readonly type: 'done'; readonly result: DomFindings | { readonly error: string } };

const port = parentPort;
if (port === null) throw new Error('dom-worker.js runs only as a worker thread');

const post = (message: MessageFromWorker): void => {
  port.postMessage(message);
};

const waiting = new Map<number, (sheet: Sheet | null) => void>();
let nextId = 0;

const sheetFromMainThread: SheetSource = (url, origins) =>
  new Promise((resolve) => {
    nextId += 1;
    waiting.set(nextId, resolve);
    post({ type: 'sheet', id: nextId, url, origins });
  });

async function scanPage(
  JSDOM: typeof JsdomConstructor,
  page: DomPage,
): Promise<DomFindings | { readonly error: string }> {
  const dom = new JSDOM(page.html, { url: page.url });
  try {
    const major = jsdomMajor(dom.window as unknown as Window);
    if (major !== undefined && major < JSDOM_WITH_CASCADE) {
      return {
        error:
          `DOM scan skipped: jsdom ${major} gives findings that a browser does not give. ` +
          `Run \`npm i -D jsdom@latest\` (${JSDOM_WITH_CASCADE} or later).`,
      };
    }
    const doc = dom.window.document;
    const sheets = page.styleSheets
      ? await loadStyleSheets(doc, sheetFromMainThread)
      : { read: 0, unread: countStyleSheets(doc) };
    const results = scan(doc);
    return {
      violations: results.violations.map((finding) => ({
        id: finding.id,
        agentImpact: finding.honeyguide.agentImpact,
        nodes: finding.nodes.length,
      })),
      incomplete: results.incomplete.map((finding) => ({
        id: finding.id,
        nodes: finding.nodes.length,
      })),
      readStyleSheets: sheets.read,
      unreadStyleSheets: sheets.unread,
    };
  } finally {
    dom.window.close();
  }
}

let JSDOM: typeof JsdomConstructor | undefined;
try {
  ({ JSDOM } = (await import((workerData as DomWorkerData).jsdom)) as {
    JSDOM: typeof JsdomConstructor;
  });
} catch {
  post({
    type: 'done',
    result: { error: 'jsdom not installed: run `npm i -D jsdom` to enable --dom' },
  });
}

if (JSDOM !== undefined) {
  const loaded = JSDOM;
  port.on('message', (message: MessageToWorker) => {
    if (message.type === 'sheet') {
      waiting.get(message.id)?.(message.sheet);
      waiting.delete(message.id);
      return;
    }
    scanPage(loaded, message.page).then(
      (result) => {
        post({ type: 'done', result });
      },
      (error: unknown) => {
        post({ type: 'done', result: { error: `DOM scan failed: ${errorMessage(error)}` } });
      },
    );
  });
  post({ type: 'ready' });
}
