import { env } from '../config/env.js';

export function assertApiKey(request) {
  const key = request.headers?.['x-api-key'] || request.get?.('x-api-key') || '';
  return key && key === env.apiKey;
}
