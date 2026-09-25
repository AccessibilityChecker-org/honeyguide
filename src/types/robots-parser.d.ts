/**
 * Type declarations for `robots-parser`.
 *
 * The package's own `index.d.ts` declares `export default function`, but the
 * module is CommonJS and assigns the function to `module.exports`, so at run
 * time the default import IS the function and `.default` does not exist. Under
 * `module: NodeNext` the correct declaration for that shape is `export =`,
 * which is what this file says; `paths` in tsconfig.json points the compiler
 * here instead of at the package's copy.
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
