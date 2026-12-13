'use strict';

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {},
}));

const { authorizePermission } = require('../src/middlewares/auth.ts');

const invokeAuditAuthorization = (user) => {
  const middleware = authorizePermission('audit.view');
  const next = jest.fn();
  middleware({ user, organizationId: 17 }, {}, next);
  return next;
};

describe('audit.view authorization contract', () => {
  it('allows audit.view without the admin role code', () => {
    const next = invokeAuditAuthorization({
      roleCodes: ['compliance_officer'],
      permissions: [{ code: 'audit.view', organizationId: 17, orgUnitId: null }],
    });

    expect(next).toHaveBeenCalledWith();
  });

  it('rejects the admin role code without audit.view', () => {
    const next = invokeAuditAuthorization({
      roleCodes: ['admin'],
      permissions: [],
    });

    const [error] = next.mock.calls[0];
    expect(error).toMatchObject({ statusCode: 403 });
  });

  it('rejects an unauthorized user with 403', () => {
    const next = invokeAuditAuthorization({
      roleCodes: ['staff'],
      permissions: [{ code: 'audit.view', organizationId: 18, orgUnitId: null }],
    });

    const [error] = next.mock.calls[0];
    expect(error).toMatchObject({ statusCode: 403 });
  });

  it('keeps audit permission tenant-scoped', () => {
    const next = invokeAuditAuthorization({
      permissions: [{ code: 'audit.view', organizationId: 18, orgUnitId: null }],
    });
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });
  });
});
