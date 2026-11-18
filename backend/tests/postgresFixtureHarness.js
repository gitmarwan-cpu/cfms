'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SCHEMA_PATH = path.resolve(__dirname, '../prisma/schema.prisma');
const POSTGRES_PROVIDER = 'postgresql';
const REFERENTIAL_ACTIONS = new Set(['Cascade', 'Restrict', 'NoAction', 'SetNull']);

// This is deliberately narrower than the application schema. A fixture may be
// registered only when this harness knows how to verify and clean its row.
const SUPPORTED_FIXTURE_MODELS = new Set([
  'organizations',
  'users',
  'user_organizations',
  'user_roles',
  'complainants',
  'complaints',
  'complaint_attachments',
  'complaint_status_history',
  'complaint_feedback',
  'complaint_communication_outcomes',
  'notification_outbox',
  'audit_logs',
  'complaint_escalation_events',
  'complaint_sla_history',
]);

class FixtureHarnessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FixtureHarnessError';
    this.code = code;
  }
}

const assertIdentifier = (value, label) => {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new FixtureHarnessError('INVALID_IDENTIFIER', `${label} is not a supported schema identifier`);
  }
};

const normalizeId = (value) => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  throw new FixtureHarnessError('INVALID_FIXTURE_ID', 'Fixture IDs must be positive integer identifiers');
};

const comparable = (value) => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return value;
};

const valuesEqual = (actual, expected) => comparable(actual) === comparable(expected);

const parseSchemaText = (schema) => {
  const datasourceMatch = schema.match(/datasource\s+[A-Za-z_][A-Za-z0-9_]*\s*\{[\s\S]*?\bprovider\s*=\s*"([^"]+)"/);
  if (!datasourceMatch || datasourceMatch[1] !== POSTGRES_PROVIDER) {
    throw new FixtureHarnessError('UNSUPPORTED_PROVIDER', 'Fixture cleanup requires a PostgreSQL Prisma schema');
  }

  const models = new Map();
  const modelPattern = /model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\}/gm;
  let match;

  while ((match = modelPattern.exec(schema)) !== null) {
    const model = match[1];
    const body = match[2];
    const allFields = new Set();
    const fieldTypes = new Map();
    const foreignKeys = [];
    const fieldPattern = /^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\?|\[\])?/gm;
    let fieldMatch;
    while ((fieldMatch = fieldPattern.exec(body)) !== null) {
      allFields.add(fieldMatch[1]);
      fieldTypes.set(fieldMatch[1], fieldMatch[2]);
    }

    const normalizedBody = body.replace(/\r?\n/g, ' ');
    const relationPattern = /([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\?|\[\])?\s+@relation\(([^)]*)\)/g;
    let relationMatch;
    while ((relationMatch = relationPattern.exec(normalizedBody)) !== null) {
      const relationField = relationMatch[1];
      const targetModel = relationMatch[2];
      const relationArity = relationMatch[3] || '';
      const attributes = relationMatch[4];
      const fieldsMatch = attributes.match(/\bfields:\s*\[([^\]]+)\]/);
      const referencesMatch = attributes.match(/\breferences:\s*\[([^\]]+)\]/);
      if (!fieldsMatch && !referencesMatch) continue;
      if (!fieldsMatch || !referencesMatch || relationArity === '[]') {
        throw new FixtureHarnessError('UNSUPPORTED_RELATION', `Ambiguous relation definition in model ${model}.${relationField}`);
      }
      const fields = fieldsMatch[1].split(',').map((field) => field.trim()).filter(Boolean);
      const references = referencesMatch[1].split(',').map((field) => field.trim()).filter(Boolean);
      if (fields.length !== 1 || references.length !== 1 || fields.length !== references.length) {
        throw new FixtureHarnessError('UNSUPPORTED_RELATION', `Composite relation in model ${model}.${relationField} is not supported`);
      }
      const explicitOnDelete = attributes.match(/\bonDelete:\s*([A-Za-z_][A-Za-z0-9_]*)/)?.[1] || null;
      if (explicitOnDelete && !REFERENTIAL_ACTIONS.has(explicitOnDelete)) {
        throw new FixtureHarnessError('UNSUPPORTED_REFERENTIAL_ACTION', `Unsupported onDelete action ${explicitOnDelete}`);
      }
      foreignKeys.push({
        field: fields[0],
        relationField,
        targetModel,
        referencedField: references[0],
        relationArity,
        onDelete: explicitOnDelete,
        referentialAction: explicitOnDelete || (relationArity === '?' ? 'SetNull' : 'Restrict'),
      });
    }

    models.set(model, { allFields, fieldTypes, foreignKeys });
  }

  if (models.size === 0) throw new FixtureHarnessError('SCHEMA_UNAVAILABLE', 'No Prisma models were found in the schema');

  for (const [model, metadata] of models) {
    const relationFields = new Set(metadata.foreignKeys.map((relation) => relation.relationField));
    for (const [field, fieldType] of metadata.fieldTypes) {
      if (models.has(fieldType)) relationFields.add(field);
    }
    metadata.scalarFields = new Set([...metadata.allFields].filter((field) => !relationFields.has(field)));
  }

  for (const [model, metadata] of models) {
    for (const relation of metadata.foreignKeys) {
      if (!metadata.scalarFields.has(relation.field)) {
        throw new FixtureHarnessError('UNSUPPORTED_RELATION', `Foreign-key field ${model}.${relation.field} is not scalar`);
      }
      const target = models.get(relation.targetModel);
      if (!target || !target.scalarFields.has(relation.referencedField)) {
        throw new FixtureHarnessError(
          'UNSUPPORTED_RELATION',
          `Relation ${model}.${relation.relationField} references an unknown or non-scalar target field`
        );
      }
    }
  }

  return models;
};

