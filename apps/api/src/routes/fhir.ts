import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { toFhirAppointment, toFhirEncounter, toFhirObservation, toFhirPatient } from '../services/fhir';

export const fhirRouter = Router();

const patientSchema = z.object({
  id: z.string().min(1),
  mrn: z.string().min(1),
  first_name: z.string().min(1),
  last_name: z.string().min(1),
  dob: z.string().min(4),
  sex: z.string().optional(),
});

fhirRouter.post('/Patient/export', requireAuth, (req, res, next) => {
  try {
    const parsed = patientSchema.parse(req.body);
    res.status(200).json({ fhir: toFhirPatient(parsed) });
  } catch (err) {
    next(err);
  }
});

fhirRouter.post('/Appointment/export', requireAuth, (req, res) => {
  res.status(200).json({ fhir: toFhirAppointment(req.body) });
});

fhirRouter.post('/Encounter/export', requireAuth, (req, res) => {
  res.status(200).json({ fhir: toFhirEncounter(req.body) });
});

fhirRouter.post('/Observation/export', requireAuth, (req, res) => {
  res.status(200).json({ fhir: toFhirObservation(req.body) });
});
