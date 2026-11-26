/**
 * The RFC 8288 `Link` header parser that OpenAPI discovery reads.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { parseLinkHeader } from '../../src/readiness/link-header.js';

describe('parseLinkHeader', () => {
  it('splits links on commas outside the target and outside quoted strings', () => {
    const links = parseLinkHeader(
      '<https://x.example/a,b>; rel="next"; title="one, two; three", </c>; rel=prev',
    );
    assert.deepEqual(
      links.map((link) => [link.target, link.rels]),
      [
        ['https://x.example/a,b', ['next']],
        ['/c', ['prev']],
      ],
    );
    assert.equal(links[0]?.params.get('title'), 'one, two; three');
  });

  it('allows whitespace around separators and ends an unquoted value at the next separator', () => {
    const links = parseLinkHeader(
      '</a> ;rel = "service-desc" , </b>;\trel\t=\tnext;type=json,</c>;rel=prev ;title=t ,' +
        '</d>;rel=up\t;title=u\t',
    );
    assert.deepEqual(
      links.map((link) => [link.target, link.rels]),
      [
        ['/a', ['service-desc']],
        ['/b', ['next']],
        ['/c', ['prev']],
        ['/d', ['up']],
      ],
    );
    assert.equal(links[1]?.params.get('type'), 'json');
    assert.equal(links[2]?.params.get('title'), 't');
    assert.equal(links[3]?.params.get('title'), 'u');
  });

  it('keeps a parameter with no value as empty and drops a parameter with no name', () => {
    const links = parseLinkHeader('</a>; crossorigin; rel=x;; =y, </b>; nopush, </c>; rel=z');
    assert.deepEqual(
      links.map((link) => [link.target, link.rels]),
      [
        ['/a', ['x']],
        ['/b', []],
        ['/c', ['z']],
      ],
    );
    assert.deepEqual(
      [...(links[0]?.params ?? [])],
      [
        ['crossorigin', ''],
        ['rel', 'x'],
      ],
    );
  });

  it('reads several relation types, case-insensitively, from one rel parameter', () => {
    const [link] = parseLinkHeader('</spec>; REL="Service-Desc  DescribedBy"');
    assert.deepEqual(link?.rels, ['service-desc', 'describedby']);
  });

  it('unescapes quoted pairs and keeps only the first occurrence of a parameter', () => {
    const [link] = parseLinkHeader('</s>; title="say \\"hi\\""; rel="a"; rel="b"');
    assert.equal(link?.params.get('title'), 'say "hi"');
    assert.deepEqual(link?.rels, ['a']);
  });

  it('skips a malformed link and keeps the ones after it', () => {
    const links = parseLinkHeader(
      'garbage; title="a, </evil>; rel=x", </bad> junk; rel="w", </ok>; rel="z", <unclosed; rel="y"',
    );
    assert.deepEqual(
      links.map((link) => link.target),
      ['/ok'],
    );
  });

  it('skips text before the next comma, and reads an unclosed quoted string to the end', () => {
    const links = parseLinkHeader(
      'junk, </first>; rel=a, </bad> </evil>; rel=b, </last>; title="open',
    );
    assert.deepEqual(
      links.map((link) => link.target),
      ['/first', '/last'],
    );
    assert.equal(links[1]?.params.get('title'), 'open');
    assert.deepEqual(
      parseLinkHeader('</ok>, trailing junk').map((link) => link.target),
      ['/ok'],
    );
  });

  it('accepts a link with no parameters and returns nothing for an empty header', () => {
    assert.deepEqual(
      parseLinkHeader('</bare>').map((link) => link.rels),
      [[]],
    );
    assert.deepEqual(parseLinkHeader(''), []);
  });
});
