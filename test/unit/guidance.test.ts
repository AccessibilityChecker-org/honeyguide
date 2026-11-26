/**
 * The metadata layer: guidance, impact and audience membership. These assertions keep the catalog
 * and the check registry the same: a renamed check with a guidance entry that no check uses shows
 * only as an empty panel in the report.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';

import {
  AUDIENCES,
  CHECKS,
  GUIDANCE,
  IMPACT_LEVELS,
  PROFILES,
  audiencesFor,
  checkImpact,
} from '../../src/readiness/index.js';
import type { AudienceKey, CheckId, Impact } from '../../src/readiness/report.js';
import type { CheckDefinition, CheckResult } from '../../src/readiness/scan-types.js';
import { GOOD_ROUTES, MINIMAL_HOME } from '../support/fixtures.js';
import { scanRoutes } from '../support/readiness.js';

// One line for each check: the digest of its guidance entry as JSON.
const GUIDANCE_DIGESTS: Readonly<Record<CheckId, string>> = {
  'a2a-agent-card': 'e99f61fd5e1c13f5',
  'agent-friendly-404': 'da59b230497d529d',
  'agent-ua-reachability': 'baf50e367a149557',
  'agents-json': '1b7a82b7041eac1e',
  'agents-md': 'c280579ab79addaf',
  'ai-crawler-access': '659f0d41956c0ecb',
  'cart-reachable': 'c57847b62719d417',
  'commerce-protocol': '445802c75b21b06b',
  'content-freshness': '79ae902414c53cf2',
  'context-budget': '3a715f40d2671729',
  'document-metadata': '36568495dd42abc9',
  'heading-hierarchy': '41ee7dccb02ee83a',
  'high-value-schema': '84be010fde49973e',
  'http-accessibility': '3d9d761d554623b6',
  'https-transport': '45ee7337eec5c65e',
  'img-alt-coverage': '3d4bf7030f57fd0f',
  'interior-pages-render': '0bf7f8914d4f40a9',
  'json-error-responses': 'ddde02f76d56261f',
  'json-ld': '3a5272f79882719a',
  'link-text-quality': 'ea6442d22e31ba4f',
  'llms-quality': '469bb983355490ba',
  'llms-txt': 'edf10cdf51b4cff4',
  'markdown-negotiation': '8dc7c64c189eb984',
  'mcp-discovery': 'ce821d01a2661c2f',
  'meta-robots-indexable': '9aca79617c6ffc5c',
  'oauth-discovery': '3b99191cca70e807',
  'openapi-quality': '04d3a86744896349',
  'openapi-spec': '594989bc8a417bdc',
  'org-schema-completeness': 'cf534d92c005cedd',
  'pricing-discoverable': '689c98552b8087c6',
  'redirect-hygiene': '6bdec9196bb79204',
  'scoped-permissions': 'c3c039897b21e9de',
  'security-headers': 'e9e0eb8c1e8f23c6',
  'semantic-landmarks': 'c8c813af834222c5',
  'server-rendered-content': '1c057d632bef36d7',
  sitemap: '5303ad59173663bc',
  'trust-pages': '42f9ecbf19b0b68f',
};

describe('guidance catalog', () => {
  it('covers every check and nothing else', () => {
    const ids = new Set<string>(CHECKS.map((check) => check.id));
    for (const check of CHECKS) {
      const entry = GUIDANCE[check.id];
      assert.ok(entry, `${check.id} has no guidance entry`);
      assert.ok(entry.problem.length > 10, `${check.id} needs a problem sentence`);
      if (entry.partialProblem !== undefined) {
        assert.ok(
          entry.partialProblem.length > 10,
          `${check.id} partialProblem must be a sentence`,
        );
        assert.notEqual(
          entry.partialProblem,
          entry.problem,
          `${check.id} partialProblem repeats problem, so it earns nothing`,
        );
      }
      assert.ok(entry.meaning.length > 40, `${check.id} needs a meaning paragraph`);
      assert.ok(entry.steps.length >= 2, `${check.id} needs at least two fix steps`);
      for (const step of entry.steps) {
        assert.ok(step.length > 10, `${check.id} has a fix step that is not a sentence`);
      }
      assert.ok(
        entry.steps.every((step) => step.trim() !== ''),
        `${check.id} has an empty fix step`,
      );
      assert.ok(Array.isArray(entry.standards), `${check.id} needs a standards array`);
      for (const sample of [entry.good, entry.bad]) {
        if (sample !== undefined) {
          assert.ok(
            sample.label !== '' && sample.lang !== '' && sample.code !== '',
            `${check.id} has a malformed code sample`,
          );
        }
      }
      if (entry.docs !== undefined) {
        assert.match(entry.docs.url, /^https:\/\//, `${check.id} docs url must be https`);
      }
    }
    for (const id of Object.keys(GUIDANCE)) {
      assert.ok(ids.has(id), `guidance for "${id}" matches no check: a rename went unnoticed`);
    }
  });

  it('pins each guidance text with a digest', () => {
    const digests = Object.fromEntries(
      Object.entries(GUIDANCE).map(([id, entry]) => [
        id,
        createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 16),
      ]),
    );
    assert.deepEqual(
      digests,
      GUIDANCE_DIGESTS,
      'a guidance text changed: read the new text, then put its digest here',
    );
  });

  it('links WCAG only where a check restates a criterion', () => {
    const mapped = Object.entries(GUIDANCE).filter(([, entry]) => entry.wcag !== undefined);
    assert.equal(
      mapped.length,
      5,
      'the WCAG overlap is deliberately sparse; changing it is a decision, not a refactor',
    );
    for (const [id, entry] of mapped) {
      const wcag = entry.wcag;
      assert.ok(wcag);
      assert.match(wcag.criterion, /^\d+\.\d+\.\d+$/, `${id} criterion should look like 1.3.1`);
      assert.ok(['A', 'AA', 'AAA'].includes(wcag.level), `${id} has a bad level`);
      assert.ok(wcag.axeRules.length > 0 && wcag.why !== '', `${id} needs rule ids and a why`);
    }
  });
});

describe('impact levels', () => {
  it('is derived from the weight, never a second opinion on it', () => {
    assert.equal(checkImpact(13, 'core'), 'high');
    assert.equal(checkImpact(7, 'core'), 'high');
    assert.equal(checkImpact(4, 'core'), 'medium');
    assert.equal(checkImpact(3, 'extended'), 'medium');
    assert.equal(checkImpact(2, 'extended'), 'low');
  });

  it('always ranks the heaviest check above the lightest', () => {
    const rank: Record<Impact, number> = { high: 3, medium: 2, low: 1 };
    const sorted = [...CHECKS].sort((left, right) => right.weight - left.weight);
    const heaviest = sorted[0];
    const lightest = sorted[sorted.length - 1];
    assert.ok(heaviest && lightest);
    assert.ok(
      rank[checkImpact(heaviest.weight, heaviest.bucket)] >
        rank[checkImpact(lightest.weight, lightest.bucket)],
    );
  });

  it('explains each level rather than just naming it', () => {
    for (const [level, meaning] of Object.entries(IMPACT_LEVELS)) {
      assert.ok(meaning.length > 30, `${level} needs a meaning, not just a label`);
    }
  });
});

describe('check ids', () => {
  it('rejects an unknown check id at compile time', () => {
    // @ts-expect-error The catalog has no entry for an unknown id.
    const entry: unknown = GUIDANCE['no-such-check'];
    assert.equal(entry, undefined);

    const definition = {
      id: 'no-such-check',
      name: 'Unknown',
      category: 'content',
      bucket: 'core',
      weight: 1,
      remediation: 'None.',
      audiences: [],
      run: (): CheckResult => ({ status: 'pass', evidence: '' }),
    } as const;
    // @ts-expect-error A definition with an unknown id is not a check of the registry.
    const unknown: CheckDefinition = definition;
    assert.equal(unknown.id, 'no-such-check');
  });
});

describe('audience profiles', () => {
  it('reports membership consistent with the profile table', () => {
    for (const [audience, ids] of Object.entries(PROFILES)) {
      assert.ok(AUDIENCES[audience as keyof typeof AUDIENCES], `${audience} has no label`);
      for (const id of ids) {
        assert.ok(
          audiencesFor(id).includes(audience as AudienceKey),
          `${id} feeds ${audience} silently`,
        );
        assert.ok(
          CHECKS.some((check) => check.id === id),
          `PROFILES names unknown check ${id}`,
        );
      }
    }
  });

  it('gives no audience to an id that is not a check', () => {
    assert.deepEqual(audiencesFor('no-such-check'), []);
  });

  it('puts the audiences of each check in the report', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, { uaProbes: false });
    for (const check of report.checks) {
      assert.deepEqual(check.audiences, audiencesFor(check.id), check.id);
    }
    assert.deepEqual(report.checks.find((check) => check.id === 'sitemap')?.audiences, [
      'ai_search_visibility',
    ]);
  });

  it('reports an empty list for foundational checks rather than a wrong one', () => {
    const foundational = CHECKS.filter((check) => audiencesFor(check.id).length === 0)
      .map((check) => check.id)
      .sort();
    assert.deepEqual(foundational, [
      'agents-md',
      'https-transport',
      'security-headers',
      'trust-pages',
    ]);
  });
});

describe('guidance on a real report', () => {
  it('attaches to open work and is withheld from passing checks', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES);
    for (const check of report.checks) {
      assert.equal(typeof check.impact, 'string', `${check.id} missing impact`);
      assert.ok(Array.isArray(check.audiences), `${check.id} missing audiences`);

      if (check.status === 'pass') {
        assert.equal(check.guidance, undefined, `${check.id} passes and needs no fix guidance`);
        assert.equal(check.problem, undefined, `${check.id} passes; asserting a problem is wrong`);
      }
      if (check.status === 'na') {
        assert.equal(check.problem, undefined, `${check.id} is n/a and has no problem`);
      }
      if (check.status === 'fail' || check.status === 'partial') {
        assert.ok(check.problem, `${check.id} needs a problem sentence`);
        assert.ok((check.guidance?.steps.length ?? 0) >= 2, `${check.id} should carry fix steps`);
      }
    }
  });

  it('is withheld from checks that did not apply', async () => {
    const report = await scanRoutes('https://plain.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] },
    });
    const skipped = report.checks.filter((check) => check.status === 'na' && !check.unmeasured);
    assert.ok(skipped.length > 0, 'the fixture must contain at least one n/a check');
    for (const check of skipped) {
      assert.equal(check.guidance, undefined, `${check.id} is n/a and needs no fix guidance`);
      assert.equal(check.remediation, undefined, `${check.id} is n/a and needs no fix`);
    }
  });

  it('is withheld from checks that were not measured', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxRequests: 6,
      uaProbes: false,
    });
    const unmeasured = report.checks.filter((check) => check.unmeasured === true);
    assert.ok(unmeasured.length > 0, 'a spent budget must leave checks unmeasured');
    for (const check of unmeasured) {
      assert.equal(check.guidance, undefined, `${check.id} was not measured and needs no guidance`);
      assert.equal(check.remediation, undefined, `${check.id} was not measured and needs no fix`);
    }
  });
});
