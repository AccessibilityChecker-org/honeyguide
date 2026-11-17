import type { GuidanceEntry } from '../../report.js';

export const jsonLdGuidance: GuidanceEntry = {
  problem: 'The page has no structured data, so an agent must derive your facts from the layout',
  standards: ['schema.org', 'JSON-LD 1.1'],
  meaning:
    'Structured data is the part of your page that a machine can read without interpretation. Without it, an agent derives a price from the layout. With it, the agent reads the price as a number with a currency.',
  steps: [
    'Add JSON-LD in a script element. Do not spread microdata through the markup.',
    'Describe the entity that is the subject of the page.',
    'Validate the block. A parser ignores a block with a syntax error completely.',
  ],
  good: {
    label: 'A product that an agent can read directly',
    lang: 'html',
    code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Product",
  "name": "Blue Widget",
  "offers": {
    "@type": "Offer",
    "price": "24.00",
    "priceCurrency": "GBP",
    "availability": "https://schema.org/InStock"
  }
}
</script>`,
  },
  docs: { label: 'schema.org', url: 'https://schema.org/' },
};
