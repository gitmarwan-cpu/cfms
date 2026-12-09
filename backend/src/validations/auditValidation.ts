import { query } from 'express-validator';
const auditLogListValidation = [
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 100 }),
  query('entityType').optional().isLength({ min: 1, max: 100 }),
  query('entityId').optional().isInt({ min: 1 }),
  query('organizationId').optional().isInt({ min: 1 }),
  query('action').optional().isLength({ min: 1, max: 120 }),
  query('search').optional().isLength({ min: 1, max: 120 }),
  query('dateFrom').optional().isISO8601(),
  query('dateTo').optional().isISO8601(),
];

export { auditLogListValidation };
