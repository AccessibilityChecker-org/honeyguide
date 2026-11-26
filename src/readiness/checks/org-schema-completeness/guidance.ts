import type { GuidanceEntry } from '../../report.js';

export const orgSchemaCompletenessGuidance: GuidanceEntry = {
  problem: 'The Organization data does not say who you are and how to contact you',
  standards: ['schema.org'],
  meaning:
    'A model uses the Organization node to answer the question "who are they, and how do I contact them". When the node has few fields, the assistant collects your data from other sources. Those sources can be old, or they can describe another organisation.',
  steps: [
    'Publish an Organization node with name, url and logo.',
    'Add contactPoint and address, so that an agent can contact you and not only describe you.',
    'Use sameAs to link to the profiles that are yours.',
  ],
  good: {
    label: 'Organization data that an agent can use',
    lang: 'html',
    code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Organization",
  "name": "Example Health",
  "url": "https://example.com",
  "logo": "https://example.com/logo.png",
  "contactPoint": {
    "@type": "ContactPoint",
    "telephone": "+1-484-337-4000",
    "contactType": "customer service"
  },
  "sameAs": ["https://www.linkedin.com/company/example-health"]
}
</script>`,
  },
};
