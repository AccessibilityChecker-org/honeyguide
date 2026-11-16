/**
 * The list of the checks and the catalog of their fix guidance. Each check has a folder here with
 * its definition, its guidance and its tests.
 *
 * The guidance texts are in Simplified Technical English: short sentences, literal words and no
 * figures of speech, so that a translation keeps the meaning.
 */

import { defineChecks } from '../types.js';
import type { CheckDefinition, CheckId, GuidanceEntry } from '../types.js';
import { httpAccessibilityCheck } from './http-accessibility/check.js';
import { httpAccessibilityGuidance } from './http-accessibility/guidance.js';
import { metaRobotsIndexableCheck } from './meta-robots-indexable/check.js';
import { metaRobotsIndexableGuidance } from './meta-robots-indexable/guidance.js';
import { agentUaReachabilityCheck } from './agent-ua-reachability/check.js';
import { agentUaReachabilityGuidance } from './agent-ua-reachability/guidance.js';
import { aiCrawlerAccessCheck } from './ai-crawler-access/check.js';
import { aiCrawlerAccessGuidance } from './ai-crawler-access/guidance.js';
import { sitemapCheck } from './sitemap/check.js';
import { sitemapGuidance } from './sitemap/guidance.js';
import { agentFriendly404Check } from './agent-friendly-404/check.js';
import { agentFriendly404Guidance } from './agent-friendly-404/guidance.js';
import { redirectHygieneCheck } from './redirect-hygiene/check.js';
import { redirectHygieneGuidance } from './redirect-hygiene/guidance.js';
import { serverRenderedContentCheck } from './server-rendered-content/check.js';
import { serverRenderedContentGuidance } from './server-rendered-content/guidance.js';
import { documentMetadataCheck } from './document-metadata/check.js';
import { documentMetadataGuidance } from './document-metadata/guidance.js';
import { headingHierarchyCheck } from './heading-hierarchy/check.js';
import { headingHierarchyGuidance } from './heading-hierarchy/guidance.js';
import { semanticLandmarksCheck } from './semantic-landmarks/check.js';
import { semanticLandmarksGuidance } from './semantic-landmarks/guidance.js';
import { linkTextQualityCheck } from './link-text-quality/check.js';
import { linkTextQualityGuidance } from './link-text-quality/guidance.js';
import { imgAltCoverageCheck } from './img-alt-coverage/check.js';
import { imgAltCoverageGuidance } from './img-alt-coverage/guidance.js';
import { interiorPagesRenderCheck } from './interior-pages-render/check.js';
import { interiorPagesRenderGuidance } from './interior-pages-render/guidance.js';
import { httpsTransportCheck } from './https-transport/check.js';
import { httpsTransportGuidance } from './https-transport/guidance.js';
import { securityHeadersCheck } from './security-headers/check.js';
import { securityHeadersGuidance } from './security-headers/guidance.js';
import { llmsTxtCheck } from './llms-txt/check.js';
import { llmsTxtGuidance } from './llms-txt/guidance.js';
import { llmsQualityCheck } from './llms-quality/check.js';
import { llmsQualityGuidance } from './llms-quality/guidance.js';
import { agentsMdCheck } from './agents-md/check.js';
import { agentsMdGuidance } from './agents-md/guidance.js';
import { markdownNegotiationCheck } from './markdown-negotiation/check.js';
import { markdownNegotiationGuidance } from './markdown-negotiation/guidance.js';
import { jsonLdCheck } from './json-ld/check.js';
import { jsonLdGuidance } from './json-ld/guidance.js';
import { highValueSchemaCheck } from './high-value-schema/check.js';
import { highValueSchemaGuidance } from './high-value-schema/guidance.js';
import { orgSchemaCompletenessCheck } from './org-schema-completeness/check.js';
import { orgSchemaCompletenessGuidance } from './org-schema-completeness/guidance.js';
import { trustPagesCheck } from './trust-pages/check.js';
import { trustPagesGuidance } from './trust-pages/guidance.js';
import { contentFreshnessCheck } from './content-freshness/check.js';
import { contentFreshnessGuidance } from './content-freshness/guidance.js';
import { contextBudgetCheck } from './context-budget/check.js';
import { contextBudgetGuidance } from './context-budget/guidance.js';
import { openapiSpecCheck } from './openapi-spec/check.js';
import { openapiSpecGuidance } from './openapi-spec/guidance.js';
import { openapiQualityCheck } from './openapi-quality/check.js';
import { openapiQualityGuidance } from './openapi-quality/guidance.js';
import { oauthDiscoveryCheck } from './oauth-discovery/check.js';
import { oauthDiscoveryGuidance } from './oauth-discovery/guidance.js';
import { scopedPermissionsCheck } from './scoped-permissions/check.js';
import { scopedPermissionsGuidance } from './scoped-permissions/guidance.js';
import { jsonErrorResponsesCheck } from './json-error-responses/check.js';
import { jsonErrorResponsesGuidance } from './json-error-responses/guidance.js';
import { mcpDiscoveryCheck } from './mcp-discovery/check.js';
import { mcpDiscoveryGuidance } from './mcp-discovery/guidance.js';
import { a2aAgentCardCheck } from './a2a-agent-card/check.js';
import { a2aAgentCardGuidance } from './a2a-agent-card/guidance.js';
import { agentsJsonCheck } from './agents-json/check.js';
import { agentsJsonGuidance } from './agents-json/guidance.js';
import { pricingDiscoverableCheck } from './pricing-discoverable/check.js';
import { pricingDiscoverableGuidance } from './pricing-discoverable/guidance.js';
import { cartReachableCheck } from './cart-reachable/check.js';
import { cartReachableGuidance } from './cart-reachable/guidance.js';
import { commerceProtocolCheck } from './commerce-protocol/check.js';
import { commerceProtocolGuidance } from './commerce-protocol/guidance.js';

/** The definition of each check, in the order of the report. `CheckId` is the union of the ids. */
export const DEFINITIONS = defineChecks([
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
]);

/** The full check registry. To add a check, add its folder, then one line to each list here. */
export const CHECKS: readonly CheckDefinition[] = DEFINITIONS;

/** The fix guidance of each check, by check id. */
export const GUIDANCE: Readonly<Record<CheckId, GuidanceEntry>> = {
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
};
