import type { CheckDefinition } from '../types.js';
import { commerceChecks } from './commerce.js';
import { contentChecks } from './content.js';
import { discoveryChecks } from './discovery.js';
import { machineContentChecks } from './machine-content.js';
import { protocolChecks } from './protocols.js';
import { securityChecks } from './security.js';

/** The full check registry. To add a check, add it to the matching category file. */
export const CHECKS: readonly CheckDefinition[] = [
  ...discoveryChecks,
  ...contentChecks,
  ...securityChecks,
  ...machineContentChecks,
  ...protocolChecks,
  ...commerceChecks,
];
