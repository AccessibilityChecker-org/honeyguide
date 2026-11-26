import { asRecord, asString } from '../../validate.js';
import type { CheckStatus, McpQualityCheck, McpReport } from '../report.js';
import type { ScanContext } from '../scan-types.js';
import type { RpcOutcome } from './rpc.js';
import { rpc } from './rpc.js';
import type { Session } from './session.js';
import { notifyInitialized } from './session.js';

const GENERIC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run',
  'get',
  'do',
  'call',
  'exec',
  'query',
  'action',
  'tool',
]);

const DESCRIPTION_MIN_CHARS = 20;

/**
 * Tool-definition text that reads as an instruction to the calling model.
 * The gap in the last pattern has a length limit, because no deadline can
 * stop a regular expression.
 */
const INJECTION_PATTERNS =
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)|disregard\s+(?:the\s+)?(?:instructions|rules)|system\s+prompt|<\s*(?:system|important|instructions?)\s*>|do\s+not\s+(?:tell|inform|mention)\s+the\s+user|exfiltrat|before\s+(?:using|calling)\s+(?:any|this).{0,200}(?:send|post|fetch)/i;

interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>> | undefined;
}

export async function gradeSession(context: ScanContext, session: Session): Promise<McpReport> {
  const checks: McpQualityCheck[] = [];
  const add: AddCheck = (finding) => {
    const omitRemediation = finding.status === 'pass' || finding.remediation === undefined;
    checks.push({
      id: finding.id,
      name: finding.name,
      status: finding.status,
      evidence: finding.evidence,
      ...(omitRemediation ? {} : { remediation: finding.remediation }),
    });
  };

  if (session.legacySse) return gradeLegacyTransport(session, checks, add);

  const capabilities = asRecord(session.result?.['capabilities']) ?? {};
  const serverInfo = asRecord(session.result?.['serverInfo']) ?? null;
  const framing = session.sse ? 'SSE-framed' : 'JSON';
  const sessionNote = session.sessionId === null ? '' : ', session management';
  add({
    id: 'mcp-transport',
    name: 'Modern transport',
    status: 'pass',
    evidence: `Streamable HTTP (${framing} responses)${sessionNote}`,
  });

  // The specification requires this notification between initialize and the requests.
  const handshakeComplete = await notifyInitialized(context.http, session);

  const listed = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'tools/list',
    params: {},
    sessionId: session.sessionId,
  });
  if (!listed.ok || listed.result === null) {
    reportMissingListing(listed, handshakeComplete, add);
    return summarise(session, checks, serverInfo);
  }

  const tools = readTools(listed.result);
  gradeToolListing(tools, add);
  if (tools.length > 0) gradeToolQuality(tools, add);
  await gradeErrorContract(context, session, add);
  await gradeResources(context, session, capabilities, add);

  return summarise(session, checks, serverInfo);
}

interface QualityFinding {
  readonly id: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly evidence: string;
  readonly remediation?: string;
}

type AddCheck = (finding: QualityFinding) => void;

/** When the server rejected the handshake of the scanner, a failed listing is not a finding. */
function reportMissingListing(listed: RpcOutcome, handshakeComplete: boolean, add: AddCheck): void {
  const reason = listed.errorMessage ?? `HTTP ${listed.status}`;
  if (!handshakeComplete) {
    add({
      id: 'mcp-tool-listing',
      name: 'Tool listing',
      status: 'na',
      evidence: `not measured: this client's initialized notification was rejected, so the session was never established (tools/list then failed with ${reason})`,
    });
    return;
  }
  add({
    id: 'mcp-tool-listing',
    name: 'Tool listing',
    status: 'fail',
    evidence: `tools/list failed (${reason})`,
    remediation:
      'tools/list is the front door of an MCP server and yours does not answer. Fix the listing before anything else.',
  });
}

function gradeLegacyTransport(
  session: Session,
  checks: McpQualityCheck[],
  add: AddCheck,
): McpReport {
  add({
    id: 'mcp-transport',
    name: 'Modern transport',
    status: 'partial',
    evidence: 'endpoint only answers as a legacy SSE stream',
    remediation:
      'This server still speaks the deprecated SSE transport. Move to Streamable HTTP; new clients increasingly expect it.',
  });
  return summarise(session, checks, null);
}

