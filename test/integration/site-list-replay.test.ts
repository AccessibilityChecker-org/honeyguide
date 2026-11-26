/**
 * The site list, from recorded responses. Each scan here reads the responses
 * of one real site from `test/fixtures/site-list/recordings/`, and sends no
 * request. `npm run record:sites` records the responses again.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

import { differences } from '../../tools/site-list.js';
import { readExpected, readRecording, readSites } from '../../tools/site-list-files.js';
import { decodeBody, replaySite } from '../../tools/site-recording.js';

const SITES = readSites();
const RECORDINGS = SITES.map((site) => ({ site, recording: readRecording(site.name) }));

const PLACEHOLDER_EMAIL = 'x@example.invalid';
/** A letter or a digit that a masked text does not have. */
const UNMASKED_CHARACTER = /[a-wyzA-Z1-9]/;
/** A long value with no space. A token has many distinct characters, and a masked word has few. */
const LONG_VALUE = /[A-Za-z0-9+=_-]{32,}/g;
const TOKEN_DISTINCT_CHARACTERS = 8;
const MAX_RECORDING_BYTES = 200 * 1024;

/** The email addresses in a text. Each search reads a limited part, so a long text is fast. */
const emailsIn = (text: string): string[] => {
  const found: string[] = [];
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    const name = /[\w.+-]+$/.exec(text.slice(Math.max(0, at - 64), at))?.[0];
    const host = /^[\w-]+(?:\.[\w-]+)+/.exec(text.slice(at + 1, at + 256))?.[0];
    if (name !== undefined && host !== undefined) found.push(`${name}@${host}`);
  }
  return found;
};

const looksLikeToken = (value: string): boolean =>
  /\d/.test(value) && new Set(value).size >= TOKEN_DISTINCT_CHARACTERS;

describe('site list: a scan of the recorded responses', () => {
  beforeAll(() => {
    vi.stubGlobal('fetch', () => {
      throw new Error('a scan of a recording sent a request to the network');
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('gives the saved score and the saved check statuses of each site', async () => {
    const expected = readExpected();
    const changed: string[] = [];
    for (const { site, recording } of RECORDINGS) {
      const lines = differences(expected[site.name], await replaySite(recording));
      changed.push(...lines.map((line) => `${site.name}: ${line}`));
    }
    assert.deepEqual(
      changed,
      [],
      'When each change is right, save the new results with `npm run replay:sites -- --update`.',
    );
  });
});

describe('site list: the recorded responses', () => {
  it('hold no cookie value, no email address and no token', () => {
    for (const { site, recording } of RECORDINGS) {
      const texts = [
        ...Object.values(recording.bodies).map(decodeBody),
        ...Object.values(recording.headers).flatMap((headers) => Object.values(headers)),
        ...recording.exchanges.map((exchange) => exchange.request),
      ];
      for (const text of texts) {
        const emails = emailsIn(text).filter(
          (email) => email !== PLACEHOLDER_EMAIL && UNMASKED_CHARACTER.test(email),
        );
        assert.deepEqual(emails, [], `${site.name}: an email address`);
        assert.deepEqual((text.match(LONG_VALUE) ?? []).filter(looksLikeToken), [], site.name);
      }
      for (const headers of Object.values(recording.headers)) {
        assert.match(headers['set-cookie'] ?? 'name=x', /^[\w-]+=x(?:\n[\w-]+=x)*$/, site.name);
      }
    }
  });

  it('are small', () => {
    for (const { site, recording } of RECORDINGS) {
      const bytes = JSON.stringify(recording).length;
      assert.ok(bytes <= MAX_RECORDING_BYTES, `${site.name}: ${bytes} bytes`);
    }
  });
});
