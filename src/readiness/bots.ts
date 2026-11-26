/**
 * The AI crawlers and agents that the readiness checks know by name, each in one group by the
 * purpose that its provider publishes. The robots.txt check scores search crawlers and assistant
 * agents only: a block of training crawlers is a sound policy.
 *
 * A `fetcher` also fetches for a person, and its provider says that it can ignore robots.txt. So
 * the scan sends a probe with its user agent, and the robots.txt check does not score its token.
 */

/** The User-Agent of the requests of the scanner. */
export const DEFAULT_USER_AGENT =
  'Honeyguide-Readiness/1.0 (+https://github.com/AccessibilityChecker-org/honeyguide)';

type BotGroup = 'search' | 'assistant' | 'fetcher' | 'training';

interface KnownBot {
  readonly token: string;
  readonly group: BotGroup;
  /**
   * The user-agent string of the probe, as the provider documents it. Only an agent that fetches
   * for a person has one.
   */
  readonly userAgent?: string;
}

const KNOWN_BOTS: readonly KnownBot[] = [
  { token: 'OAI-SearchBot', group: 'search' },
  { token: 'Claude-SearchBot', group: 'search' },
  { token: 'PerplexityBot', group: 'search' },
  {
    token: 'ChatGPT-User',
    group: 'assistant',
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  },
  {
    token: 'Claude-User',
    group: 'assistant',
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
  },
  {
    token: 'Perplexity-User',
    group: 'assistant',
    userAgent:
      'Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
  },
  { token: 'DuckAssistBot', group: 'assistant' },
  {
    // https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent
    // Google writes the Chrome version as W.X.Y.Z. 137.0.0.0 is the version in the string of
    // Google-GeminiNotebook on
    // https://developers.google.com/crawling/docs/crawlers-fetchers/google-user-triggered-fetchers
    token: 'Google-Agent',
    group: 'fetcher',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/137.0.0.0 Safari/537.36',
  },
  {
    // https://developers.facebook.com/docs/sharing/webmasters/web-crawlers/
    // The page has two strings. The other one ends with a path that is not a full URL.
    token: 'meta-externalfetcher',
    group: 'fetcher',
    userAgent: 'meta-externalfetcher/1.1',
  },
  { token: 'GPTBot', group: 'training' },
  { token: 'ClaudeBot', group: 'training' },
  { token: 'anthropic-ai', group: 'training' },
  { token: 'Google-Extended', group: 'training' },
  { token: 'CCBot', group: 'training' },
  { token: 'Bytespider', group: 'training' },
  { token: 'Applebot-Extended', group: 'training' },
  { token: 'Amazonbot', group: 'training' },
  { token: 'meta-externalagent', group: 'training' },
];

export const AI_BOTS: readonly string[] = KNOWN_BOTS.map((bot) => bot.token);

const botsIn = (groups: readonly BotGroup[]): readonly string[] =>
  KNOWN_BOTS.filter((bot) => groups.includes(bot.group)).map((bot) => bot.token);

/** The bots whose robots.txt access the score counts. */
export const SCORED_BOTS = botsIn(['search', 'assistant']);

/** The bots whose robots.txt block the check reports but does not score. */
export const TRAINING_BOTS = botsIn(['training']);

/** The user-agent strings of real AI agents, to test a WAF or a bot manager. */
export const PROBE_USER_AGENTS: readonly (readonly [string, string])[] = KNOWN_BOTS.flatMap((bot) =>
  bot.userAgent === undefined ? [] : [[bot.token, bot.userAgent] as const],
);
