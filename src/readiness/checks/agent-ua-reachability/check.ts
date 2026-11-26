import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { isChallengePage } from '../../bot-protection.js';
import { describeAnswer, describeResponse } from '../../analysis/responses.js';

/**
 * A WAF can allow a bot only from the IP addresses of its provider, so a pass or a block here is
 * evidence about the user-agent rules only.
 */
const PROBE_ORIGIN_NOTE =
  'A probe has only the name of the user agent. It does not come from the IP addresses of the provider of the agent.';

function agentUaReachability(context: ScanContext): CheckResult {
  const probes = context.uaProbes;
  if (probes === null) {
    return { status: 'na', evidence: 'the user-agent probes are off (--no-ua-probes)' };
  }
  if (!context.page.ok) {
    return {
      status: 'na',
      evidence: `${describeResponse(context.page)} for the scanner (see http-accessibility), so this check does not apply`,
    };
  }
  const site = context.origin;

  // A probe without an HTTP response cannot show a block: a WAF that resets connections gives the
  // same result.
  const noAnswer = probes.filter((probe) => probe.response.status === 0);
  if (noAnswer.length === probes.length) {
    const names = noAnswer.map((probe) => probe.name).join(', ');
    return {
      status: 'partial',
      evidence: `${site} gave no response to the agent user agents (${names}). The cause can be a block or a network fault.`,
    };
  }

  const blocked = probes.filter(
    (probe) => !probe.response.ok || isChallengePage(probe.response.body),
  );
  if (blocked.length === 0) {
    const names = probes.map((probe) => probe.name).join(', ');
    return {
      status: 'pass',
      evidence: `${site} answered each of the ${probes.length} agent user agents with the homepage (${names}). ${PROBE_ORIGIN_NOTE}`,
    };
  }
  const describe = (): string =>
    blocked.map((probe) => `${probe.name} (${describeAnswer(probe.response)})`).join(', ');
  return {
    status: blocked.length < probes.length ? 'partial' : 'fail',
    evidence: `${site} blocked ${blocked.length} of the ${probes.length} agent user agents: ${describe()}. ${PROBE_ORIGIN_NOTE}`,
  };
}

export const agentUaReachabilityCheck: CheckDefinition<'agent-ua-reachability'> = {
  id: 'agent-ua-reachability',
  name: 'Reachable as an AI agent',
  category: 'discovery',
  bucket: 'core',
  weight: 7,
  audiences: ['browser_agent_usability'],
  remediation:
    'Your WAF or bot manager blocks AI agents. Add the assistant agents that you want to serve (ChatGPT-User, Claude-User, Perplexity-User, Google-Agent, Meta-ExternalFetcher) to its allow rules. This check sends real requests, so a change to robots.txt does not change the result.',
  run: agentUaReachability,
};