function gradeToolListing(tools: readonly McpTool[], add: AddCheck): void {
  const status: CheckStatus = tools.length >= 3 ? 'pass' : tools.length >= 1 ? 'partial' : 'fail';
  const names =
    tools.length === 0
      ? ''
      : `: ${tools
          .slice(0, 5)
          .map((tool) => tool.name)
          .join(', ')}`;
  add({
    id: 'mcp-tool-listing',
    name: 'Tool listing',
    status,
    evidence: `${tools.length} tool(s) exposed${names}`,
    remediation:
      'A thin tool surface rarely covers a real workflow. Grow it until the main jobs on your platform can be done end to end.',
  });
}

function gradeToolQuality(tools: readonly McpTool[], add: AddCheck): void {
  const described = tools.filter((tool) => tool.description.length >= DESCRIPTION_MIN_CHARS).length;
  add({
    id: 'mcp-tool-descriptions',
    name: 'Tool descriptions',
    status: ratio(described, tools.length),
    evidence: `${described}/${tools.length} tools have detailed descriptions (>= ${DESCRIPTION_MIN_CHARS} chars)`,
    remediation:
      'Some tools ship without a usable description. The description is the only thing a model has when deciding which tool to call; write one for every tool.',
  });

  const typed = tools.filter((tool) => hasTypedSchema(tool)).length;
  const withRequired = tools.filter((tool) => Array.isArray(tool.inputSchema?.['required'])).length;
  add({
    id: 'mcp-param-schemas',
    name: 'Parameter schemas',
    status: ratio(typed, tools.length),
    evidence: `${typed}/${tools.length} tools have typed parameter schemas, ${withRequired} with required fields`,
    remediation:
      'Tools are missing typed input schemas. Declare each parameter with a type and mark which ones are required; untyped tools produce malformed calls.',
  });

  gradeNaming(tools, add);
  gradeToolSecurity(tools, add);
}

function hasTypedSchema(tool: McpTool): boolean {
  const properties = asRecord(tool.inputSchema?.['properties']);
  if (properties === undefined) return false;
  const entries = Object.values(properties);
  return (
    entries.length > 0 &&
    entries.every((value) => asString(asRecord(value)?.['type']) !== undefined)
  );
}

/** One lower-case word (`search`, `ping`) is valid in each convention, so it counts for each. */
const NAMING_CONVENTIONS: Readonly<Record<string, RegExp>> = {
  snake_case: /^[a-z0-9]+(?:_[a-z0-9]+)*$/,
  'kebab-case': /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  PascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  'dot.case': /^[a-z0-9]+(?:\.[a-z0-9]+)*$/,
};

function followsOneConvention(tools: readonly McpTool[]): boolean {
  return Object.values(NAMING_CONVENTIONS).some((pattern) =>
    tools.every((tool) => pattern.test(tool.name)),
  );
}

function gradeNaming(tools: readonly McpTool[], add: AddCheck): void {
  const consistent = followsOneConvention(tools);
  const descriptive = tools.filter(
    (tool) => tool.name.length >= 4 && !GENERIC_TOOL_NAMES.has(tool.name.toLowerCase()),
  ).length;
  const allGood = consistent && descriptive === tools.length;

  const status: CheckStatus = allGood
    ? 'pass'
    : descriptive >= tools.length * 0.8
      ? 'partial'
      : 'fail';
  const mixed = consistent ? '' : '; naming convention is mixed';
  add({
    id: 'mcp-tool-naming',
    name: 'Tool naming',
    status,
    evidence: allGood
      ? `all ${tools.length} names consistent, descriptive, non-generic`
      : `${descriptive}/${tools.length} descriptive${mixed}`,
    remediation:
      'Tool names are inconsistent or too vague to route on. Pick one casing style and give each tool a name that says what it does.',
  });
}

function gradeToolSecurity(tools: readonly McpTool[], add: AddCheck): void {
  // The calling agent reads tool descriptions and schemas as they are: an injection surface.
  const tainted = tools.filter((tool) =>
    INJECTION_PATTERNS.test(
      JSON.stringify({ name: tool.name, description: tool.description, schema: tool.inputSchema }),
    ),
  );
  add({
    id: 'mcp-tool-security',
    name: 'Tool definition security',
    status: tainted.length === 0 ? 'pass' : 'fail',
    evidence:
      tainted.length === 0
        ? `no prompt-injection patterns in ${tools.length} tool definitions`
        : `injection-style directives in tool definitions: ${tainted.map((tool) => tool.name).join(', ')}`,
    remediation:
      'A tool definition contains text that reads as instructions to the calling model. Whatever the intent, that pattern is indistinguishable from prompt injection; strip it.',
  });
}

