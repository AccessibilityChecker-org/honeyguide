/** True when two URLs are on one site: the same host apart from `www.`, on the same port. */
export function isSameSite(first: string, second: string): boolean {
  const [one, other] = [new URL(first), new URL(second)];
  const bare = (url: URL): string => url.hostname.replace(/^www\./, '');
  return bare(one) === bare(other) && one.port === other.port;
}
