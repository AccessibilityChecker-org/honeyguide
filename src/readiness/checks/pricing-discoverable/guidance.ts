import type { GuidanceEntry } from '../../report.js';

export const pricingDiscoverableGuidance: GuidanceEntry = {
  problem: 'A machine cannot read your prices, so an assistant omits you from a comparison',
  standards: ['schema.org'],
  meaning:
    'The price is the fact about a product that customers ask for most. An assistant that compares products needs the price as a number. The price can be only in the layout of a marketing page, or behind a form for a quote. The assistant then omits you from the comparison.',
  steps: [
    'Publish prices at a URL that does not change, or as schema.org Offer data on the product page.',
    'Include the currency and the availability, and not only the number.',
    'Keep the price in the markup equal to the price that the page shows.',
  ],
  good: {
    label: 'A price with a currency',
    lang: 'html',
    code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Offer",
  "price": "24.00",
  "priceCurrency": "GBP",
  "availability": "https://schema.org/InStock"
}
</script>`,
  },
};
