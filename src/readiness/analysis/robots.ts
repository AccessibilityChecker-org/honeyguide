import robotsParser from 'robots-parser';

/**
 * A parsed robots.txt (`robots-parser`, RFC 9309). A User-agent line matches the product token of
 * the crawler exactly: `User-agent: Claude` does not name ClaudeBot.
 */
export interface RobotsPolicy {
  isRootDisallowed(bot: string): boolean;
  sitemaps(): readonly string[];
}

export function parseRobots(body: string, origin = 'https://robots.invalid'): RobotsPolicy {
  const parsed = robotsParser(`${origin}/robots.txt`, body);
  const root = `${origin}/`;
  return {
    isRootDisallowed: (bot) => parsed.isDisallowed(root, bot) === true,
    sitemaps: () => parsed.getSitemaps(),
  };
}
