/**
 * The report as a SARIF 2.1.0 log, for a tool that shows findings in a CI run.
 * https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html
 *
 * A finding of a scan is about a URL, and no file of a repository. GitHub code
 * scanning refuses a log with an absolute URI that is not a `file:` URI. So each
 * location is a URI relative to the origin of the site, and `originalUriBaseIds`
 * gives the origin.
 * https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning
 */

import { GUIDANCE } from '../readiness/index.js';
import type { Impact, ReadinessCheck, ReadinessReport } from '../readiness/report.js';
import { meta } from '../registry.js';
import type { AgentImpact } from '../severity.js';
import { VERSION } from '../version.js';

const SCHEMA =
  'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json';
const INFORMATION_URI = 'https://github.com/AccessibilityChecker-org/honeyguide';

/** The key of `originalUriBaseIds` that holds the origin of the scanned site. */
const SITE = 'SITE';

export type SarifLevel = 'error' | 'warning' | 'note';

/** The level of a check that fails. A check that passes in part is a `note`. */
const failLevel = (impact: Impact): SarifLevel => (impact === 'high' ? 'error' : 'warning');

const DOM_LEVEL: Readonly<Record<AgentImpact, SarifLevel>> = {
  blocker: 'error',
  serious: 'error',
  moderate: 'warning',
  advisory: 'note',
};

export interface SarifMessage {
  readonly text: string;
}

export interface SarifRule {
  readonly id: string;
  readonly shortDescription: SarifMessage;
  readonly fullDescription: SarifMessage;
  readonly help: SarifMessage;
  readonly helpUri?: string;
  readonly defaultConfiguration: { readonly level: SarifLevel };
  readonly properties: { readonly tags: readonly string[] };
}

export interface SarifArtifactLocation {
  readonly uri: string;
  readonly uriBaseId: string;
}

export interface SarifResult {
  readonly ruleId: string;
  readonly ruleIndex: number;
  readonly level: SarifLevel;
  readonly message: SarifMessage;
  readonly locations: readonly [
    {
      readonly physicalLocation: { readonly artifactLocation: SarifArtifactLocation };
      readonly logicalLocations?: readonly [
        { readonly fullyQualifiedName: string; readonly kind: 'element' },
      ];
    },
  ];
  /** GitHub code scanning reads this key to see that two results are the same finding. */
  readonly partialFingerprints: { readonly primaryLocationLineHash: string };
}

export interface SarifNotification {
  readonly level: SarifLevel;
  readonly message: SarifMessage;
}

export interface SarifLog {
  readonly $schema: string;
  readonly version: '2.1.0';
  readonly runs: readonly [
    {
      readonly tool: {
        readonly driver: {
          readonly name: string;
          readonly version: string;
          readonly informationUri: string;
          readonly rules: readonly SarifRule[];
        };
      };
      readonly originalUriBaseIds: Readonly<Record<string, { readonly uri: string }>>;
      readonly invocations: readonly [
        {
          readonly executionSuccessful: boolean;
          readonly toolExecutionNotifications?: readonly SarifNotification[];
        },
      ];
      readonly results: readonly SarifResult[];
      readonly properties: {
        readonly score: number;
        readonly tier: string;
        readonly scoringVersion: number;
      };
    },
  ];
}

/** The DOM phase, as far as the SARIF log shows it. */
export interface SarifDom {
  readonly error?: string;
  /** Set when a limit or the caller stopped the DOM phase. */
  readonly stopped?: string;
  readonly violations?: readonly {
    readonly id: string;
    readonly nodes: number;
    readonly targets: readonly string[];
  }[];
  /** The rules that threw, with the number of errors. */
  readonly errors?: readonly { readonly id: string; readonly count: number }[];
}

