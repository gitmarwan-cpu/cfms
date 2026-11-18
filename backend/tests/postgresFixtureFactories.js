'use strict';

const { SUPPORTED_FIXTURE_MODELS } = require('./postgresFixtureHarness');

const BLOCKED_PARENT_MODELS = new Set([
  'organizations',
  'users',
  'complainants',
  'complaints',
]);

const ELIGIBLE_LEAF_FIXTURE_MODELS = new Set([
  'user_organizations',
  'user_roles',
  'complaint_attachments',
  'complaint_status_history',
  'complaint_feedback',
  'complaint_communication_outcomes',
  'audit_logs',
  'complaint_escalation_events',
  'complaint_sla_history',
]);

const FACTORY_REGISTRATION_CONTRACTS = Object.freeze({
  complaint_attachments: Object.freeze({
    relationshipFields: Object.freeze(['complaint_id', 'create_uid', 'write_uid']),
    verificationFields: Object.freeze(['original_name', 'stored_file_name', 'mime_type', 'size_bytes']),
  }),
});

class FixtureFactoryError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FixtureFactoryError';
    this.code = code;
  }
}

const assertFieldList = (fields, label, { required = false } = {}) => {
  if (!Array.isArray(fields) || (required && fields.length === 0)) {
    throw new FixtureFactoryError('INVALID_FIXTURE_DESCRIPTOR', `${label} must be a non-empty array`);
  }
  const unique = new Set(fields);
  if (unique.size !== fields.length || fields.some((field) => typeof field !== 'string' || !field)) {
    throw new FixtureFactoryError('INVALID_FIXTURE_DESCRIPTOR', `${label} must contain unique field names`);
  }
};

const pickPersistedFields = (record, fields, label) => {
  if (!record || typeof record !== 'object') {
    throw new FixtureFactoryError('INVALID_PERSISTED_FIXTURE', 'Factory did not return a persisted record');
  }
  return Object.fromEntries(fields.map((field) => {
    if (!Object.prototype.hasOwnProperty.call(record, field) || record[field] === undefined) {
      throw new FixtureFactoryError(
        'PERSISTED_FIXTURE_FIELD_MISSING',
        `Persisted fixture is missing ${label} field ${field}`
      );
    }
    return [field, record[field]];
  }));
};

const assertExactFieldContract = (provided, expected, label) => {
  const matches = provided.length === expected.length
    && provided.every((field) => expected.includes(field));
  if (!matches) {
    throw new FixtureFactoryError('INCOMPLETE_FIXTURE_DESCRIPTOR', `${label} does not match the approved fixture contract`);
  }
};

const createRegisteredFixture = async ({
  create,
  registerCreatedFixture,
  model,
  relationshipFields,
  verificationFields,
}) => {
  if (typeof create !== 'function' || typeof registerCreatedFixture !== 'function') {
    throw new FixtureFactoryError('INVALID_FIXTURE_FACTORY', 'Fixture creation and registration functions are required');
  }
  if (!SUPPORTED_FIXTURE_MODELS.has(model)) {
    throw new FixtureFactoryError('UNSUPPORTED_FIXTURE_MODEL', `Fixture model ${model} is not allowlisted`);
  }
  if (BLOCKED_PARENT_MODELS.has(model)) {
    throw new FixtureFactoryError('PARENT_FIXTURE_REGISTRATION_BLOCKED', `Fixture model ${model} requires a reviewed parent-cleanup design`);
  }
  if (!ELIGIBLE_LEAF_FIXTURE_MODELS.has(model)) {
    throw new FixtureFactoryError('FIXTURE_MODEL_NOT_ELIGIBLE', `Fixture model ${model} is not approved for factory registration`);
  }
  assertFieldList(relationshipFields, 'relationshipFields');
  assertFieldList(verificationFields, 'verificationFields', { required: true });
  const contract = FACTORY_REGISTRATION_CONTRACTS[model];
  if (!contract) {
    throw new FixtureFactoryError('FIXTURE_MODEL_NOT_APPROVED', `Fixture model ${model} has no approved factory contract`);
  }
  assertExactFieldContract(relationshipFields, contract.relationshipFields, 'relationshipFields');
  assertExactFieldContract(verificationFields, contract.verificationFields, 'verificationFields');

  const record = await create();
  const relationships = pickPersistedFields(record, relationshipFields, 'relationship');
  const verify = pickPersistedFields(record, verificationFields, 'verification');

  await registerCreatedFixture({ model, record, relationships, verify });
  return record;
};

const createComplaintAttachmentFixture = async ({ prisma, registerCreatedFixture, data }) => {
  if (!prisma?.complaint_attachments || typeof prisma.complaint_attachments.create !== 'function') {
    throw new FixtureFactoryError('INVALID_FIXTURE_CLIENT', 'A complaint_attachments Prisma delegate is required');
  }
  return createRegisteredFixture({
    create: () => prisma.complaint_attachments.create({ data }),
    registerCreatedFixture,
    model: 'complaint_attachments',
    relationshipFields: FACTORY_REGISTRATION_CONTRACTS.complaint_attachments.relationshipFields,
    verificationFields: FACTORY_REGISTRATION_CONTRACTS.complaint_attachments.verificationFields,
  });
};

module.exports = {
  BLOCKED_PARENT_MODELS,
  ELIGIBLE_LEAF_FIXTURE_MODELS,
  FACTORY_REGISTRATION_CONTRACTS,
  FixtureFactoryError,
  createRegisteredFixture,
  createComplaintAttachmentFixture,
};
