import type { GuidanceEntry } from '../../report.js';

export const commerceProtocolGuidance: GuidanceEntry = {
  problem:
    'The shop has no checkout for machines, so a purchase by an agent fails when your pages change',
  standards: ['UCP', 'ACP'],
  meaning:
    'With an agent commerce protocol, a shopping agent completes a purchase through a defined interface. Without one, the agent must complete your checkout form. Each purchase by an agent then fails when you change that form.',
  steps: [
    'Publish a checkout interface for machines: UCP at /.well-known/ucp, or ACP at /.well-known/acp.json.',
    'Describe what a customer can buy and what a purchase needs.',
    'Keep the checkout for persons as it is.',
  ],
};
