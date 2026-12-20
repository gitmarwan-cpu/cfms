'use strict';

const mockUserOrganizationsFindMany = jest.fn();

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {
    user_organizations: {
      findMany: (...args) => mockUserOrganizationsFindMany(...args),
    },
  },
}));

const { getMyOrganizations } = require('../src/services/authService.ts');

describe('authService.getMyOrganizations logoUrl identity contract', () => {
  beforeEach(() => {
    mockUserOrganizationsFindMany.mockReset();
  });

  it('returns logoUrl (or null) alongside organization identity fields for switcher display', async () => {
    mockUserOrganizationsFindMany.mockResolvedValue([
      {
        is_primary: true,
        organizations: {
          id: 1,
          legal_name: 'Acme Foundation',
          short_name: 'AF',
          slug: 'acme',
          logo_url: '/api/public/acme/organization/logo?v=abc123def456',
        },
      },
      {
        is_primary: false,
        organizations: {
          id: 2,
          legal_name: 'Beta Relief',
          short_name: null,
          slug: 'beta',
          logo_url: null,
        },
      },
    ]);

    const result = await getMyOrganizations(42);
    expect(mockUserOrganizationsFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          organizations: {
            select: {
              id: true,
              legal_name: true,
              short_name: true,
              slug: true,
              logo_url: true,
            },
          },
        }),
      })
    );
    expect(result).toEqual([
      {
        id: 1,
        name: 'Acme Foundation',
        shortName: 'AF',
        slug: 'acme',
        logoUrl: '/api/public/acme/organization/logo?v=abc123def456',
        isPrimary: true,
      },
      {
        id: 2,
        name: 'Beta Relief',
        shortName: null,
        slug: 'beta',
        logoUrl: null,
        isPrimary: false,
      },
    ]);
  });
});
