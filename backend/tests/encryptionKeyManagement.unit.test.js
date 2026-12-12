'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const dotenv = require('dotenv');

const SESSION_ID = '77777777-7777-4777-8777-777777777777';

const mockPrisma = {
  users: {
    findUnique: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn(),
  },
  user_permission_overrides: {
    findMany: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
  },
  platform_settings: {
    findUnique: jest.fn(),
  },
  audit_logs: {
    create: jest.fn(),
    createMany: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const {
  resolveEncryptionKey,
  encryptSecret,
  decryptSecret,
  EncryptionKeyError,
} = require('../src/utils/encryption');
const encryptionKeyService = require('../src/services/encryptionKeyService');
const { listPlatformAuditLogs } = require('../src/services/auditService');
const platformSettingsRoutes = require('../src/routes/platformSettingsRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform/settings', platformSettingsRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({ id, isSuperAdmin = false, isActive = true, platformPerms = [], tenantPerms = [] }) => {
  const actorRow = {
    id,
    full_name: `User ${id}`,
    email: `user${id}@cfms.local`,
    is_active: isActive,
    is_super_admin: isSuperAdmin,
    create_date: new Date(),
    write_date: new Date(),
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: isSuperAdmin ? null : 1,
  };
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_roles.findMany.mockResolvedValue(
    tenantPerms.length > 0
      ? [
          {
            organization_id: 1,
            organization_node_id: null,
            roles: {
              code: 'admin',
              scope: 'tenant',
              role_permissions: tenantPerms.map((code) => ({ permissions: { code, module: 'users' } })),
            },
          },
        ]
      : []
  );
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(
    platformPerms.length > 0
      ? [
          {
            roles: {
              code: 'platform_settings_admin',
              scope: 'platform',
              role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
            },
          },
        ]
      : []
  );
};

describe('Platform Encryption Key Management (Isolated Unit Tests)', () => {
  let tempDir;
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    delete process.env.SETTINGS_ENCRYPTION_KEY_FILE;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-key-mgmt-'));
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockPrisma.audit_logs.create.mockResolvedValue({ id: 8001 });
    mockPrisma.audit_logs.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.audit_logs.findFirst.mockResolvedValue(null);
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('generates 32 cryptographically random bytes encoded as 64 lowercase hex characters', () => {
    const spy = jest.spyOn(crypto, 'randomBytes');
    const k1 = encryptionKeyService.generateEncryptionKeyHex();
    const k2 = encryptionKeyService.generateEncryptionKeyHex();

    expect(spy).toHaveBeenCalledWith(32);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k2).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toBe(k2);
    expect(resolveEncryptionKey(k1).length).toBe(32);
  });

  it('distinguishes missing, invalid, valid, and provider_unavailable key statuses without exposing key material', async () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'NODE_ENV=development\nSETTINGS_ENCRYPTION_KEY=\n', 'utf8');

    // 1. Missing in local_env_file
    const missingStatus = await encryptionKeyService.getEncryptionKeyStatus({
      envFilePath: envPath,
      nodeEnv: 'development',
    });
    expect(missingStatus).toMatchObject({
      status: 'missing',
      configured: false,
      valid: false,
      provider: 'local_env_file',
      canInitialize: true,
      writable: true,
    });

    // 2. Invalid format in process.env
    process.env.SETTINGS_ENCRYPTION_KEY = 'too_short_invalid';
    const invalidStatus = await encryptionKeyService.getEncryptionKeyStatus({
      envFilePath: envPath,
      nodeEnv: 'development',
    });
    expect(invalidStatus).toMatchObject({
      status: 'invalid',
      configured: true,
      valid: false,
      canInitialize: false,
    });
    expect(JSON.stringify(invalidStatus)).not.toContain('too_short_invalid');

    // 3. Valid key in process.env
    const validHex = 'ab'.repeat(32);
    process.env.SETTINGS_ENCRYPTION_KEY = validHex;
    const validStatus = await encryptionKeyService.getEncryptionKeyStatus({
      envFilePath: envPath,
      nodeEnv: 'development',
    });
    expect(validStatus).toMatchObject({
      status: 'valid',
      configured: true,
      valid: true,
      canInitialize: false,
    });
    expect(JSON.stringify(validStatus)).not.toContain(validHex);

    // 4. Provider unavailable when SETTINGS_ENCRYPTION_KEY_FILE points into missing parent directory
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    const missingDirFile = path.join(tempDir, 'nonexistent-dir', 'encryption.key');
    const unavailableStatus = await encryptionKeyService.getEncryptionKeyStatus({
      keyFilePath: missingDirFile,
      nodeEnv: 'production',
    });
    expect(unavailableStatus).toMatchObject({
      status: 'provider_unavailable',
      configured: false,
      valid: false,
      provider: 'secret_file',
      canInitialize: false,
      writable: false,
    });
  });

  it('initializes key into local_env_file preserving existing variables, refuses overwrite, and works with AES-256-GCM', async () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(
      envPath,
      'NODE_ENV=development\nJWT_SECRET=keep_existing_jwt_secret\nSETTINGS_ENCRYPTION_KEY=\nCORS_ORIGIN=http://localhost:5173\n',
      'utf8'
    );

    mockActor({ id: 1, isSuperAdmin: true });
    mockPrisma.audit_logs.findFirst.mockResolvedValue({ created_at: new Date('2026-12-06T18:00:00Z') });

    const status = await encryptionKeyService.initializeEncryptionKey(1, {
      envFilePath: envPath,
      nodeEnv: 'development',
    });

    expect(status).toMatchObject({
      status: 'valid',
      configured: true,
      valid: true,
      provider: 'local_env_file',
      canInitialize: false,
      lastConfiguredAt: '2026-12-06T18:00:00.000Z',
    });

    // Verify file content persisted cleanly without touching other vars
    const updatedFile = fs.readFileSync(envPath, 'utf8');
    const parsed = dotenv.parse(updatedFile);
    expect(parsed.JWT_SECRET).toBe('keep_existing_jwt_secret');
    expect(parsed.CORS_ORIGIN).toBe('http://localhost:5173');
    expect(parsed.SETTINGS_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);

    // Verify status response and audit logs contain zero key material or hashes
    const keyHex = parsed.SETTINGS_ENCRYPTION_KEY;
    const keyPrefix = keyHex.slice(0, 12);
    expect(JSON.stringify(status)).not.toContain(keyPrefix);

    const auditCalls = mockPrisma.audit_logs.create.mock.calls.map(([arg]) => arg.data);
    expect(auditCalls.some((c) => c.action === 'platform.encryption_key.initialize_attempted')).toBe(true);
    expect(auditCalls.some((c) => c.action === 'platform.encryption_key.initialized')).toBe(true);
    expect(JSON.stringify(auditCalls)).not.toContain(keyPrefix);

    // Verify exact key compatibility with normal encryptSecret / decryptSecret
    const cipher = encryptSecret('smtp_secret_value');
    expect(decryptSecret(cipher)).toBe('smtp_secret_value');

    // Refuses overwrite on second initialization call
    await expect(
      encryptionKeyService.initializeEncryptionKey(1, {
        envFilePath: envPath,
        nodeEnv: 'development',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'KEY_ALREADY_EXISTS' },
    });
    expect(dotenv.parse(fs.readFileSync(envPath, 'utf8')).SETTINGS_ENCRYPTION_KEY).toBe(keyHex);
  });

  it('refuses to overwrite an existing invalid key stored in .env even when process.env is unset', async () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'SETTINGS_ENCRYPTION_KEY=corrupted_short_key\n', 'utf8');
    mockActor({ id: 1, isSuperAdmin: true });

    await expect(
      encryptionKeyService.initializeEncryptionKey(1, {
        envFilePath: envPath,
        nodeEnv: 'development',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'KEY_ALREADY_EXISTS' },
    });
    expect(fs.readFileSync(envPath, 'utf8')).toBe('SETTINGS_ENCRYPTION_KEY=corrupted_short_key\n');
  });

  it('serializes concurrent initialization attempts so only one succeeds and no race overwrites the key', async () => {
    const keyFilePath = path.join(tempDir, 'settings.key');
    mockActor({ id: 1, isSuperAdmin: true });

    const results = await Promise.allSettled([
      encryptionKeyService.initializeEncryptionKey(1, { keyFilePath, nodeEnv: 'production' }),
      encryptionKeyService.initializeEncryptionKey(1, { keyFilePath, nodeEnv: 'production' }),
      encryptionKeyService.initializeEncryptionKey(1, { keyFilePath, nodeEnv: 'production' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const failure of rejected) {
      expect(failure.reason.statusCode).toBe(409);
    }

    const persisted = fs.readFileSync(keyFilePath, 'utf8').trim();
    expect(persisted).toMatch(/^[0-9a-f]{64}$/);
  });

  it('persists key across simulated service restart/module reload for both secret_file and local_env_file', async () => {
    // 1. secret_file persistence across fresh module reload
    const keyFilePath = path.join(tempDir, 'prod-secret.key');
    mockActor({ id: 1, isSuperAdmin: true });

    await encryptionKeyService.initializeEncryptionKey(1, {
      keyFilePath,
      nodeEnv: 'production',
    });

    process.env.SETTINGS_ENCRYPTION_KEY_FILE = keyFilePath;
    const ciphertextBeforeRestart = encryptSecret('mfa_totp_secret_before_restart');

    // Simulate restart: clear in-memory env var and reload modules
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    jest.isolateModules(() => {
      const reloadedEncryption = require('../src/utils/encryption');
      const reloadedKey = reloadedEncryption.resolveEncryptionKey();
      expect(reloadedKey.length).toBe(32);
      expect(reloadedEncryption.decryptSecret(ciphertextBeforeRestart)).toBe('mfa_totp_secret_before_restart');
    });

    // 2. local_env_file persistence across simulated dotenv startup reload
    delete process.env.SETTINGS_ENCRYPTION_KEY_FILE;
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(envPath, 'SETTINGS_ENCRYPTION_KEY=\n', 'utf8');

    await encryptionKeyService.initializeEncryptionKey(1, {
      envFilePath: envPath,
      nodeEnv: 'development',
    });
    const cipherFromDev = encryptSecret('smtp_dev_password');

    delete process.env.SETTINGS_ENCRYPTION_KEY;
    const reloadedFromDotenv = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    process.env.SETTINGS_ENCRYPTION_KEY = reloadedFromDotenv.SETTINGS_ENCRYPTION_KEY;
    expect(decryptSecret(cipherFromDev)).toBe('smtp_dev_password');
  });

  it('fails closed with 503 ENCRYPTION_PROVIDER_UNAVAILABLE on storage failure and recovers when provider is writable', async () => {
    const missingDirPath = path.join(tempDir, 'missing-mount', 'encryption.key');
    mockActor({ id: 1, isSuperAdmin: true });

    await expect(
      encryptionKeyService.initializeEncryptionKey(1, {
        keyFilePath: missingDirPath,
        nodeEnv: 'production',
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      details: { code: 'ENCRYPTION_PROVIDER_UNAVAILABLE' },
    });

    const failedAudit = mockPrisma.audit_logs.create.mock.calls.find(
      ([arg]) => arg.data.action === 'platform.encryption_key.initialize_failed'
    );
    expect(failedAudit).toBeDefined();
    expect(failedAudit[0].data.metadata).toMatchObject({
      outcome: 'failed',
      reason: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
    });

    // Recovery once mount directory exists
    fs.mkdirSync(path.dirname(missingDirPath), { recursive: true });
    const recoveredStatus = await encryptionKeyService.initializeEncryptionKey(1, {
      keyFilePath: missingDirPath,
      nodeEnv: 'production',
    });
    expect(recoveredStatus.status).toBe('valid');
    expect(recoveredStatus.provider).toBe('secret_file');
  });

  it('enforces Super Admin HTTP authorization, rejects ordinary platform & tenant admins, audits unauthorized attempts, and blocks client key injection', async () => {
    const app = buildApp();

    // 1. Unauthenticated -> 401
    const unauthRes = await request(app).get('/api/platform/settings/encryption-key');
    expect(unauthRes.status).toBe(401);

    // 2. Ordinary platform operator (even WITH platform.settings.manage) -> 403 + audit
    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.settings.manage'] });
    const operatorGetRes = await request(app)
      .get('/api/platform/settings/encryption-key')
      .set('Authorization', `Bearer ${signToken(3)}`);
    expect(operatorGetRes.status).toBe(403);
    expect(operatorGetRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');

    const operatorInitRes = await request(app)
      .post('/api/platform/settings/encryption-key/initialize')
      .set('Authorization', `Bearer ${signToken(3)}`)
      .send({ confirmInitialize: true });
    expect(operatorInitRes.status).toBe(403);
    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actor_user_id: 3,
          action: 'platform.encryption_key.unauthorized_attempt',
        }),
      })
    );

    // 3. Tenant admin -> 403 + audit
    mockActor({ id: 9, isSuperAdmin: false, tenantPerms: ['users.manage'] });
    const tenantInitRes = await request(app)
      .post('/api/platform/settings/encryption-key/initialize')
      .set('Authorization', `Bearer ${signToken(9)}`)
      .send({ confirmInitialize: true });
    expect(tenantInitRes.status).toBe(403);

    // 4. Active Super Admin succeeds for status & rejects client-supplied key or missing confirmation (422)
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.settings.manage'] });
    const keyFilePath = path.join(tempDir, 'http-route.key');
    process.env.SETTINGS_ENCRYPTION_KEY_FILE = keyFilePath;

    const statusRes = await request(app)
      .get('/api/platform/settings/encryption-key')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.status).toBe('missing');
    expect(statusRes.body.data.canInitialize).toBe(true);

    const unconfirmedRes = await request(app)
      .post('/api/platform/settings/encryption-key/initialize')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ confirmInitialize: false });
    expect(unconfirmedRes.status).toBe(422);

    const clientKeyInjectionRes = await request(app)
      .post('/api/platform/settings/encryption-key/initialize')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ confirmInitialize: true, key: 'aa'.repeat(32) });
    expect(clientKeyInjectionRes.status).toBe(422);

    const initRes = await request(app)
      .post('/api/platform/settings/encryption-key/initialize')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ confirmInitialize: true });
    expect(initRes.status).toBe(201);
    expect(initRes.body.data.status).toBe('valid');
    expect(initRes.body.data.canInitialize).toBe(false);

    const persistedHex = fs.readFileSync(keyFilePath, 'utf8').trim();
    expect(persistedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(initRes.body)).not.toContain(persistedHex.slice(0, 10));

    // Verify audit feed exposes safe provider metadata only
    mockPrisma.audit_logs.findMany.mockResolvedValue([
      {
        id: 99,
        organization_id: null,
        actor_user_id: 1,
        action: 'platform.encryption_key.initialized',
        entity_type: 'platform_encryption_key',
        entity_id: null,
        ip_address: '127.0.0.1',
        metadata: {
          source: 'platform',
          operation: 'platform.encryption_key',
          outcome: 'success',
          provider: 'secret_file',
          keyFingerprint: 'SHOULD_BE_STRIPPED',
        },
        created_at: new Date('2026-12-06T19:00:00Z'),
        users: { id: 1, full_name: 'SA One', email: 'sa1@cfms.local' },
      },
    ]);
    mockPrisma.audit_logs.count.mockResolvedValue(1);
    const auditRes = await listPlatformAuditLogs({});
    expect(auditRes.data[0].metadata).toEqual({
      source: 'platform',
      operation: 'platform.encryption_key',
      outcome: 'success',
      provider: 'secret_file',
    });
    expect(auditRes.data[0].metadata).not.toHaveProperty('keyFingerprint');
  });

  it('verifies frontend settings page and API never expose key inputs or key material', () => {
    const apiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/api/platformSettingsApi.ts'),
      'utf8'
    );
    const pageSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformEmailSettingsPage.tsx'),
      'utf8'
    );

    expect(apiSrc).toContain('/platform/settings/encryption-key');
    expect(apiSrc).toContain('/platform/settings/encryption-key/initialize');
    expect(apiSrc).toContain('confirmInitialize: true');

    expect(pageSrc).toContain('isSuperAdmin');
    expect(pageSrc).toContain('fetchEncryptionKeyStatus');
    expect(pageSrc).toContain('initializeEncryptionKey');
    expect(pageSrc).toContain('تحذير أمني وتشغيلي');
    expect(pageSrc).not.toContain('localStorage.setItem');
    expect(pageSrc).not.toContain('sessionStorage.setItem');
  });

  it('handles EncryptionKeyError cleanly when neither env nor secret file is configured', () => {
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    delete process.env.SETTINGS_ENCRYPTION_KEY_FILE;
    expect(() => resolveEncryptionKey()).toThrow(EncryptionKeyError);
  });
});
