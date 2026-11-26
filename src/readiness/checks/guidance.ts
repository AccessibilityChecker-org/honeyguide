/**
 * The catalog of the fix guidance of each check.
 *
 * The guidance texts are in Simplified Technical English: short sentences, literal words and no
 * figures of speech, so that a translation keeps the meaning.
 */

import type { GuidanceEntry } from '../report.js';
import { httpAccessibilityGuidance } from './http-accessibility/guidance.js';
import { metaRobotsIndexableGuidance } from './meta-robots-indexable/guidance.js';
import { agentUaReachabilityGuidance } from './agent-ua-reachability/guidance.js';
import { aiCrawlerAccessGuidance } from './ai-crawler-access/guidance.js';
import { sitemapGuidance } from './sitemap/guidance.js';
import { agentFriendly404Guidance } from './agent-friendly-404/guidance.js';
import { redirectHygieneGuidance } from './redirect-hygiene/guidance.js';
import { serverRenderedContentGuidance } from './server-rendered-content/guidance.js';
import { documentMetadataGuidance } from './document-metadata/guidance.js';
import { headingHierarchyGuidance } from './heading-hierarchy/guidance.js';
import { semanticLandmarksGuidance } from './semantic-landmarks/guidance.js';
import { linkTextQualityGuidance } from './link-text-quality/guidance.js';
import { imgAltCoverageGuidance } from './img-alt-coverage/guidance.js';
import { interiorPagesRenderGuidance } from './interior-pages-render/guidance.js';
import { httpsTransportGuidance } from './https-transport/guidance.js';
import { securityHeadersGuidance } from './security-headers/guidance.js';
import { llmsTxtGuidance } from './llms-txt/guidance.js';
import { llmsQualityGuidance } from './llms-quality/guidance.js';
import { agentsMdGuidance } from './agents-md/guidance.js';
import { markdownNegotiationGuidance } from './markdown-negotiation/guidance.js';
import { jsonLdGuidance } from './json-ld/guidance.js';
import { highValueSchemaGuidance } from './high-value-schema/guidance.js';
import { orgSchemaCompletenessGuidance } from './org-schema-completeness/guidance.js';
import { trustPagesGuidance } from './trust-pages/guidance.js';
import { contentFreshnessGuidance } from './content-freshness/guidance.js';
import { contextBudgetGuidance } from './context-budget/guidance.js';
import { openapiSpecGuidance } from './openapi-spec/guidance.js';
import { openapiQualityGuidance } from './openapi-quality/guidance.js';
import { oauthDiscoveryGuidance } from './oauth-discovery/guidance.js';
import { scopedPermissionsGuidance } from './scoped-permissions/guidance.js';
import { jsonErrorResponsesGuidance } from './json-error-responses/guidance.js';
import { mcpDiscoveryGuidance } from './mcp-discovery/guidance.js';
import { a2aAgentCardGuidance } from './a2a-agent-card/guidance.js';
import { agentsJsonGuidance } from './agents-json/guidance.js';
import { pricingDiscoverableGuidance } from './pricing-discoverable/guidance.js';
import { cartReachableGuidance } from './cart-reachable/guidance.js';
import { commerceProtocolGuidance } from './commerce-protocol/guidance.js';

/** The fix guidance of each check, by check id. Its keys are the `CheckId` union. */
export const GUIDANCE = {
  'http-accessibility': httpAccessibilityGuidance,
  'agent-ua-reachability': agentUaReachabilityGuidance,
  'ai-crawler-access': aiCrawlerAccessGuidance,
  sitemap: sitemapGuidance,
  'agent-friendly-404': agentFriendly404Guidance,
  'meta-robots-indexable': metaRobotsIndexableGuidance,
  'redirect-hygiene': redirectHygieneGuidance,
  'server-rendered-content': serverRenderedContentGuidance,
  'document-metadata': documentMetadataGuidance,
  'heading-hierarchy': headingHierarchyGuidance,
  'semantic-landmarks': semanticLandmarksGuidance,
  'link-text-quality': linkTextQualityGuidance,
  'img-alt-coverage': imgAltCoverageGuidance,
  'interior-pages-render': interiorPagesRenderGuidance,
  'https-transport': httpsTransportGuidance,
  'security-headers': securityHeadersGuidance,
  'llms-txt': llmsTxtGuidance,
  'json-ld': jsonLdGuidance,
  'llms-quality': llmsQualityGuidance,
  'agents-md': agentsMdGuidance,
  'markdown-negotiation': markdownNegotiationGuidance,
  'high-value-schema': highValueSchemaGuidance,
  'org-schema-completeness': orgSchemaCompletenessGuidance,
  'trust-pages': trustPagesGuidance,
  'content-freshness': contentFreshnessGuidance,
  'context-budget': contextBudgetGuidance,
  'openapi-spec': openapiSpecGuidance,
  'openapi-quality': openapiQualityGuidance,
  'oauth-discovery': oauthDiscoveryGuidance,
  'scoped-permissions': scopedPermissionsGuidance,
  'mcp-discovery': mcpDiscoveryGuidance,
  'json-error-responses': jsonErrorResponsesGuidance,
  'a2a-agent-card': a2aAgentCardGuidance,
  'agents-json': agentsJsonGuidance,
  'cart-reachable': cartReachableGuidance,
  'commerce-protocol': commerceProtocolGuidance,
  'pricing-discoverable': pricingDiscoverableGuidance,
} as const satisfies Readonly<Record<string, GuidanceEntry>>;