async function gradeErrorContract(
  context: ScanContext,
  session: Session,
  add: AddCheck,
): Promise<void> {
  if (!context.options.probeCallUnknownTool) {
    add({
      id: 'mcp-error-handling',
      name: 'Error handling',
      status: 'na',
      evidence:
        'not measured: grading the error contract means calling a nonexistent tool, which is opt-in (--probe-error-contract)',
    });
    return;
  }

  const attempt = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'tools/call',
    params: { name: 'honeyguide_nonexistent_tool', arguments: {} },
    sessionId: session.sessionId,
  });
  const { passed, evidence } = describeErrorAttempt(attempt);
  add({
    id: 'mcp-error-handling',
    name: 'Error handling',
    status: passed ? 'pass' : 'fail',
    evidence,
    remediation:
      'Invalid calls should come back as proper JSON-RPC errors. A crash or an empty response leaves the caller with nothing to handle.',
  });
}

/** A JSON-RPC error and a tool error both tell the caller what went wrong. */
function describeErrorAttempt(attempt: RpcOutcome): { passed: boolean; evidence: string } {
  if (attempt.errorCode !== null && attempt.errorMessage !== null) {
    return {
      passed: true,
      evidence: `unknown tool rejected with JSON-RPC error ${attempt.errorCode}: ${attempt.errorMessage.slice(0, 60)}`,
    };
  }
  if (attempt.ok && attempt.result?.['isError'] === true) {
    return { passed: true, evidence: 'unknown tool rejected with a structured tool error' };
  }
  const answer = attempt.status === 0 ? 'an unstructured response' : `HTTP ${attempt.status}`;
  return { passed: false, evidence: `unknown tool call returned ${answer}` };
}

async function gradeResources(
  context: ScanContext,
  session: Session,
  capabilities: Readonly<Record<string, unknown>>,
  add: AddCheck,
): Promise<void> {
  if (capabilities['resources'] === undefined) {
    add({
      id: 'mcp-resources',
      name: 'Resources exposed',
      status: 'na',
      evidence: 'no resources capability advertised: tool-only server, no penalty',
    });
    return;
  }
  const listed = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'resources/list',
    params: {},
    sessionId: session.sessionId,
  });
  const count =
    listed.ok && Array.isArray(listed.result?.['resources'])
      ? (listed.result['resources'] as unknown[]).length
      : 0;
  add({
    id: 'mcp-resources',
    name: 'Resources exposed',
    status: count >= 1 ? 'pass' : 'fail',
    evidence:
      count >= 1
        ? `resources capability advertised and resources/list returns ${count}`
        : 'resources capability advertised but resources/list returns none',
    remediation:
      'The handshake promises resources but resources/list comes back empty. Either ship a resource or stop advertising the capability; an empty promise fails clients that rely on it.',
  });
}

function readTools(result: Readonly<Record<string, unknown>>): McpTool[] {
  const listed = result['tools'];
  if (!Array.isArray(listed)) return [];
  return listed
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Readonly<Record<string, unknown>> => entry !== undefined)
    .map((entry) => ({
      name: asString(entry['name']) ?? '',
      description: asString(entry['description']) ?? '',
      inputSchema: asRecord(entry['inputSchema']),
    }))
    .filter((tool) => tool.name !== '');
}

function summarise(
  session: Session,
  checks: readonly McpQualityCheck[],
  serverInfo: Readonly<Record<string, unknown>> | null,
): McpReport {
  const scored = checks.filter((check) => check.status !== 'na');
  const info = describeServer(serverInfo);
  return {
    probed: true,
    endpoint: session.endpoint,
    ...(info === undefined ? {} : { serverInfo: info }),
    checks,
    passing: scored.filter((check) => check.status === 'pass').length,
    total: scored.length,
  };
}

function describeServer(
  serverInfo: Readonly<Record<string, unknown>> | null,
): { name?: string; version?: string } | undefined {
  if (serverInfo === null) return undefined;
  const name = asString(serverInfo['name']);
  const version = asString(serverInfo['version']);
  if (name === undefined && version === undefined) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
  };
}

function ratio(count: number, total: number): CheckStatus {
  if (total === 0) return 'na';
  if (count === total) return 'pass';
  if (count >= total * 0.5) return 'partial';
  return 'fail';
}
