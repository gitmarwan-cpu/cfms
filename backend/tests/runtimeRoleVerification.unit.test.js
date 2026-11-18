const {
  evaluateRuntimeRoleRows,
  verifyRuntimeDatabaseRole,
} = require('../src/prisma/runtimeRoleVerification.ts');

const baseRow = (overrides = {}) => ({
  database_name: 'cfms_db',
  session_user: 'cfms_app',
  runtime_user: 'cfms_app',
  is_superuser: false,
  can_create_database: false,
  can_create_role: false,
  is_replication: false,
  bypasses_rls: false,
  table_owner: 'cfms_schema_owner',
  reachable_role: 'cfms_app',
  is_runtime_role: true,
  reachable_via_inherit: false,
  reachable_via_set: false,
  reachable_via_admin: false,
  all_membership_edges_allow_inherit: true,
  all_membership_edges_allow_set: true,
  has_admin_option: false,
  can_select: true,
  can_insert: true,
  can_update: false,
  can_delete: false,
  ...overrides,
});

describe('isolated runtime database role verification', () => {
  test('accepts the exact cfms_app/cfms_db identity with required history privileges', () => {
    expect(evaluateRuntimeRoleRows([baseRow()])).toEqual([]);
  });

  test('production verification does not accept caller-supplied identity overrides', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        baseRow({ database_name: 'other_db', session_user: 'other_role', runtime_user: 'other_role' }),
      ]),
    };

    await expect(
      verifyRuntimeDatabaseRole(client, { expectedDatabase: 'other_db', expectedRole: 'other_role' })
    ).rejects.toThrow(/cfms_db|cfms_app/);
  });

  test.each([
    ['wrong database', { database_name: 'cfms_test' }],
    ['wrong session role', { session_user: 'postgres' }],
    ['wrong role', { runtime_user: 'postgres' }],
    ['superuser', { is_superuser: true }],
    ['createdb', { can_create_database: true }],
    ['createrole', { can_create_role: true }],
    ['replication', { is_replication: true }],
    ['bypassrls', { bypasses_rls: true }],
  ])('rejects %s', (_label, overrides) => {
    expect(evaluateRuntimeRoleRows([baseRow(overrides)])).not.toEqual([]);
  });

  test.each([
    ['direct INHERIT TRUE', true],
    ['multi-level INHERIT TRUE', true],
  ])('rejects a dangerous object privilege through %s', (_label, inherited) => {
    const reached = baseRow({
      reachable_role: 'inherited_writer',
      is_runtime_role: false,
      can_update: true,
      reachable_via_inherit: inherited,
      all_membership_edges_allow_inherit: inherited,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/UPDATE/);
  });

  test('does not treat a direct INHERIT FALSE membership as effective', () => {
    const reached = baseRow({
      reachable_role: 'non_inherited_writer',
      is_runtime_role: false,
      can_update: true,
      reachable_via_inherit: false,
      all_membership_edges_allow_inherit: false,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached])).toEqual([]);
  });

  test('does not treat a multi-level path with one INHERIT FALSE edge as effective', () => {
    const reached = baseRow({
      reachable_role: 'partially_inherited_writer',
      is_runtime_role: false,
      can_update: true,
      reachable_via_inherit: false,
      all_membership_edges_allow_inherit: false,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached])).toEqual([]);
  });

  test('does not use an intermediate NOINHERIT role as an extra blocker', () => {
    const reached = baseRow({
      reachable_role: 'writer_behind_noinherit_role',
      is_runtime_role: false,
      can_update: true,
      reachable_via_inherit: true,
      all_membership_edges_allow_inherit: true,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/UPDATE/);
  });

  test('does not treat a special role attribute as inherited object privilege', () => {
    const reached = baseRow({
      reachable_role: 'inherited_superuser',
      is_runtime_role: false,
      is_superuser: true,
      reachable_via_inherit: true,
      all_membership_edges_allow_inherit: true,
      reachable_via_set: false,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached])).toEqual([]);
  });

  test('rejects a dangerous special attribute through a valid SET ROLE path', () => {
    const reached = baseRow({
      reachable_role: 'settable_superuser',
      is_runtime_role: false,
      is_superuser: true,
      reachable_via_set: true,
      all_membership_edges_allow_set: true,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/superuser/);
  });

  test('rejects a multi-level SET ROLE path only when every edge permits SET', () => {
    const reached = baseRow({
      reachable_role: 'nested_settable_writer',
      is_runtime_role: false,
      can_update: true,
      reachable_via_set: true,
      all_membership_edges_allow_set: true,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/UPDATE/);

    const disabledEdge = { ...reached, reachable_via_set: false, all_membership_edges_allow_set: false };
    expect(evaluateRuntimeRoleRows([baseRow(), disabledEdge])).toEqual([]);
  });

  test('allows a membership path whose options do not expose effective privilege', () => {
    const unreachable = baseRow({
      reachable_role: 'non_effective_writer',
      is_runtime_role: false,
      can_update: true,
      reachable_via_inherit: false,
      reachable_via_set: false,
      reachable_via_admin: false,
      all_membership_edges_allow_inherit: false,
      all_membership_edges_allow_set: false,
      has_admin_option: false,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), unreachable])).toEqual([]);
  });

  test('rejects ADMIN capability independently of INHERIT and SET', () => {
    const reached = baseRow({
      reachable_role: 'admin_capable_role',
      is_runtime_role: false,
      reachable_via_admin: true,
      has_admin_option: true,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/ADMIN/);
  });

  test('does not treat an ADMIN option behind an unusable path as effective', () => {
    const reached = baseRow({
      reachable_role: 'unreachable_admin_role',
      is_runtime_role: false,
      reachable_via_admin: false,
      has_admin_option: true,
      reachable_via_set: false,
      reachable_via_inherit: false,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached])).toEqual([]);
  });

  test('rejects an indirect ADMIN option when the path can SET to the member role', () => {
    const reached = baseRow({
      reachable_role: 'indirect_admin_role',
      is_runtime_role: false,
      reachable_via_set: true,
      reachable_via_admin: true,
      has_admin_option: true,
    });

    expect(evaluateRuntimeRoleRows([baseRow(), reached]).join(' ')).toMatch(/ADMIN/);
  });
});
