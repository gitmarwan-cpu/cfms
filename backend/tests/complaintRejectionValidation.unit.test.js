'use strict';

const { validationResult } = require('express-validator');
jest.mock('../src/services/referenceDataService', () => ({
  resolveActiveItem: jest.fn(),
}));
const { updateStatusValidation } = require('../src/validations/complaintValidation.ts');

const validate = async (body) => {
  const request = { params: { id: '42' }, body: { ...body } };
  for (const chain of updateStatusValidation) await chain.run(request);
  return { request, errors: validationResult(request).array() };
};

describe('rejection reason validation without a database', () => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a %s reason', async (_label, note) => {
    const { errors } = await validate({ status: 'rejected', note });
    expect(errors.some((error) => error.msg === 'سبب الرفض مطلوب عند رفض الشكوى')).toBe(true);
  });

  it('rejects a reason over 1,000 characters', async () => {
    const { errors } = await validate({ status: 'rejected', note: 'x'.repeat(1001) });
    expect(errors.some((error) => error.msg === 'الملاحظة يجب ألا تتجاوز 1000 حرف')).toBe(true);
  });

  it('accepts and trims a valid rejection reason', async () => {
    const { request, errors } = await validate({ status: 'rejected', note: '  سبب رفض موثق  ' });
    expect(errors).toHaveLength(0);
    expect(request.body.note).toBe('سبب رفض موثق');
  });

  it('keeps reasons optional for unrelated non-terminal transitions', async () => {
    const { errors } = await validate({ status: 'in_review' });
    expect(errors).toHaveLength(0);
  });
});
