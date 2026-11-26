/**
 * The `index.d.ts` of `robots-parser` declares `export default function`, but the CommonJS module
 * assigns the function to `module.exports`. With `module: NodeNext`, the correct declaration is
 * `export =`. `include` in tsconfig.json loads this ambient declaration, and the compiler uses it
 * before the copy of the package.
 */
declare module 'robots-parser' {
  interface Robot {
    isAllowed(url: string, ua?: string): boolean | undefined;
    isDisallowed(url: string, ua?: string): boolean | undefined;
    isExplicitlyDisallowed(url: string, ua?: string): boolean | undefined;
    getMatchingLineNumber(url: string, ua?: string): number;
    getCrawlDelay(ua?: string): number | undefined;
    getSitemaps(): string[];
    getPreferredHost(): string | null;
  }
  function robotsParser(url: string, robotstxt: string): Robot;
  export = robotsParser;
}
