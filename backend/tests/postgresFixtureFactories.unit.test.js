'use strict';

const { createPostgresFixtureHarness } = require('./postgresFixtureHarness');
const {
  FixtureFactoryError,
  createRegisteredFixture,
  createComplaintAttachmentFixture,
} = require('./postgresFixtureFactories');

const attachment = (overrides = {}) => ({
  id: 401,
  complaint_id: 301,
  create_uid: null,
  write_uid: null,
  original_name: 'evidence.pdf',
  stored_file_name: 'wp-h43-evidence.pdf',
  mime_type: 'application/pdf',
  size_bytes: 128,
  ...overrides,
});

const registration = (harness) => jest.fn((payload) => harness.registerCreatedFixture(payload));

const attachmentDescriptor = (overrides = {}) => ({
  model: 'complaint_attachments',
  relationshipFields: ['complaint_id', 'create_uid', 'write_uid'],
  verificationFields: ['original_name', 'stored_file_name', 'mime_type', 'size_bytes'],
  ...overrides,
});

describe('PostgreSQL fixture factories', () => {
  it('registers an eligible persisted fixture only after creation succeeds', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'factory-success' });
    const registerCreatedFixture = registration(harness);
    const create = jest.fn().mockResolvedValue(attachment());

    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture,
      ...attachmentDescriptor(),
    })).resolves.toEqual(attachment());

    expect(create).toHaveBeenCalledTimes(1);
    expect(registerCreatedFixture).toHaveBeenCalledWith({
      model: 'complaint_attachments',
      record: attachment(),
      relationships: { complaint_id: 301, create_uid: null, write_uid: null },
      verify: {
        original_name: 'evidence.pdf',
        stored_file_name: 'wp-h43-evidence.pdf',
        mime_type: 'application/pdf',
        size_bytes: 128,
      },
    });
  });

  it('registers persisted attachment values instead of creation input values', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'persisted-values' });
    const registerCreatedFixture = registration(harness);
    const inputData = {
      complaint_id: 301,
      create_uid: 12,
      write_uid: 13,
      original_name: 'input-name.pdf',
      stored_file_name: 'input-file.pdf',
      mime_type: 'application/octet-stream',
      size_bytes: 12,
    };
    const persistedRecord = {
      id: 987,
      complaint_id: 654,
      create_uid: null,
      write_uid: null,
      original_name: 'persisted-name.pdf',
      stored_file_name: 'persisted-file.pdf',
      mime_type: 'application/pdf',
      size_bytes: 4096,
    };
    const create = jest.fn().mockResolvedValue(persistedRecord);

    await expect(createComplaintAttachmentFixture({
      prisma: { complaint_attachments: { create } },
      registerCreatedFixture,
      data: inputData,
    })).resolves.toBe(persistedRecord);

    expect(create).toHaveBeenCalledWith({ data: inputData });
    expect(registerCreatedFixture).toHaveBeenCalledWith({
      model: 'complaint_attachments',
      record: persistedRecord,
      relationships: { complaint_id: 654, create_uid: null, write_uid: null },
      verify: {
        original_name: 'persisted-name.pdf',
        stored_file_name: 'persisted-file.pdf',
        mime_type: 'application/pdf',
        size_bytes: 4096,
      },
    });
    expect(registerCreatedFixture).not.toHaveBeenCalledWith(expect.objectContaining({
      relationships: { complaint_id: 301, create_uid: 12, write_uid: 13 },
      verify: expect.objectContaining({ original_name: 'input-name.pdf' }),
    }));
  });

  it('does not register when persistence fails', async () => {
    const create = jest.fn().mockRejectedValue(new Error('create failed'));
    const registerCreatedFixture = jest.fn();

    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture,
      ...attachmentDescriptor(),
    })).rejects.toThrow('create failed');

    expect(registerCreatedFixture).not.toHaveBeenCalled();
  });

  it('rejects incomplete foreign-key descriptors before persistence', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'missing-fk' });
    const create = jest.fn().mockResolvedValue(attachment());

    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture: registration(harness),
      ...attachmentDescriptor({ relationshipFields: ['complaint_id', 'create_uid'] }),
    })).rejects.toMatchObject({ code: 'INCOMPLETE_FIXTURE_DESCRIPTOR' });
    expect(create).not.toHaveBeenCalled();
  });

  it('preserves nullable persisted foreign keys', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'nullable-fk' });
    await createRegisteredFixture({
      create: jest.fn().mockResolvedValue(attachment()),
      registerCreatedFixture: registration(harness),
      ...attachmentDescriptor(),
    });

    expect(harness.getRegisteredFixtures()).toEqual([
      expect.objectContaining({ relationships: { complaint_id: 301, create_uid: null, write_uid: null } }),
    ]);
  });

  it('rejects descriptors without stable verification fields before persistence', async () => {
    const create = jest.fn();
    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture: jest.fn(),
      ...attachmentDescriptor({ verificationFields: [] }),
    })).rejects.toMatchObject({ code: 'INVALID_FIXTURE_DESCRIPTOR' });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a persisted record that omits a required verification field', async () => {
    const registerCreatedFixture = jest.fn();
    await expect(createRegisteredFixture({
      create: jest.fn().mockResolvedValue(attachment({ mime_type: undefined })),
      registerCreatedFixture,
      ...attachmentDescriptor(),
    })).rejects.toMatchObject({ code: 'PERSISTED_FIXTURE_FIELD_MISSING' });
    expect(registerCreatedFixture).not.toHaveBeenCalled();
  });

  it('preserves identical duplicate registration and rejects conflicting registration', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'duplicates' });
    const registerCreatedFixture = registration(harness);
    const descriptor = attachmentDescriptor();

    await createRegisteredFixture({ create: jest.fn().mockResolvedValue(attachment()), registerCreatedFixture, ...descriptor });
    await createRegisteredFixture({ create: jest.fn().mockResolvedValue(attachment()), registerCreatedFixture, ...descriptor });
    await expect(createRegisteredFixture({
      create: jest.fn().mockResolvedValue(attachment({ stored_file_name: 'different.pdf' })),
      registerCreatedFixture,
      ...descriptor,
    })).rejects.toMatchObject({ code: 'DUPLICATE_FIXTURE' });
  });

  it('propagates registration failures after persistence', async () => {
    const registrationError = new Error('registration failed');
    await expect(createRegisteredFixture({
      create: jest.fn().mockResolvedValue(attachment()),
      registerCreatedFixture: jest.fn().mockRejectedValue(registrationError),
      ...attachmentDescriptor(),
    })).rejects.toBe(registrationError);
  });

  it('rejects unsupported models before persistence', async () => {
    const create = jest.fn();
    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture: jest.fn(),
      model: 'roles',
      relationshipFields: [],
      verificationFields: ['code'],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_FIXTURE_MODEL' });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps parent fixtures blocked before persistence', async () => {
    const create = jest.fn();
    await expect(createRegisteredFixture({
      create,
      registerCreatedFixture: jest.fn(),
      model: 'complaints',
      relationshipFields: ['organization_id'],
      verificationFields: ['reference_code'],
    })).rejects.toMatchObject({ code: 'PARENT_FIXTURE_REGISTRATION_BLOCKED' });
    expect(create).not.toHaveBeenCalled();
  });

  it('creates and registers complaint attachments through the injected delegate', async () => {
    const harness = createPostgresFixtureHarness({ runIdFactory: () => 'attachment-factory' });
    const registerCreatedFixture = registration(harness);
    const create = jest.fn().mockResolvedValue(attachment());
    const prisma = { complaint_attachments: { create } };

    await expect(createComplaintAttachmentFixture({
      prisma,
      registerCreatedFixture,
      data: { complaint_id: 301 },
    })).resolves.toEqual(attachment());
    expect(create).toHaveBeenCalledWith({ data: { complaint_id: 301 } });
  });

  it('fails before creation when the attachment delegate is unavailable', async () => {
    await expect(createComplaintAttachmentFixture({
      prisma: {},
      registerCreatedFixture: jest.fn(),
      data: { complaint_id: 301 },
    })).rejects.toBeInstanceOf(FixtureFactoryError);
  });
});
