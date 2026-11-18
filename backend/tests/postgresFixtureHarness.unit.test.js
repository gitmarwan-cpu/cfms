'use strict';

const {
  FixtureHarnessError,
  createPostgresFixtureHarness,
  parseSchemaMetadata,
  parseSchemaMetadataText,
} = require('./postgresFixtureHarness');

const schema = parseSchemaMetadata();

const relationshipsFor = (model, overrides = {}) => {
  const relationships = {};
  for (const relation of schema.get(model).foreignKeys) relationships[relation.field] = null;
  return { ...relationships, ...overrides };
};

const cloneRows = (rows) => new Map([...rows].map(([model, modelRows]) => [
  model,
  new Map([...modelRows].map(([id, row]) => [id, { ...row }])),
]));

const valuesEqual = (actual, expected) => {
  if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
  if (typeof actual === 'number' || typeof actual === 'bigint') return String(actual) === String(expected);
  if (typeof expected === 'number' || typeof expected === 'bigint') return String(actual) === String(expected);
  return JSON.stringify(actual) === JSON.stringify(expected);
};

const makeCleanupClient = (initialRows, options = {}) => {
  const rows = new Map(Object.entries(initialRows).map(([model, modelRows]) => [
    model,
    new Map(modelRows.map((row) => [String(row.id), { ...row }])),
  ]));
  const operations = [];
  const calls = [];
  const delegates = {};
  let failOnceForId = options.failOnceForId ? String(options.failOnceForId) : null;

  for (const [model, modelRows] of rows) {
    delegates[model] = {
      findUnique: jest.fn(async ({ where, select }) => {
        const row = modelRows.get(String(where.id));
        if (!row) return null;
        return Object.fromEntries(Object.keys(select).map((field) => [field, row[field]]));
      }),
      deleteMany: jest.fn(async ({ where }) => {
        calls.push({ model, where: { ...where } });
        const row = modelRows.get(String(where.id));
        if (options.beforeDelete) options.beforeDelete({ model, row, where });
        if (failOnceForId === String(where.id)) {
          failOnceForId = null;
          throw new Error(`simulated delete failure for ${model}:${where.id}`);
        }
        if (!row || !Object.entries(where).every(([field, expected]) => valuesEqual(row[field], expected))) {
          return { count: 0 };
        }
        modelRows.delete(String(where.id));
        operations.push({ model, id: String(where.id) });
        return { count: 1 };
      }),
    };
  }

  return {
    ...delegates,
    operations,
    calls,
    $transaction: jest.fn(async (callback) => {
      const snapshot = cloneRows(rows);
      const operationCount = operations.length;
      try {
        return await callback(delegates);
      } catch (error) {
        for (const [model, modelRows] of rows) {
          const original = snapshot.get(model);
          modelRows.clear();
          for (const [id, row] of original || []) modelRows.set(id, { ...row });
        }
        operations.splice(operationCount);
        throw error;
      }
    }),
  };
};

