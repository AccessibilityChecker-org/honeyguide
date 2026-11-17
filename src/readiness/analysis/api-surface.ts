import type { HtmlDocument } from '../../html/document.js';
import type { HttpResponse } from '../../net/http-client.js';
import type { ScanContext } from '../scan-types.js';
import { REQUIRED_FIELDS } from '../required-fields.js';
import { isUsefulJsonDocument } from './json.js';
import { linkTargets } from './markdown.js';
import { isCutOpenApiDocument, looksLikeOpenApi, openApiCandidates } from './openapi.js';
import { looksLikeText } from './responses.js';

const API_PROSE = /\b(?:api reference|api docs|developer docs|rest api|graphql)\b/i;

const API_LINK_PATH = /(?:\/docs\/api|\/api\/docs)/i;

/**
 * An llms.txt line that points at an API: a link or a named artefact, not the word. A heading does
 * not count: the documentation of a library has an "API Reference" heading and no web API.
 */
const LLMS_API_TERM = /\b(?:openapi|graphql|rest api|api endpoint)\b/i;

const API_WORD = /\bapi\b/i;

/** Does a link target on this line point at an API? */
function linkTargetMentionsApi(line: string): boolean {
  for (const { target } of linkTargets(line)) {
    if (API_WORD.test(target)) return true;
  }
  return false;
}

/** Line by line: `(?:^|\n)\s*#{1,6}` is quadratic on blank lines, because `\s` matches `\n`. */
function mentionsApiSurface(body: string): boolean {
  if (LLMS_API_TERM.test(body)) return true;
  for (const line of body.split('\n')) {
    if (linkTargetMentionsApi(line)) return true;
  }
  return false;
}

/** Does this site have an API? The answer decides which protocol checks apply. */
export function hasApiSurface(context: ScanContext): boolean {
  if (context.openapi !== null) return true;
  const { resources } = context;
  const isOpenApi = (response: HttpResponse): boolean =>
    looksLikeOpenApi(response) || isCutOpenApiDocument(response);
  if (openApiCandidates(context).some(isOpenApi)) return true;
  // `{}` at a well-known path is a catch-all that answers JSON, not an API.
  if (
    isUsefulJsonDocument(resources.apiCatalog, REQUIRED_FIELDS.apiCatalog) ||
    isUsefulJsonDocument(
      resources.oauthProtectedResource,
      REQUIRED_FIELDS.oauthProtectedResource,
    ) ||
    isUsefulJsonDocument(
      resources.oauthAuthorizationServer,
      REQUIRED_FIELDS.oauthAuthorizationServer,
    )
  ) {
    return true;
  }
  // `looksLikeText`, because the HTML shell of a single-page app can link to an API host.
  const { llms } = resources;
  if (llms.ok && looksLikeText(llms) && mentionsApiSurface(llms.body)) return true;
  return isSwaggerUi(context.document) || linksShowApi(context);
}

const SWAGGER_UI_SCRIPT = /swagger-ui-bundle/i;

/** A page that loads Swagger UI shows the operations of an API. */
function isSwaggerUi(document: HtmlDocument): boolean {
  return document
    .elements('script')
    .some((script) => SWAGGER_UI_SCRIPT.test(script.attr('src') ?? ''));
}

function linksShowApi(context: ScanContext): boolean {
  const hrefs = context.document.links();
  if (hrefs.length === 0) return false;
  // Relative links resolve against the page itself, which can be the target of a redirect.
  const links = hrefs
    .map((link) => URL.parse(link.href, context.page.url))
    .filter((url): url is URL => url !== null);
  // A `developer.` or `api.` host counts only below the host of the final homepage URL. Without a
  // public-suffix list, a parent such as `co.uk` is not safe.
  const site = siteDomain(new URL(context.finalOrigin).hostname);
  const isSiteSubdomain = (url: URL, prefix: RegExp): boolean => {
    const host = withoutTrailingDot(url.hostname);
    return prefix.test(host) && host.endsWith(`.${site}`);
  };
  if (
    links.some((url) => API_LINK_PATH.test(url.pathname) || isSiteSubdomain(url, /^developers?\./i))
  ) {
    return true;
  }
  // A documentation site says "API reference" about APIs that it does not serve, so the text counts
  // only next to a link to an API document.
  return (
    API_PROSE.test(context.text) &&
    links.some((url) => API_DOCUMENT_PATH.test(url.pathname) || isSiteSubdomain(url, /^api\./i))
  );
}

const withoutTrailingDot = (host: string): string => host.replace(/\.$/, '');

const siteDomain = (host: string): string => withoutTrailingDot(host).replace(/^www\./, '');

// A `graphql` or `swagger` segment deeper in a path is often a tag or a category page.
const API_DOCUMENT_PATH =
  /\/(?:openapi|swagger)\.(?:json|ya?ml)$|\/(?:api-reference|api-docs|redoc)(?:\/|$)|^(?:\/api)?\/(?:openapi|swagger|graphql|graphiql)\/?$/i;
