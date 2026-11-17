import type { GuidanceEntry } from '../../report.js';

export const highValueSchemaGuidance: GuidanceEntry = {
  problem:
    'Your main entities have no markup, so an agent cannot read your products, articles or answers',
  standards: ['schema.org'],
  meaning:
    'WebSite and WebPage markup gives an agent almost no information. An assistant can do more with the types that describe your entities: products with offers, articles with authors, and questions with answers.',
  steps: [
    'Add markup for your main entity type. Use Product and Offer for a shop, Article and Author for a publisher, and FAQPage for support pages.',
    'Add BreadcrumbList, so that an agent knows where a page is in your site structure.',
    'Keep the markup equal to the content that the page shows.',
  ],
  good: {
    label: 'A question and its answer in a form that a machine can read',
    lang: 'html',
    code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "FAQPage",
  "mainEntity": [{
    "@type": "Question",
    "name": "Do you accept new patients?",
    "acceptedAnswer": { "@type": "Answer", "text": "Yes, at all locations." }
  }]
}
</script>`,
  },
};
