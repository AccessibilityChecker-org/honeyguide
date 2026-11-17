import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { SCORED_BOTS, TRAINING_BOTS } from '../../bots.js';
import { describeResponse } from '../../analysis/responses.js';
import { parseRobots } from '../../analysis/robots.js';

/** The share of blocked scored bots at which the robots.txt check fails. */
const FAIL_SHARE = 0.75;

/** The number of blocked bots that the evidence names. */
const LISTED_BOTS = 6;

function aiCrawlerAccess(context: ScanContext): CheckResult {
  const { robots } = context;
  const file = robots.requestedUrl;
  // RFC 9309 §2.3.1.4: a 5xx for robots.txt means "unavailable", and a crawler must assume that the
  // full site is disallowed.
  if (robots.status >= 500) {
    return {
      status: 'fail',
      evidence: `${describeResponse(robots)}. A crawler must treat the full site as disallowed until the file answers.`,
      // The generic heading is about Disallow rules, but no file exists to change.
      problem:
        'robots.txt gives a server error, and crawlers then treat the full site as disallowed',
    };
  }
  if (!robots.ok) {
    return {
      status: 'partial',
      evidence: `${describeResponse(robots)}, so no rule disallows a crawler and the site declares no policy`,
    };
  }
  const groups = parseRobots(robots.body, context.finalOrigin);
  const training = TRAINING_BOTS.filter((bot) => groups.isRootDisallowed(bot));
  const note =
    training.length === 0
      ? ''
      : `. The file blocks ${training.length} of ${TRAINING_BOTS.length} training crawlers (${training.join(', ')}), and the score does not count them`;
  const blocked = SCORED_BOTS.filter((bot) => groups.isRootDisallowed(bot));
  const scope = `${SCORED_BOTS.length} search crawlers and assistant agents`;
  if (blocked.length === 0) {
    return {
      status: 'pass',
      evidence: `${file} blocks none of the ${scope} from /${note}`,
    };
  }
  const cut = blocked.length > LISTED_BOTS ? '…' : '';
  const listed = blocked.slice(0, LISTED_BOTS).join(', ');
  if (blocked.length >= SCORED_BOTS.length * FAIL_SHARE || groups.isRootDisallowed('*')) {
    return {
      status: 'fail',
      evidence: `${file} blocks ${blocked.length} of the ${scope} from /: ${listed}${cut}${note}`,
    };
  }
  // The generic partial heading says that no robots.txt exists, but one exists here.
  return {
    status: 'partial',
    evidence: `${file} blocks ${blocked.length} of the ${scope} from /: ${listed}${note}`,
    problem: `robots.txt blocks ${blocked.length} of the ${scope}`,
  };
}

export const aiCrawlerAccessCheck: CheckDefinition<'ai-crawler-access'> = {
  id: 'ai-crawler-access',
  name: 'AI crawlers not blanket-blocked (robots.txt)',
  category: 'discovery',
  bucket: 'core',
  weight: 5,
  audiences: ['ai_search_visibility'],
  remediation:
    'Examine robots.txt. Allow the assistant agents (Claude-User, ChatGPT-User, Perplexity-User) on the paths that visitors use. A block of training crawlers is a valid decision. A block of assistant agents stops the customers who use them.',
  run: aiCrawlerAccess,
};
