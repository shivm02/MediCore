import { describe, it, expect } from 'vitest';
import { toFhirPatient, toFhirAppointment, toFhirEncounter, toFhirObservation } from './services/fhir';

describe('FHIR R4 mappers', () => {
  it('maps synthetic patient to FHIR Patient resource', () => {
    const res = toFhirPatient({
      id: 'pat-1',
      mrn: 'MRN-001',
      first_name: 'Asha',
      last_name: 'Rao',
      dob: '1990-05-12',
      sex: 'female',
    });
    expect(res.resourceType).toBe('Patient');
    expect(res.identifier[0].value).toBe('MRN-001');
  });

  it('maps appointment, encounter, and observation resources', () => {
    expect(toFhirAppointment({ id: 'a1', patient_id: 'p1', provider_id: 'd1', status: 'SCHEDULED', start_time: '2026-01-10T09:00:00Z', end_time: '2026-01-10T09:30:00Z' }).status).toBe('booked');
    expect(toFhirEncounter({ id: 'e1', patient_id: 'p1', provider_id: 'd1', status: 'closed', started_at: '2026-01-10T09:05:00Z' }).status).toBe('finished');
    expect(toFhirObservation({ id: 'o1', patient_id: 'p1', test_code: 'GLU', value: 90, unit: 'mg/dL', recorded_at: '2026-01-10T10:00:00Z' }).valueQuantity.value).toBe(90);
  });
});
