'use strict';

const mockPrisma = {
  organizations: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  countries: { findFirst: jest.fn() },
  governorates: { findFirst: jest.fn() },
  districts: { findFirst: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({ recordAuditEvent: jest.fn().mockResolvedValue(1) }));

const orgService = require('../src/services/organizationService.ts');
const platformService = require('../src/services/platformTenantService.ts');
const { authorizePlatformPermission } = require('../src/middlewares/auth.ts');


beforeEach(() => {
  Object.values(mockPrisma).forEach((m) => Object.values(m).forEach?.((fn) => fn.mockReset?.()));
  mockPrisma.$transaction.mockImplementation(async (cb) => cb(mockPrisma));
  mockPrisma.organizations.update.mockResolvedValue({});
  mockPrisma.countries.findFirst.mockImplementation(async ({ where }) => ([1, 2].includes(where.id) ? { id: where.id } : null));
  // governorate 10 belongs to country 1, governorate 20 to country 2
  mockPrisma.governorates.findFirst.mockImplementation(async ({ where }) =>
    ({ 10: 1, 20: 2 })[where.id] === where.country_id ? { id: where.id } : null);
  // district 100 belongs to governorate 10, district 200 to governorate 20
  mockPrisma.districts.findFirst.mockImplementation(async ({ where }) =>
    ({ 100: 10, 200: 20 })[where.id] === where.governorate_id ? { id: where.id } : null);
});

describe('geographic update (Country → Province → District)', () => {
  const current = { countryId: 1, governorateId: 10, districtId: 100 };

  it('invalidates unsent children when the parent changes', () => {
    expect(orgService.resolveLocationUpdate(current, { countryId: 2 })).toEqual({ countryId: 2, governorateId: null, districtId: null });
    expect(orgService.resolveLocationUpdate(current, { countryId: 1, governorateId: 10 })).toEqual(current);
    expect(orgService.resolveLocationUpdate({ ...current, governorateId: 10 }, { governorateId: 20, countryId: 2 }))
      .toEqual({ countryId: 2, governorateId: 20, districtId: null });
  });

  it('platform update saves a changed country, province and district', async () => {
    mockPrisma.organizations.findFirst
      .mockResolvedValueOnce({ id: 5, country_id: 1, governorate_id: 10, district_id: 100, lifecycle_status: 'active' })
      .mockResolvedValue({ id: 5, slug: 'acme', logo_url: null, country_id: 2, governorate_id: 20, district_id: 200 });
    await platformService.updateTenant(5, { countryId: 2, governorateId: 20, districtId: 200 }, 9);
    expect(mockPrisma.organizations.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 5 },
      data: expect.objectContaining({ country_id: 2, governorate_id: 20, district_id: 200 }),
    }));
  });

  it('rejects a province that does not belong to the country and a district outside the province', async () => {
    const existing = { id: 5, country_id: 1, governorate_id: 10, district_id: 100, lifecycle_status: 'active' };
    mockPrisma.organizations.findFirst.mockResolvedValue(existing);
    await expect(platformService.updateTenant(5, { countryId: 2, governorateId: 10 }, 9)).rejects.toMatchObject({ statusCode: 422 });
    await expect(platformService.updateTenant(5, { countryId: 1, governorateId: 10, districtId: 200 }, 9)).rejects.toMatchObject({ statusCode: 422 });
    expect(mockPrisma.organizations.update).not.toHaveBeenCalled();
  });

  it('clears stale province/district server-side when only the country is sent', async () => {
    mockPrisma.organizations.findFirst.mockResolvedValueOnce({ id: 5, country_id: 1, governorate_id: 10, district_id: 100, lifecycle_status: 'active' })
      .mockResolvedValue({ id: 5, slug: 'acme' });
    await platformService.updateTenant(5, { countryId: 2 }, 9);
    expect(mockPrisma.organizations.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ country_id: 2, governorate_id: null, district_id: null }),
    }));
  });
});

describe('platform RBAC', () => {
  it('denies users without the platform permission and unauthenticated requests', () => {
    const next = jest.fn();
    authorizePlatformPermission('platform.tenant.lifecycle')({ user: { id: 1, platformPermissions: [] } }, {}, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    const next2 = jest.fn();
    authorizePlatformPermission('platform.tenant.lifecycle')({}, {}, next2);
    expect(next2).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
  });
});
