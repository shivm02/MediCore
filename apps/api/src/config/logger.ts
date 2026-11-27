import pino from 'pino';
// Redact PHI-like and credential fields so they never reach logs.
export const logger = pino({
  redact: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.full_name', '*.date_of_birth', '*.phone', '*.email'],
});
