import { openapi } from '../src/openapi.js';

const required = [
  '/api/orders',
  '/api/orders/{id}',
  '/api/orders/{id}/status',
  '/api/orders/{id}/track',
  '/api/riders/{id}/location',
  '/api/riders/{id}/offers',
  '/api/riders/{id}/offers/{offerId}/accept',
  '/api/payments/webhook',
  '/api/support/ask',
  '/api/eval/actors',
];

let failed = false;
for (const path of required) {
  if (!openapi.paths[path]) {
    console.error(`Missing OpenAPI path: ${path}`);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log(`OpenAPI OK: ${Object.keys(openapi.paths).length} paths documented`);