describe('run-scoped PostgreSQL fixture harness without a database', () => {
  it('creates worker-specific run IDs without relying on database state', () => {
    const first = createPostgresFixtureHarness({ workerId: '1', runIdFactory: () => 'fixed' });
    const second = createPostgresFixtureHarness({ workerId: '2', runIdFactory: () => 'fixed' });

    expect(first.runId).toMatch(/^wp41-1-fixed$/);
    expect(second.runId).toMatch(/^wp41-2-fixed$/);
    expect(first.runId).not.toBe(second.runId);
  });

  it('allowlists models, rejects unverified fixtures, and rejects duplicate fields', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'allowlist' });

    expect(() => harness.registerFixture({ model: 'roles', id: 1, verify: { id: 1 } }))
      .toThrow(/not allowlisted/);
    expect(() => harness.registerFixture({ model: 'organizations', id: 1 }))
      .toThrow(/must provide verification/);
    expect(() => harness.registerFixture({
      model: 'complaints',
      id: 1,
      relationships: relationshipsFor('complaints', { organization_id: 10 }),
      verify: { organization_id: 10 },
    })).toThrow(/both relationships and verification/);
  });

  it('resolves PostgreSQL referential-action defaults and explicit NoAction', () => {
    expect(schema.get('organizations').foreignKeys.find((relation) => relation.field === 'parent_id').referentialAction)
      .toBe('Restrict');
    expect(schema.get('users').foreignKeys.find((relation) => relation.field === 'default_organization_id').referentialAction)
      .toBe('SetNull');

    const inlineSchema = parseSchemaMetadataText(`datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

model parent {
  id Int @id
}

model child {
  id Int @id
  parent_id Int?
  parent parent? @relation(fields: [parent_id], references: [id], onDelete: NoAction)
}
`);
    expect(inlineSchema.get('child').foreignKeys[0].referentialAction).toBe('NoAction');
  });

  it('refuses parent cleanup when an unregistered Cascade dependent may exist', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'cascade' });
    harness.registerFixture({
      model: 'organizations',
      id: 10,
      relationships: relationshipsFor('organizations'),
      verify: { slug: 'wp41-org-cascade' },
    });

    expect(() => harness.getCleanupPlan())
      .toThrow(expect.objectContaining({ code: 'UNSAFE_FOREIGN_KEY_SIDE_EFFECT' }));
    expect(() => harness.getCleanupPlan()).toThrow(/ON DELETE Cascade/);
  });

  it('refuses parent cleanup when an unregistered SetNull dependent may exist', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'set-null' });
    harness.registerFixture({
      model: 'users',
      id: 20,
      relationships: relationshipsFor('users'),
      verify: { email: 'wp41-set-null@example.test' },
    });

    expect(() => harness.getCleanupPlan())
      .toThrow(expect.objectContaining({ code: 'UNSAFE_FOREIGN_KEY_SIDE_EFFECT' }));
    expect(() => harness.getCleanupPlan()).toThrow(/ON DELETE (SetNull|Cascade)/);
  });

  it('keeps safe leaf cleanup available while refusing unsafe parents', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'order' });
    harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: relationshipsFor('complaint_communication_outcomes', { organization_id: 10, complaint_id: 30, recorded_by_user_id: 20 }),
      verify: { outcome: 'no_answer' },
    });

    const plan = harness.getCleanupPlan().map((fixture) => `${fixture.model}:${fixture.id}`);
    expect(plan).toEqual(['complaint_communication_outcomes:40']);
  });

  it('fails safely when a registered parent relationship is not verified', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'missing-relation' });
    const incompleteRelationships = relationshipsFor('complaint_communication_outcomes');
    delete incompleteRelationships.complaint_id;
    expect(() => harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: incompleteRelationships,
      verify: { outcome: 'no_answer' },
    })).toThrow(FixtureHarnessError);
    expect(() => harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: incompleteRelationships,
      verify: { outcome: 'no_answer' },
    })).toThrow(/complaint_id/);
  });

  it('rejects a persisted relationship mismatch before deletion', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'mismatch' });
    harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: { organization_id: 10, complaint_id: 30, recorded_by_user_id: 20 },
      verify: { outcome: 'no_answer' },
    });
    const cleanup = makeCleanupClient({
      complaint_communication_outcomes: [{
        id: 40, organization_id: 10, complaint_id: 31, recorded_by_user_id: 20, outcome: 'no_answer',
      }],
    });

    await expect(harness.cleanup(cleanup)).rejects.toMatchObject({ code: 'FIXTURE_VERIFICATION_FAILED' });
    expect(cleanup.calls).toHaveLength(0);
  });

  it('rejects stale verification when the row changes before conditional deletion', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'stale' });
    harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: { organization_id: 10, complaint_id: 30, recorded_by_user_id: 20 },
      verify: { outcome: 'no_answer' },
    });
    const rows = {
      complaint_communication_outcomes: [{
        id: 40, organization_id: 10, complaint_id: 30, recorded_by_user_id: 20, outcome: 'no_answer',
      }],
    };
    const cleanup = makeCleanupClient(rows, {
      beforeDelete: ({ row }) => { row.complaint_id = 31; },
    });

    await expect(harness.cleanup(cleanup)).rejects.toMatchObject({ code: 'FIXTURE_CONCURRENT_MODIFICATION' });
    expect(cleanup.operations).toEqual([]);
  });

  it('rolls back earlier deletes and permits a retry after transaction failure', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'rollback' });
    for (const id of [40, 41]) {
      harness.registerFixture({
        model: 'complaint_communication_outcomes',
        id,
        relationships: { organization_id: 10, complaint_id: 30, recorded_by_user_id: 20 },
        verify: { outcome: `outcome-${id}` },
      });
    }
    const rows = {
      complaint_communication_outcomes: [
        { id: 40, organization_id: 10, complaint_id: 30, recorded_by_user_id: 20, outcome: 'outcome-40' },
        { id: 41, organization_id: 10, complaint_id: 30, recorded_by_user_id: 20, outcome: 'outcome-41' },
      ],
    };
    const cleanup = makeCleanupClient(rows, { failOnceForId: 41 });

    await expect(harness.cleanup(cleanup)).rejects.toThrow(/simulated delete failure/);
    expect(cleanup.operations).toEqual([]);
    expect(cleanup.$transaction).toHaveBeenCalledTimes(1);

    const result = await harness.cleanup(cleanup);
    expect(result.deleted).toEqual([
      { model: 'complaint_communication_outcomes', id: '40' },
      { model: 'complaint_communication_outcomes', id: '41' },
    ]);
    expect(cleanup.$transaction).toHaveBeenCalledTimes(2);
  });

  it('rejects different duplicate registration data and keeps identical registration idempotent', () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'duplicate' });
    const first = harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: relationshipsFor('complaint_communication_outcomes'),
      verify: { outcome: 'no_answer' },
    });
    expect(harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: relationshipsFor('complaint_communication_outcomes'),
      verify: { outcome: 'no_answer' },
    })).toBe(first);
    expect(() => harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: relationshipsFor('complaint_communication_outcomes'),
      verify: { outcome: 'answered' },
    })).toThrow(/different verification data/);
  });

  it('rejects composite relations and unsupported models', () => {
    expect(() => parseSchemaMetadataText(`datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

model parent {
  id Int @id
}

model child {
  id Int @id
  first_id Int
  second_id Int
  parent parent @relation(fields: [first_id, second_id], references: [id, id])
}
`)).toThrow(/Composite relation/);

    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'unsupported' });
    expect(() => harness.registerFixture({ model: 'roles', id: 1, verify: { id: 1 } }))
      .toThrow(/not allowlisted/);
  });

  it('requires an explicit transactional cleanup client', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'client' });
    harness.registerFixture({
      model: 'complaint_communication_outcomes',
      id: 40,
      relationships: relationshipsFor('complaint_communication_outcomes'),
      verify: { outcome: 'no_answer' },
    });

    await expect(harness.cleanup({})).rejects.toMatchObject({ code: 'CLEANUP_CLIENT_REQUIRED' });
  });
});
