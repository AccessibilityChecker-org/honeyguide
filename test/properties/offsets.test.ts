/**
 * Parsing is invariant under characters that change length when case is folded.
 *
 * The same bug shipped twice, a pass apart, in two different files: search a
 * `toLowerCase()` copy of the input, then slice the ORIGINAL at the index you
 * found. `'İ'.toLowerCase()` is two UTF-16 units, so one Turkish letter shifts
 * every offset after it — the old tokenizer located an end tag one character early
 * and JSON-LD stopped parsing, and the MCP scanner returned `ttps://…` and
 * dropped the site's real endpoint.
 *
 * Both times a reviewer found it by reading. This finds it by construction:
 * every parser path gets the same document with an awkward character spliced
 * in, and the STRUCTURE has to come out identical. A shifted offset changes
 * structure, whatever the character was.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { HtmlDocument } from '../../src/html/document.js';
import { discoverMcpEndpoints } from '../../src/readiness/mcp-probe.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/types.js';
import { AWKWARD_CHARACTERS } from '../support/differential.js';

/** A structural fingerprint: everything except the characters themselves. */
function fingerprint(html: string): string {
  const doc = HtmlDocument.parse(html);
  return JSON.stringify({
    elements: [...doc.allElements()].length,
    tags: [...doc.allElements()].map((element) => element.tagName),
    headingLevels: doc.headings().map((heading) => heading.level),
    linkHrefs: doc.links().map((link) => link.href),
    jsonLd: doc.jsonLdBlocks().map((block) => {
      try {
        JSON.parse(block);
        return 'parses';
      } catch {
        return `INVALID: ${block.slice(-8)}`;
      }
    }),
    scriptsClosed: doc.elements('script').length,
  });
}

/**
 * A document with every construct whose parsing depends on offset arithmetic,
 * and a `@` marker where an awkward character gets spliced in.
 */
const TEMPLATE = [
  '<!doctype html><html lang="en"><head>',
  '<title>Shop @ Save</title>',
  '<meta name="description" content="Everything @ once">',
  '<script type="application/ld+json">{"@type":"Organization","name":"A@B"}</script>',
  '<style>.a{content:"@"}</style>',
  '</head><body>',
  '<h1>Heading @ one</h1>',
  '<p>Prose @ text with an entity &amp; a bare &lt; too</p>',
  '<a href="/path">Link @ text</a>',
  '<script>var s = "</div>@<h1>fake</h1>";</script>',
  '<h2>Heading @ two</h2>',
  '<textarea>raw @ text</textarea>',
  '<!-- comment @ here -->',
  '</body></html>',
].join('');

describe('property: parsing does not shift when a character changes length in lower case', () => {
  const baseline = fingerprint(TEMPLATE.replaceAll('@', 'x'));

  for (const { char, why } of AWKWARD_CHARACTERS) {
    it(`${JSON.stringify(char)} (${why})`, () => {
      // Every marker at once, then one marker at a time: a bug that needs the
      // character before a specific construct shows up in exactly one variant.
      const everywhere = fingerprint(TEMPLATE.replaceAll('@', char));
      assert.equal(
        everywhere,
        baseline,
        `structure changed with ${JSON.stringify(char)} everywhere`,
      );

      const markers = TEMPLATE.split('@').length - 1;
      for (let index = 0; index < markers; index += 1) {
        let seen = -1;
        const variant = TEMPLATE.replaceAll('@', () => {
          seen += 1;
          return seen === index ? char : 'x';
        });
        assert.equal(
          fingerprint(variant),
          baseline,
          `structure changed with ${JSON.stringify(char)} at marker ${index}`,
        );
      }
    });
  }

  it('closes a raw-text element whatever case its end tag is written in', () => {
    for (const spelling of ['</script>', '</SCRIPT>', '</ScRiPt>', '</script >', '</script/>']) {
      const doc = HtmlDocument.parse(`<script>var a = 1;${spelling}<p>after</p>`);
      assert.equal(doc.text, 'after', spelling);
    }
  });

  it('decodes entities without shifting the text around them', () => {
    // `.text` collapses whitespace, and NBSP is whitespace to that regex, so
    // the expectation is collapsed the same way.
    const collapsed = (text: string): string => text.replace(/\s+/g, ' ').trim();
    for (const { char } of AWKWARD_CHARACTERS) {
      assert.equal(
        HtmlDocument.parse(`<p>${char}&amp;${char}</p>`).text,
        collapsed(`${char}&${char}`),
      );
      assert.equal(
        HtmlDocument.parse(`<p>a${char}&#8212;${char}b</p>`).text,
        collapsed(`a${char}—${char}b`),
      );
    }
  });
});

describe('property: URL extraction does not shift either', () => {
  const headers = { text: (): string => 'text/plain' };

  function endpointsIn(body: string): string[] {
    const llms = { ok: true, status: 200, body, headers } as unknown as HttpResponse;
    const context = {
      origin: 'https://example.com',
      finalOrigin: 'https://example.com',
      document: { links: (): [] => [], inlineScriptBodies: (): [] => [] },
      resources: { llms, mcpJson: llms, mcpCard: llms },
    } as unknown as ScanContext;
    return discoverMcpEndpoints(context)
      .filter((candidate) => candidate.provenance === 'target-supplied')
      .map((candidate) => candidate.url);
  }

  for (const { char, why } of AWKWARD_CHARACTERS) {
    it(`${JSON.stringify(char)} before a URL (${why})`, () => {
      // Whatever precedes it, the URL comes out whole.
      for (const prefix of [char, char.repeat(3), `${char} text `, `text ${char} `]) {
        assert.deepEqual(
          endpointsIn(`${prefix}See https://example.com/mcp/v1 for tools.`),
          ['https://example.com/mcp/v1'],
          `prefix ${JSON.stringify(prefix)}`,
        );
      }
    });
  }
});
