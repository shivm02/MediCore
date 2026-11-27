import { Router } from 'express';
import { requireAuth } from '../middleware/auth';

export const analyticsRouter = Router();

async function forwardToAnalytics(path: string, body: unknown, reqId?: string) {
  const baseUrl = process.env.ANALYTICS_URL || 'http://analytics:8000';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(reqId ? { 'x-request-id': reqId } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

for (const endpoint of [
  { route: '/labs/validate', target: '/v1/processing/labs/validate' },
  { route: '/utilization', target: '/v1/analytics/utilization' },
  { route: '/wait-times', target: '/v1/analytics/wait-times' },
  { route: '/lab-turnaround', target: '/v1/analytics/lab-turnaround' },
  { route: '/population', target: '/v1/analytics/population' },
]) {
  analyticsRouter.post(endpoint.route, requireAuth, async (req, res) => {
    try {
      const result = await forwardToAnalytics(endpoint.target, req.body, (req as any).id);
      res.status(result.status).json(result.data);
    } catch {
      res.status(503).json({ error: 'analytics_unavailable', message: 'Analytics service timed out or is unreachable.' });
    }
  });
}
