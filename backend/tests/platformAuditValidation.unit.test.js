'use strict';

const { validationResult } = require('express-validator');
const { auditLogListValidation } = require('../src/validations/auditValidation.ts');

const validate = async (query) => {
  const request = { query: { ...query } };
  for (const chain of auditLogListValidation) await chain.run(request);
  return validationResult(request).array();
};

describe('platform audit organization filter validation', () => {
  it('accepts a positive organizationId', async () => {
    await expect(validate({ organizationId: '42' })).resolves.toEqual([]);
  });

  it.each(['', 'invalid', '0', '-1', '1.5'])('rejects invalid organizationId %s', async (organizationId) => {
    const errors = await validate({ organizationId });
    expect(errors.some((error) => error.path === 'organizationId')).toBe(true);
  });
});

describe('platform audit filter validation', () => {
  const expectFieldRejected = async (field, value) => {
    const errors = await validate({ [field]: value });
    expect(errors.some((error) => error.path === field)).toBe(true);
  };

  it('accepts valid action and search values', async () => {
    await expect(validate({ action: 'user.login', search: 'complaint' })).resolves.toEqual([]);
  });

  it('accepts action and search at the 120-character maximum', async () => {
    const value = 'x'.repeat(120);
    await expect(validate({ action: value, search: value })).resolves.toEqual([]);
  });

  it('rejects action and search values longer than 120 characters', async () => {
    const value = 'x'.repeat(121);
    await expectFieldRejected('action', value);
    await expectFieldRejected('search', value);
  });

  it('rejects empty action and search values', async () => {
    await expectFieldRejected('action', '');
    await expectFieldRejected('search', '');
  });

  it('accepts valid ISO-8601 dateFrom and dateTo values', async () => {
    await expect(validate({ dateFrom: '2026-01-01', dateTo: '2026-12-31T23:59:59Z' })).resolves.toEqual([]);
  });

  it('rejects invalid date formats', async () => {
    await expectFieldRejected('dateFrom', 'not-a-date');
    await expectFieldRejected('dateFrom', '2026/01/02');
    await expectFieldRejected('dateTo', 'not-a-date');
    await expectFieldRejected('dateTo', '12/31/2026');
  });

  it('rejects empty date values because optional() skips undefined, not empty strings', async () => {
    await expectFieldRejected('dateFrom', '');
    await expectFieldRejected('dateTo', '');
  });
});
