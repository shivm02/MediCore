import { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from './errors';
import { ah } from './auth';
import { audit } from '../audit';
import { authorizePatientAccess } from '../authz/patientAccess';
import { Category } from '../authz/policy';

// Authorize + audit (fail-closed) in one call. Used by route middleware and by handlers whose patient id is in the body.
export async function guard(req: Request, patientId: number, category: Category, action: string,
  resource: { type: string; id?: number | string } = { type: 'patient', id: patientId }): Promise<void> {
  const d = await authorizePatientAccess(req.user!, patientId, category);
  await audit(req, {
    action, resourceType: resource.type, resourceId: resource.id, patientId,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason },
  }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
}

// Guards every /patients/:patientId/* route.
export const patientAccess = (category: Category, action: string): RequestHandler => ah(async (req, _res, next) => {
  const id = z.coerce.number().int().positive().safeParse(req.params.patientId);
  if (!id.success) throw new AppError(404, 'NOT_FOUND', 'Patient not found');
  await guard(req, id.data, category, action);
  req.patient = { id: id.data, userId: null };
  next();
});
