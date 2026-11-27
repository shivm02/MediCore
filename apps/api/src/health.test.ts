import { describe, it, expect } from 'vitest';
import request from 'supertest';
describe('health', () => {
  it('GET /health returns ok and a request id', async () => {
    const { buildApp } = await import('./app');
    const res = await request(buildApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});
