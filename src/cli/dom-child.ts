/**
 * The child process of `honeyguide --dom`: jsdom and the DOM rules. A page can make the synchronous
 * code of jsdom use gigabytes of memory or run for minutes. V8 ends this process at its heap limit,
 * and the command ends it at the deadline.
 *
 * This process sends no request. It asks the command for each style sheet, so the URL policy, the
 * pinned connection and the budget stay in one place.
 */

import { Worker } from 'node:worker_threads';

import type { JSDOM as JsdomConstructor } from 'jsdom';

import { JSDOM_WITH_CASCADE, jsdomMajor } from '../dom-utils.js';
import { errorMessage } from '../errors.js';
import { scanDom } from '../index.js';
import { countStyleSheets, loadStyleSheets } from './style-sheets.js';
import type { Sheet, SheetSource } from './style-sheets.js';

export interface DomPage {
  readonly html: string;
  /** The URL that answered, so a relative sheet URL resolves as in a browser. */
  readonly url: string;
  /** False for `--no-style-sheets`: the child process then asks for no sheet. */
  readonly styleSheets: boolean;
}

export interface DomFindings {
  readonly violations: readonly {
    id: string;
    agentImpact: string | null;
    nodes: number;
    /** The CSS path of each element, up to `MAX_TARGETS` paths and `MAX_TARGET_CHARS` characters. */
    targets: readonly string[];
  }[];
  readonly incomplete: readonly { id: string; nodes: number }[];
  /** The rules that threw, with the number of errors. Only present when a rule threw. */
  readonly errors?: readonly DomRuleErrors[];
  readonly readStyleSheets: number;
  /** The external style sheets that a browser applies and this scan did not read. */
  readonly unreadStyleSheets: number;
}

/** The errors of one rule: each is a node or a candidate list that the rule could not test. */
export interface DomRuleErrors {
  readonly id: string;
  readonly count: number;
}

/** The errors of the scan, one entry for each rule, in the order of the first error. */
function errorsByRule(errors: readonly { readonly ruleId: string }[]): DomRuleErrors[] {
  const counts = new Map<string, number>();
  for (const error of errors) counts.set(error.ruleId, (counts.get(error.ruleId) ?? 0) + 1);
  return [...counts].map(([id, count]) => ({ id, count }));
}

/**
 * A page of 2 MB can have 100,000 elements that break one rule, and one `id` can have 2 MB. Each
 * path is in the message to the command and in the report.
 */
const MAX_TARGETS = 100;
const MAX_TARGET_CHARS = 16_384;

/** The paths of the first elements. A path that is cut matches another element, so none is cut. */
function targetsOf(nodes: readonly { readonly target: readonly string[] }[]): string[] {
  const targets: string[] = [];
  let chars = 0;
  for (const node of nodes.slice(0, MAX_TARGETS)) {
    const path = node.target.join(' ');
    chars += path.length;
    if (chars > MAX_TARGET_CHARS) break;
    targets.push(path);
  }
  return targets;
}

export type MessageToChild =
  | { readonly type: 'page'; readonly page: DomPage }
  | { readonly type: 'sheet'; readonly id: number; readonly sheet: Sheet | null };

export type MessageFromChild =
  /** jsdom is loaded. The command sends no request before this message. */
  | { readonly type: 'ready' }
  | {
      readonly type: 'sheet';
      readonly id: number;
      readonly url: string;
      readonly origins: readonly string[];
    }
  | { readonly type: 'done'; readonly result: DomFindings | { readonly error: string } };

const post = (message: MessageFromChild): void => {
  process.send?.(message);
};

// stdin closes when the command ends. A thread reads it, because no event reaches the main thread
// while the synchronous code of jsdom runs.
new Worker(
  "new (require('node:net').Socket)({ fd: 0 }).on('close', () => process.kill(process.pid, 'SIGKILL')).resume();",
  { eval: true },
);

const waiting = new Map<number, (sheet: Sheet | null) => void>();
let nextId = 0;

const sheetFromCommand: SheetSource = (url, origins) =>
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
    const major = jsdomMajor(dom.window);
    if (major !== undefined && major < JSDOM_WITH_CASCADE) {
      return {
        error:
          `DOM scan skipped: jsdom ${major} gives findings that a browser does not give. ` +
          `Run \`npm i -D jsdom@latest\` (${JSDOM_WITH_CASCADE} or later).`,
      };
    }
    const doc = dom.window.document;
    const sheets = page.styleSheets
      ? await loadStyleSheets(doc, sheetFromCommand)
      : { read: 0, unread: countStyleSheets(doc) };
    const results = scanDom(doc);
    const errors = errorsByRule(results.errors);
    return {
      violations: results.violations.map((finding) => ({
        id: finding.id,
        agentImpact: finding.honeyguide.agentImpact,
        nodes: finding.nodes.length,
        targets: targetsOf(finding.nodes),
      })),
      incomplete: results.incomplete.map((finding) => ({
        id: finding.id,
        nodes: finding.nodes.length,
      })),
      // Only when a rule threw, so the output of a scan without errors stays the same.
      ...(errors.length > 0 ? { errors } : {}),
      readStyleSheets: sheets.read,
      unreadStyleSheets: sheets.unread,
    };
  } finally {
    dom.window.close();
  }
}

let JSDOM: typeof JsdomConstructor | undefined;
try {
  ({ JSDOM } = (await import(process.argv[2] ?? 'jsdom')) as {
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
  process.on('message', (message: MessageToChild) => {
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
