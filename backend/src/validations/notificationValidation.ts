import { param, query } from 'express-validator';
const notificationListValidation = [
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 100 }),
  query('unreadOnly').optional().isBoolean(),
];
const notificationIdValidation = [param('id').isInt({ min: 1 })];
const notificationOutboxListValidation = [
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 100 }),
  query('status').optional().isIn(['pending', 'processing', 'delivered', 'failed']),
];

export { notificationListValidation, notificationIdValidation, notificationOutboxListValidation };
