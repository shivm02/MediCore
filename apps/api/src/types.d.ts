import type { Role } from './rbac/permissions';
declare global {
  namespace Express {
    interface Request { id?: string; user?: { id: number; role: Role }; patient?: { id: number; userId: number | null }; }
  }
}
export {};
