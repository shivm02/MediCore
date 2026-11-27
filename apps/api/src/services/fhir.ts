export interface SyntheticPatient {
  id: string;
  mrn: string;
  first_name: string;
  last_name: string;
  dob: string;
  sex?: string;
}

export interface SyntheticAppointment {
  id: string;
  patient_id: string;
  provider_id: string;
  status: string;
  start_time: string;
  end_time: string;
}

export interface SyntheticEncounter {
  id: string;
  patient_id: string;
  provider_id: string;
  status: string;
  started_at: string;
}

export interface SyntheticObservation {
  id: string;
  patient_id: string;
  test_code: string;
  value: number;
  unit: string;
  recorded_at: string;
}

export function toFhirPatient(p: SyntheticPatient) {
  return {
    resourceType: 'Patient',
    id: p.id,
    identifier: [{ system: 'urn:medicore:mrn', value: p.mrn }],
    name: [{ family: p.last_name, given: [p.first_name] }],
    birthDate: p.dob,
    gender: p.sex || 'unknown',
  };
}

export function toFhirAppointment(a: SyntheticAppointment) {
  const statusMap: Record<string, string> = {
    SCHEDULED: 'booked',
    CHECKED_IN: 'arrived',
    COMPLETED: 'fulfilled',
    CANCELLED: 'cancelled',
    NO_SHOW: 'noshow',
  };
  return {
    resourceType: 'Appointment',
    id: a.id,
    status: statusMap[a.status.toUpperCase()] || 'proposed',
    start: a.start_time,
    end: a.end_time,
    participant: [
      { actor: { reference: `Patient/${a.patient_id}` }, status: 'accepted' },
      { actor: { reference: `Practitioner/${a.provider_id}` }, status: 'accepted' },
    ],
  };
}

export function toFhirEncounter(e: SyntheticEncounter) {
  return {
    resourceType: 'Encounter',
    id: e.id,
    status: e.status.toLowerCase() === 'closed' ? 'finished' : 'in-progress',
    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
    subject: { reference: `Patient/${e.patient_id}` },
    period: { start: e.started_at },
  };
}

export function toFhirObservation(o: SyntheticObservation) {
  return {
    resourceType: 'Observation',
    id: o.id,
    status: 'final',
    code: { coding: [{ system: 'urn:medicore:lab', code: o.test_code }] },
    subject: { reference: `Patient/${o.patient_id}` },
    effectiveDateTime: o.recorded_at,
    valueQuantity: { value: o.value, unit: o.unit },
  };
}

export async function pushFhirResource(
  resourceType: string,
  resource: Record<string, unknown>,
  options?: { baseUrl?: string; timeoutMs?: number; retries?: number }
) {
  const baseUrl = options?.baseUrl || process.env.FHIR_BASE_URL || 'http://fhir-mock:8080/fhir';
  const timeoutMs = options?.timeoutMs ?? 3000;
  const maxRetries = options?.retries ?? 2;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/${resourceType}`, {
        method: 'POST',
        headers: { 'content-type': 'application/fhir+json' },
        body: JSON.stringify(resource),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`FHIR upstream returned ${res.status}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
    }
  }
  throw lastError;
}
