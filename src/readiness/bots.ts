/**
 * The AI crawlers and agents that the readiness checks know by name.
 *
 * Each bot belongs to one group, by the purpose its provider publishes. The
 * robots.txt check scores access for search crawlers and assistant agents
 * only: a block of training crawlers is a sound policy, not a barrier to a
 * person who asks an assistant about the site.
 */

type BotGroup = 'search' | 'assistant' | 'training';

interface KnownBot {
  /** The robots.txt product token. */
  readonly token: string;
  readonly group: BotGroup;
  /**
   * The full user-agent string the scanner sends when it probes as this bot.
   * Only assistant agents carry one: they fetch a page for a person, so a
   * block of them is the block that a customer meets.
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

/** Every known bot token, in all three groups. */
export const AI_BOTS: readonly string[] = KNOWN_BOTS.map((bot) => bot.token);

const botsIn = (groups: readonly BotGroup[]): readonly string[] =>
  KNOWN_BOTS.filter((bot) => groups.includes(bot.group)).map((bot) => bot.token);

/** The bots whose robots.txt access the score counts. */
export const SCORED_BOTS = botsIn(['search', 'assistant']);

/** The bots whose robots.txt block the check reports but does not score. */
export const TRAINING_BOTS = botsIn(['training']);

/**
 * Real AI-agent user-agent strings the scanner FETCHES with, to test behaviour
 * (a WAF, a bot manager) rather than declarations in robots.txt.
 */
export const PROBE_USER_AGENTS: readonly (readonly [string, string])[] = KNOWN_BOTS.flatMap((bot) =>
  bot.userAgent === undefined ? [] : [[bot.token, bot.userAgent] as const],
);
