import type { GuidanceEntry } from '../../report.js';

export const cartReachableGuidance: GuidanceEntry = {
  problem:
    'The cart has no content without JavaScript, so a shopping agent cannot start a purchase',
  standards: [],
  meaning:
    'A shopping agent must read the cart before it can buy. If the cart has content only after JavaScript runs, each agent that does not run JavaScript stops before the purchase.',
  steps: [
    'Render the contents of the cart on the server: the items, the quantities and the totals.',
    'Keep the cart at a URL that does not change, such as /cart. Do not use a dialog that has no URL.',
    'Make sure that the totals are in the HTML, and that the browser does not calculate them.',
  ],
};
