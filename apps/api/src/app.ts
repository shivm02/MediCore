import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { requestId } from './middleware/requestId';
import { errorHandler } from './middleware/errors';
import { health } from './routes/health';
import { logger } from './config/logger';
import { authRouter } from './routes/auth';
import { adminRouter } from './routes/admin';
import { patientsRouter } from './routes/patients';
import { auditRouter } from './routes/audit';
import { departmentsRouter } from './routes/departments';
import { providersRouter } from './routes/providers';
import { appointmentsRouter } from './routes/appointments';
import { waitingListRouter } from './routes/waitingList';
import { encountersRouter } from './routes/encounters';
import { billingRouter } from './routes/billing';
import { ordersRouter } from './routes/orders';
import { fhirRouter } from './routes/fhir';
import { analyticsRouter } from './routes/analytics';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestId);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(pinoHttp({ logger, genReqId: (req) => (req as any).id }));
  app.use(health);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/patients', patientsRouter);
  app.use('/api/v1/audit-logs', auditRouter);
  app.use('/api/v1/departments', departmentsRouter);
  app.use('/api/v1/providers', providersRouter);
  app.use('/api/v1/appointments', appointmentsRouter);
  app.use('/api/v1/waiting-list', waitingListRouter);
  app.use('/api/v1/encounters', encountersRouter);
  app.use('/api/v1/invoices', billingRouter);
  app.use('/api/v1', ordersRouter);   // /encounters/:id/prescriptions|lab-orders, /prescriptions/:id/*, /lab-orders/*, /lab-tests
  app.use('/api/v1/fhir', fhirRouter);
  app.use('/api/v1/analytics', analyticsRouter);
  app.use(errorHandler);
  return app;
}
