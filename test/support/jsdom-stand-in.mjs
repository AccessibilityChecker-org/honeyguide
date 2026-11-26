/**
 * A module that the child process of `--dom` imports in place of jsdom. It
 * runs in plain Node, so this file is JavaScript. The query of the import URL
 * selects the behavior:
 *
 * - `?major=30`: the installed jsdom, which reports this major version as a
 *   package of that version does.
 * - `?endless`: the parse of a page never returns. It is synchronous code that
 *   no timer of its own thread can stop.
 * - `?hold=<port>`: the module opens a connection to this local port and
 *   sends the ID of its process. The connection closes when the process ends.
 * - `?stderr=<text>`: the parse writes this text to stderr.
 * - `?exit=<code>`: the parse ends its process with this exit code.
 * - `?throwing=<selector>`: each element that matches the selector gets a
 *   `parentElement` getter that throws, as a hostile page script can give.
 */
import { once } from 'node:events';
import { connect } from 'node:net';

import { JSDOM as Installed } from 'jsdom';

const query = new URL(import.meta.url).searchParams;

const port = query.get('hold');
if (port !== null) {
  const held = connect(Number(port), '127.0.0.1');
  await once(held, 'connect');
  held.write(String(process.pid));
}

// fallow-ignore-next-line unused-export
export class JSDOM extends Installed {
  constructor(html, options) {
    const text = query.get('stderr');
    if (text !== null) process.stderr.write(`${text}\n`);
    const code = query.get('exit');
    if (code !== null) process.exit(Number(code));
    while (query.has('endless'));
    super(html, options);
    const throwing = query.get('throwing');
    if (throwing !== null) {
      for (const element of this.window.document.querySelectorAll(throwing)) {
        Object.defineProperty(element, 'parentElement', {
          get() {
            throw new TypeError('page getter');
          },
        });
      }
    }
    const major = query.get('major');
    if (major === null) return;
    Object.defineProperty(this.window.navigator, 'userAgent', {
      value: `Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/${major}.0.1`,
    });
  }
}