const parseSchemaMetadata = (schemaPath = DEFAULT_SCHEMA_PATH) => parseSchemaText(fs.readFileSync(schemaPath, 'utf8'));

const parseSchemaMetadataText = (schemaText) => {
  if (typeof schemaText !== 'string' || !schemaText.trim()) {
    throw new FixtureHarnessError('SCHEMA_UNAVAILABLE', 'A Prisma schema text value is required');
  }
  return parseSchemaText(schemaText);
};

const makeRecordKey = (model, id) => `${model}:${id}`;

class PostgresFixtureHarness {
  constructor({ workerId = process.env.JEST_WORKER_ID || 'single', runIdFactory, schemaPath } = {}) {
    const normalizedWorker = String(workerId).replace(/[^A-Za-z0-9_-]/g, '_') || 'single';
    const createRunId = runIdFactory || (() => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    const suffix = String(createRunId()).replace(/[^A-Za-z0-9_-]/g, '_');
    if (!suffix) throw new FixtureHarnessError('INVALID_RUN_ID', 'Fixture run ID cannot be empty');
    this.runId = `wp41-${normalizedWorker}-${suffix}`;
    this.workerId = normalizedWorker;
    this.schema = parseSchemaMetadata(schemaPath);
    this.fixtures = new Map();
    this.registrationOrder = 0;
    this.cleaned = false;
    this.cleanupResult = null;
  }

  registerFixture({ model, id, relationships = {}, verify = {} }) {
    if (!SUPPORTED_FIXTURE_MODELS.has(model)) {
      throw new FixtureHarnessError('UNSUPPORTED_FIXTURE_MODEL', `Fixture model ${model} is not allowlisted`);
    }
    const metadata = this.schema.get(model);
    if (!metadata) throw new FixtureHarnessError('UNKNOWN_SCHEMA_MODEL', `Fixture model ${model} is not present in Prisma schema`);
    if (!relationships || typeof relationships !== 'object' || Array.isArray(relationships)) {
      throw new FixtureHarnessError('INVALID_RELATIONSHIPS', `Relationships for ${model} must be an object`);
    }
    if (!verify || typeof verify !== 'object' || Array.isArray(verify)) {
      throw new FixtureHarnessError('INVALID_VERIFICATION', `Verification fields for ${model} must be an object`);
    }
    const normalizedId = normalizeId(id);
    const relationFields = new Map(metadata.foreignKeys.map((relation) => [relation.field, relation]));
    for (const relation of metadata.foreignKeys) {
      if (!Object.prototype.hasOwnProperty.call(relationships, relation.field)) {
        throw new FixtureHarnessError(
          'INCOMPLETE_RELATIONSHIP_VERIFICATION',
          `${model} fixture ${normalizedId} must provide verification for ${relation.field}`
        );
      }
    }
    for (const field of Object.keys(relationships)) {
      if (!relationFields.has(field)) {
        throw new FixtureHarnessError('INVALID_RELATIONSHIP_FIELD', `${field} is not a foreign-key field of ${model}`);
      }
      if (relationships[field] === undefined) {
        throw new FixtureHarnessError('INVALID_RELATIONSHIP_VALUE', `${model}.${field} cannot be undefined`);
      }
    }
    for (const field of Object.keys(verify)) {
      assertIdentifier(field, 'Verification field');
      if (!metadata.scalarFields.has(field)) {
        throw new FixtureHarnessError('INVALID_VERIFICATION_FIELD', `${field} is not a scalar field of ${model}`);
      }
      if (verify[field] === undefined) {
        throw new FixtureHarnessError('INVALID_VERIFICATION_VALUE', `${model}.${field} cannot be undefined`);
      }
    }
    const overlappingFields = Object.keys(relationships).filter((field) => Object.prototype.hasOwnProperty.call(verify, field));
    if (overlappingFields.length > 0) {
      throw new FixtureHarnessError(
        'DUPLICATE_VERIFICATION_FIELD',
        `${model} fields cannot be supplied as both relationships and verification fields: ${overlappingFields.join(', ')}`
      );
    }
    if (Object.keys(relationships).length === 0 && Object.keys(verify).length === 0) {
      throw new FixtureHarnessError('UNVERIFIED_FIXTURE', `${model} fixture ${normalizedId} has no verified relationship or identity fields`);
    }

    const recordKey = makeRecordKey(model, normalizedId);
    const existing = this.fixtures.get(recordKey);
    if (existing) {
      if (JSON.stringify(existing.relationships) !== JSON.stringify(relationships)
        || JSON.stringify(existing.verify) !== JSON.stringify(verify)) {
        throw new FixtureHarnessError('DUPLICATE_FIXTURE', `Fixture ${recordKey} was registered with different verification data`);
      }
      return existing;
    }

    const record = {
      model,
      id: normalizedId,
      relationships: { ...relationships },
      verify: { ...verify },
      registrationOrder: this.registrationOrder++,
    };
    this.fixtures.set(recordKey, record);
    return record;
  }

  registerCreatedFixture({ model, record, relationships = {}, verify = {} }) {
    if (!record || typeof record !== 'object') {
      throw new FixtureHarnessError('INVALID_CREATED_FIXTURE', `Created ${model} record is missing`);
    }
    return this.registerFixture({ model, id: record.id, relationships, verify });
  }

  getRegisteredFixtures() {
    return [...this.fixtures.values()].sort((left, right) => left.registrationOrder - right.registrationOrder);
  }

  getCleanupPlan() {
    const records = this.getRegisteredFixtures();
    const byKey = new Map(records.map((record) => [makeRecordKey(record.model, record.id), record]));
    const byModel = new Map();
    for (const record of records) {
      if (!byModel.has(record.model)) byModel.set(record.model, []);
      byModel.get(record.model).push(record);
    }

    const dependencies = new Map(records.map((record) => [makeRecordKey(record.model, record.id), new Set()]));
    for (const record of records) {
      const metadata = this.schema.get(record.model);
      for (const relation of metadata.foreignKeys) {
        if (!byModel.has(relation.targetModel)) continue;
        if (!Object.prototype.hasOwnProperty.call(record.relationships, relation.field)) {
          throw new FixtureHarnessError(
            'MISSING_RELATIONSHIP_VERIFICATION',
            `${record.model} fixture ${record.id} is missing ${relation.field} verification`
          );
        }
        const parentId = record.relationships[relation.field];
        if (parentId === null || parentId === undefined) continue;
        const parentKey = makeRecordKey(relation.targetModel, normalizeId(parentId));
        if (byKey.has(parentKey)) dependencies.get(makeRecordKey(record.model, record.id)).add(parentKey);
      }
    }

    // The registered graph cannot prove that the database contains no other
    // dependents. Cascade and SetNull can therefore affect unregistered rows,
    // so parent cleanup is refused unless a future database-backed verifier
    // can establish the absence of those dependents under a lock.
    for (const record of records) {
      for (const [dependentModel, metadata] of this.schema) {
        for (const relation of metadata.foreignKeys) {
          if (relation.targetModel !== record.model) continue;
          if (relation.referentialAction === 'Cascade' || relation.referentialAction === 'SetNull') {
            throw new FixtureHarnessError(
              'UNSAFE_FOREIGN_KEY_SIDE_EFFECT',
              `Cannot clean ${record.model} fixture ${record.id}: ${dependentModel}.${relation.field} uses ON DELETE ${relation.referentialAction}`
            );
          }
        }
      }
    }

    // Dependencies point from child to parent. Start with records that have no
    // registered children, then release their parents. This keeps every child
    // ahead of its parent even when the parent was registered first.
    const remainingChildren = new Map(records.map((record) => [makeRecordKey(record.model, record.id), 0]));
    const dependents = new Map(records.map((record) => [makeRecordKey(record.model, record.id), new Set()]));
    for (const [childKey, parents] of dependencies) {
      for (const parentKey of parents) {
        remainingChildren.set(parentKey, remainingChildren.get(parentKey) + 1);
        dependents.get(childKey).add(parentKey);
      }
    }

    const ready = records
      .filter((record) => remainingChildren.get(makeRecordKey(record.model, record.id)) === 0)
      .sort((left, right) => left.registrationOrder - right.registrationOrder);
    const plan = [];
    while (ready.length > 0) {
      const record = ready.shift();
      const recordKey = makeRecordKey(record.model, record.id);
      plan.push(record);
      for (const parentKey of dependents.get(recordKey)) {
        remainingChildren.set(parentKey, remainingChildren.get(parentKey) - 1);
        if (remainingChildren.get(parentKey) === 0) {
          ready.push(byKey.get(parentKey));
          ready.sort((left, right) => left.registrationOrder - right.registrationOrder);
        }
      }
    }
    if (plan.length !== records.length) {
      throw new FixtureHarnessError('FIXTURE_DEPENDENCY_CYCLE', 'Fixture foreign-key dependency cycle cannot be cleaned safely');
    }
    return plan;
  }

  async cleanup(cleanupClient) {
    if (this.cleaned) return this.cleanupResult;
    if (!cleanupClient || typeof cleanupClient.$transaction !== 'function') {
      throw new FixtureHarnessError('CLEANUP_CLIENT_REQUIRED', 'An explicit cleanup Prisma client with $transaction is required');
    }

    const plan = this.getCleanupPlan();
    const result = await cleanupClient.$transaction(async (tx) => {
      const deleted = [];
      for (const fixture of plan) {
        const delegate = tx[fixture.model];
        if (!delegate || typeof delegate.findUnique !== 'function' || typeof delegate.deleteMany !== 'function') {
          throw new FixtureHarnessError('UNSUPPORTED_CLEANUP_DELEGATE', `Cleanup delegate for ${fixture.model} is unavailable`);
        }

        const select = { id: true };
        for (const field of Object.keys(fixture.relationships)) select[field] = true;
        for (const field of Object.keys(fixture.verify)) select[field] = true;
        const current = await delegate.findUnique({ where: { id: fixture.id }, select });
        if (!current) {
          throw new FixtureHarnessError('FIXTURE_NOT_FOUND', `Fixture ${fixture.model} ${fixture.id} was not found during cleanup`);
        }

        for (const [field, expected] of Object.entries({ ...fixture.relationships, ...fixture.verify })) {
          if (!valuesEqual(current[field], expected)) {
            throw new FixtureHarnessError('FIXTURE_VERIFICATION_FAILED', `Verification failed for ${fixture.model} fixture ${fixture.id}`);
          }
        }

        const conditionalWhere = { id: fixture.id, ...fixture.relationships, ...fixture.verify };
        const deletion = await delegate.deleteMany({ where: conditionalWhere });
        if (!deletion || deletion.count !== 1) {
          throw new FixtureHarnessError(
            'FIXTURE_CONCURRENT_MODIFICATION',
            `Fixture ${fixture.model} ${fixture.id} changed or disappeared before conditional deletion`
          );
        }
        deleted.push({ model: fixture.model, id: fixture.id });
      }
      return { runId: this.runId, deleted };
    });

    this.cleaned = true;
    this.cleanupResult = result;
    return result;
  }
}

const createPostgresFixtureHarness = (options) => new PostgresFixtureHarness(options);

module.exports = {
  FixtureHarnessError,
  PostgresFixtureHarness,
  SUPPORTED_FIXTURE_MODELS,
  createPostgresFixtureHarness,
  parseSchemaMetadata,
  parseSchemaMetadataText,
};
