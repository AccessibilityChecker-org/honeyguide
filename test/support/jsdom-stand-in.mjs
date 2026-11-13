/**
 * A module that the worker of `--dom` imports in place of jsdom. The worker
 * runs in plain Node, so this file is JavaScript. The query of the import URL
 * selects the behavior:
 *
 * - `?major=30`: the installed jsdom, which reports this major version as a
 *   package of that version does.
 * - `?endless`: the parse of a page never returns. It is synchronous code that
 *   no timer of its own thread can stop.
 */
import { JSDOM as Installed } from 'jsdom';

const query = new URL(import.meta.url).searchParams;

// fallow-ignore-next-line unused-export
export class JSDOM extends Installed {
  constructor(html, options) {
    while (query.has('endless'));
    super(html, options);
    Object.defineProperty(this.window.navigator, 'userAgent', {
      value: `Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/${query.get('major')}.0.1`,
    });
  }
}