function checkRule(check: ReadinessCheck): SarifRule {
  const guidance = GUIDANCE[check.id];
  return {
    id: check.id,
    shortDescription: { text: check.name },
    fullDescription: { text: guidance.meaning },
    help: { text: guidance.steps.map((step, index) => `${index + 1}. ${step}`).join('\n') },
    ...(guidance.docs === undefined ? {} : { helpUri: guidance.docs.url }),
    defaultConfiguration: { level: failLevel(check.impact) },
    properties: { tags: [check.category, check.bucket] },
  };
}

/** The parts of the run that each phase of the scan adds to. */
interface Parts {
  readonly rules: SarifRule[];
  readonly results: SarifResult[];
  readonly notifications: SarifNotification[];
}

function addChecks(report: ReadinessReport, page: SarifArtifactLocation, parts: Parts): void {
  report.checks.forEach((check, ruleIndex) => {
    parts.rules.push(checkRule(check));
    if (check.status !== 'fail' && check.status !== 'partial') return;
    parts.results.push({
      ruleId: check.id,
      ruleIndex,
      level: check.status === 'partial' ? 'note' : failLevel(check.impact),
      message: { text: check.evidence },
      locations: [{ physicalLocation: { artifactLocation: page } }],
      partialFingerprints: { primaryLocationLineHash: check.id },
    });
  });
  for (const text of report.warnings) {
    parts.notifications.push({ level: 'warning', message: { text } });
  }
}

function addDomFindings(dom: SarifDom, page: SarifArtifactLocation, parts: Parts): void {
  if (dom.error !== undefined) {
    parts.notifications.push({ level: 'error', message: { text: dom.error } });
  }
  for (const error of dom.errors ?? []) {
    const text = `${error.id}: ${error.count} node(s) not tested: the rule threw an error`;
    parts.notifications.push({ level: 'warning', message: { text } });
  }
  for (const rule of meta) {
    const finding = dom.violations?.find((violation) => violation.id === rule.id);
    if (finding === undefined) continue;
    const level = DOM_LEVEL[rule.agentImpact];
    const ruleIndex = parts.rules.length;
    parts.rules.push({
      id: rule.id,
      shortDescription: { text: rule.name },
      fullDescription: { text: rule.description },
      help: { text: rule.remediation },
      helpUri: rule.helpUrl,
      defaultConfiguration: { level },
      properties: { tags: ['dom'] },
    });
    for (const target of finding.targets) {
      parts.results.push({
        ruleId: rule.id,
        ruleIndex,
        level,
        message: { text: rule.help },
        locations: [
          {
            physicalLocation: { artifactLocation: page },
            logicalLocations: [{ fullyQualifiedName: target, kind: 'element' }],
          },
        ],
        partialFingerprints: { primaryLocationLineHash: `${rule.id}:${target}` },
      });
    }
    if (finding.nodes > finding.targets.length) {
      const listed = `the first ${finding.targets.length} of ${finding.nodes} elements`;
      parts.notifications.push({
        level: 'note',
        message: { text: `${rule.id}: the log has ${listed}` },
      });
    }
  }
}

/** The report as one SARIF log. `dom` is `null` for a scan without `--dom`. */
export function renderSarif(report: ReadinessReport, dom: SarifDom | null): SarifLog {
  const url = new URL(report.finalUrl);
  // The `./` keeps a first path segment with a colon from the form of an absolute URI.
  const page = { uri: `.${url.pathname}${url.search}`, uriBaseId: SITE };
  const parts: Parts = { rules: [], results: [], notifications: [] };
  addChecks(report, page, parts);
  if (dom !== null) addDomFindings(dom, page, parts);
  const { rules, results, notifications } = parts;

  return {
    $schema: SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: { name: 'honeyguide', version: VERSION, informationUri: INFORMATION_URI, rules },
        },
        originalUriBaseIds: { [SITE]: { uri: `${url.origin}/` } },
        invocations: [
          {
            executionSuccessful: dom?.stopped === undefined,
            ...(notifications.length === 0 ? {} : { toolExecutionNotifications: notifications }),
          },
        ],
        results,
        properties: {
          score: report.score,
          tier: report.tier,
          scoringVersion: report.scoringVersion,
        },
      },
    ],
  };
}
