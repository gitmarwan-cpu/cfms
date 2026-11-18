'use strict';

const { validationResult } = require('express-validator');
jest.mock('../src/services/referenceDataService', () => ({
  resolveActiveItem: jest.fn(),
}));
const { reclassificationValidation } = require('../src/validations/complaintValidation.ts');

const validate = async (body) => {
  const request = { params: { id: '42' }, body: { ...body } };
  for (const chain of reclassificationValidation) await chain.run(request);
  return { request, errors: validationResult(request).array() };
};

describe('reclassification request validation without a database', () => {
  it('accepts category and priority changes, including explicit priority clearing', async () => {
    await expect(validate({ category: 'staff_behavior', priority: 'high' }).then(({ errors }) => errors)).resolves.toHaveLength(0);
    await expect(validate({ category: 'staff_behavior', priority: null }).then(({ errors }) => errors)).resolves.toHaveLength(0);
  });

  it.each([
    [{}, 'يجب تحديد التصنيف أو الأولوية'],
    [{ category: null }, 'لا يمكن إلغاء تصنيف الشكوى'],
    [{ category: 'staff_behavior', note: 'غير مسموح' }, 'حقول إعادة التصنيف غير مسموحة'],
    [{ priority: '   ' }, 'أولوية الشكوى غير صالحة'],
  ])('rejects invalid payload %j', async (body, message) => {
    const { errors } = await validate(body);
    expect(errors.some((error) => error.msg === message)).toBe(true);
  });
});
