import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate, requirePermission } from '../middleware/auth';
import { audit } from '../audit';

export const departmentsRouter = Router();
departmentsRouter.use(authenticate);

departmentsRouter.get('/', ah(async (_req, res) => {
  const { rows } = await pool.query('SELECT id, name FROM departments ORDER BY name');
  res.json({ data: rows });
}));

departmentsRouter.post('/', requirePermission('department:manage'), ah(async (req, res) => {
  const { name } = z.object({ name: z.string().trim().min(2).max(100) }).parse(req.body);
  try {
    const { rows } = await pool.query('INSERT INTO departments (name) VALUES ($1) RETURNING id, name', [name]);
    await audit(req, { action: 'department.created', resourceType: 'department', resourceId: rows[0].id, outcome: 'allowed' });
    res.status(201).json(rows[0]);
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'DEPARTMENT_EXISTS', 'A department with that name already exists');
    throw e;
  }
}));
