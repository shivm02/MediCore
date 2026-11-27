import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { logger } from '../config/logger';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}
// Consistent error envelope: { error: { code, message, details?, requestId } }. No stack traces to clients.
export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const requestId = (req as any).id;
  if (err instanceof ZodError) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: err.flatten(), requestId } });
  }
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details, requestId } });
  }
  // Postgres exclusion violation => overlapping appointment (capstone)
  if (err?.code === '23P01') {
    if (err.constraint === 'no_schedule_overlap')
      return res.status(409).json({ error: { code: 'SCHEDULE_OVERLAP', message: 'Schedule blocks overlap', requestId } });
    return res.status(409).json({ error: { code: 'APPOINTMENT_CONFLICT', message: 'Provider already booked for that time', requestId } });
  }
  // Database state-machine triggers are a backstop; services check first. Never leak trigger text.
  if (err?.code === 'P0001') {
    return res.status(409).json({ error: { code: 'INVALID_STATE', message: 'Operation not allowed in the current state', requestId } });
  }
  logger.error({ err: err?.message, requestId }, 'unhandled error');
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong', requestId } });
}
