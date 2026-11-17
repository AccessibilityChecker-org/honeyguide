/**
 * The list of the checks. Each check has a folder here with its definition, its guidance and its
 * tests. The fix guidance of each check is in `guidance.ts`.
 */

import type { CheckDefinition } from '../scan-types.js';
import { httpAccessibilityCheck } from './http-accessibility/check.js';
import { metaRobotsIndexableCheck } from './meta-robots-indexable/check.js';
import { agentUaReachabilityCheck } from './agent-ua-reachability/check.js';
import { aiCrawlerAccessCheck } from './ai-crawler-access/check.js';
import { sitemapCheck } from './sitemap/check.js';
import { agentFriendly404Check } from './agent-friendly-404/check.js';
import { redirectHygieneCheck } from './redirect-hygiene/check.js';
import { serverRenderedContentCheck } from './server-rendered-content/check.js';
import { documentMetadataCheck } from './document-metadata/check.js';
import { headingHierarchyCheck } from './heading-hierarchy/check.js';
import { semanticLandmarksCheck } from './semantic-landmarks/check.js';
import { linkTextQualityCheck } from './link-text-quality/check.js';
import { imgAltCoverageCheck } from './img-alt-coverage/check.js';
import { interiorPagesRenderCheck } from './interior-pages-render/check.js';
import { httpsTransportCheck } from './https-transport/check.js';
import { securityHeadersCheck } from './security-headers/check.js';
import { llmsTxtCheck } from './llms-txt/check.js';
import { llmsQualityCheck } from './llms-quality/check.js';
import { agentsMdCheck } from './agents-md/check.js';
import { markdownNegotiationCheck } from './markdown-negotiation/check.js';
import { jsonLdCheck } from './json-ld/check.js';
import { highValueSchemaCheck } from './high-value-schema/check.js';
import { orgSchemaCompletenessCheck } from './org-schema-completeness/check.js';
import { trustPagesCheck } from './trust-pages/check.js';
import { contentFreshnessCheck } from './content-freshness/check.js';
import { contextBudgetCheck } from './context-budget/check.js';
import { openapiSpecCheck } from './openapi-spec/check.js';
import { openapiQualityCheck } from './openapi-quality/check.js';
import { oauthDiscoveryCheck } from './oauth-discovery/check.js';
import { scopedPermissionsCheck } from './scoped-permissions/check.js';
import { jsonErrorResponsesCheck } from './json-error-responses/check.js';
import { mcpDiscoveryCheck } from './mcp-discovery/check.js';
import { a2aAgentCardCheck } from './a2a-agent-card/check.js';
import { agentsJsonCheck } from './agents-json/check.js';
import { pricingDiscoverableCheck } from './pricing-discoverable/check.js';
import { cartReachableCheck } from './cart-reachable/check.js';
import { commerceProtocolCheck } from './commerce-protocol/check.js';

/**
 * The full check registry, in the order of the report. To add a check, add its folder, its id to
 * `CheckId`, then one line here and one line in `guidance.ts`.
 */
export const CHECK_DEFINITIONS: readonly CheckDefinition[] = [
  httpAccessibilityCheck,
  metaRobotsIndexableCheck,
  agentUaReachabilityCheck,
  aiCrawlerAccessCheck,
  sitemapCheck,
  agentFriendly404Check,
  redirectHygieneCheck,
  serverRenderedContentCheck,
  documentMetadataCheck,
  headingHierarchyCheck,
  semanticLandmarksCheck,
  linkTextQualityCheck,
  imgAltCoverageCheck,
  interiorPagesRenderCheck,
  httpsTransportCheck,
  securityHeadersCheck,
  llmsTxtCheck,
  llmsQualityCheck,
  agentsMdCheck,
  markdownNegotiationCheck,
  jsonLdCheck,
  highValueSchemaCheck,
  orgSchemaCompletenessCheck,
  trustPagesCheck,
  contentFreshnessCheck,
  contextBudgetCheck,
  openapiSpecCheck,
  openapiQualityCheck,
  oauthDiscoveryCheck,
  scopedPermissionsCheck,
  jsonErrorResponsesCheck,
  mcpDiscoveryCheck,
  a2aAgentCardCheck,
  agentsJsonCheck,
  pricingDiscoverableCheck,
  cartReachableCheck,
  commerceProtocolCheck,
];
