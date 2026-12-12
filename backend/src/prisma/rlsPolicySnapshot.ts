import crypto from 'node:crypto';
import fs from 'node:fs';
import { types as utilTypes } from 'node:util';

export const RLS_POLICY_SNAPSHOT_FORMAT = 'cfms-rls-policy-snapshot';
export const RLS_POLICY_SNAPSHOT_VERSION = 1;
export const RLS_POLICY_SNAPSHOT_GENERATOR_FORMAT_VERSION = 1;
const SIGNATURE_DOMAIN = 'CFMS-RLS-POLICY-SNAPSHOT-SIGNATURE-V1';
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export type RlsPolicySnapshotProfile = Readonly<{
  id: 'm27' | 'full-head';
  cutoff: string;
  schemaSha256: string;
  migrationsSha256: string;
  schemaGitCommit: string | null;
}>;

/**
 * Source pins describe the repository state reviewed for Phase 1. Snapshot
 * verification is deliberately not wired into template lifecycle yet.
 */
export const RLS_POLICY_SNAPSHOT_PROFILES: Readonly<Record<string, RlsPolicySnapshotProfile>> = Object.freeze({
  m27: Object.freeze({
    id: 'm27',
    cutoff: '20261117100000_add_notification_outbox_view_permission',
    schemaSha256: 'cec9222a2834627e007f345343f430fad06b33abd2043516aa5868ecd3011c7a',
    migrationsSha256: 'a0235456db82da1a0525d80fc9ced7ac0fe1608aa779cd6efc90582e90f81d1a',
    schemaGitCommit: '670bfb7e76367880f4feeaee04c592c3e42eddeb',
  }),
  'full-head': Object.freeze({
    id: 'full-head',
    cutoff: '20261207180000_email_org_offboarding_lifecycle',
    schemaSha256: '2923f3a5db595b939cd0ab94bde3dcf63b1615fd89ec6c60f72aa8e893f0af95',
    migrationsSha256: '34168eaf52c7cdf7c614876cb7ca83dda3a74ed4bc268afed2df4c5be61737a0',
    schemaGitCommit: null,
  }),
});

export const resolveRlsPolicySnapshotProfile = (identity: string): RlsPolicySnapshotProfile => {
  const matches = Object.values(RLS_POLICY_SNAPSHOT_PROFILES).filter(
    (profile) => profile.id === identity || profile.cutoff === identity
  );
  if (matches.length !== 1) {
    throw new Error(`Unsupported or ambiguous RLS policy snapshot profile/cutoff '${identity}'`);
  }
  return matches[0];
};

export type RlsPolicySnapshotPolicy = Readonly<{
  name: string;
  command: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'ALL';
  roles: readonly string[];
  permissive: boolean;
  using: string | null;
  withCheck: string | null;
}>;

export type RlsPolicySnapshotTable = Readonly<{
  schema: string;
  name: string;
  enabled: boolean;
  forced: boolean;
  policies: readonly RlsPolicySnapshotPolicy[];
}>;

export type RlsPolicySnapshotPayload = Readonly<{
  profile: Readonly<{ id: string; cutoff: string }>;
  source: Readonly<{
    schemaSha256: string;
    migrationsSha256: string;
    schemaGitCommit: string | null;
  }>;
  generatorFormatVersion: number;
  postgresBuild: Readonly<{
    imageReference: string;
    imageDigest: string;
    platform: string;
    serverVersionNum: number;
    version: string;
  }>;
  state: Readonly<{ tables: readonly RlsPolicySnapshotTable[] }>;
}>;

export type RlsPolicySnapshotEnvelope = Readonly<{
  format: typeof RLS_POLICY_SNAPSHOT_FORMAT;
  formatVersion: typeof RLS_POLICY_SNAPSHOT_VERSION;
  keyId: string;
  payload: RlsPolicySnapshotPayload;
  signature: string;
}>;

export type RlsPolicySnapshotTrust = Readonly<{
  activeKeys: Readonly<Record<string, string>>;
  previousKeys: Readonly<Record<string, string>>;
  revokedKeyIds: readonly string[];
}>;

/**
 * No production key is trusted until an independently reviewed public key and
 * signing workflow are approved. This intentionally rejects every artifact.
 */
export const RLS_POLICY_SNAPSHOT_TRUST: RlsPolicySnapshotTrust = Object.freeze({
  activeKeys: Object.freeze({}),
  previousKeys: Object.freeze({}),
  revokedKeyIds: Object.freeze([]),
});

export type VerifiedRlsPolicySnapshot = Readonly<{
  envelope: RlsPolicySnapshotEnvelope;
  payloadDigest: string;
}>;

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return false;
  try {
    if (Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
};

const getPlainDataObjectEntries = (value: unknown, label: string): [string, unknown][] => {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain JSON-data object`);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string')) throw new Error(`${label} must not contain symbol keys`);
  return (keys as string[]).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw new Error(`${label}.${key} must be an enumerable data property`);
    }
    return [key, descriptor.value];
  });
};

const assertUnicodeScalarString = (value: string, label: string): void => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error(`${label} contains an unpaired Unicode surrogate`);
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`${label} contains an unpaired Unicode surrogate`);
    }
  }
};

/**
 * RFC 8785 JSON Canonicalization Scheme for this artifact's restricted JSON
 * domain: plain objects, arrays, strings, booleans, null, and safe integers.
 * Restricting numbers to safe integers avoids cross-runtime float formatting.
 */
export const canonicalizeRlsPolicyJson = (value: unknown): string => {
  const visit = (item: unknown, path: string): string => {
    if (item === null) return 'null';
    if (typeof item === 'boolean') return item ? 'true' : 'false';
    if (typeof item === 'string') {
      assertUnicodeScalarString(item, path);
      return JSON.stringify(item);
    }
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) throw new Error(`${path} must be a safe integer`);
      return Object.is(item, -0) ? '0' : String(item);
    }
    if (typeof item !== 'object' || utilTypes.isProxy(item)) {
      throw new Error(`${path} contains a value outside the canonical JSON domain`);
    }
    if (Array.isArray(item)) {
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Array.prototype && prototype !== null) {
        throw new Error(`${path} must be an array with a supported prototype`);
      }
      const ownKeys = Reflect.ownKeys(item);
      if (ownKeys.some((key) => typeof key !== 'string')) throw new Error(`${path} must not contain symbol keys`);
      const length = item.length;
      const lengthDescriptor = Object.getOwnPropertyDescriptor(item, 'length');
      if (!lengthDescriptor || lengthDescriptor.enumerable || lengthDescriptor.value !== length) {
        throw new Error(`${path} has an invalid array length property`);
      }
      if (ownKeys.length !== length + 1) throw new Error(`${path} must not contain extra array properties`);
      const entries: string[] = [];
      for (let index = 0; index < length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor) throw new Error(`${path} must not contain sparse array entries`);
        if (!descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          throw new Error(`${path}[${index}] must be an enumerable data property`);
        }
        entries.push(visit(descriptor.value, `${path}[${index}]`));
      }
      return `[${entries.join(',')}]`;
    }
    if (isPlainObject(item)) {
      const entries = getPlainDataObjectEntries(item, path);
      const members = entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, entry]) => {
        assertUnicodeScalarString(key, `${path} key`);
        if (entry === undefined) throw new Error(`${path}.${key} is undefined`);
        return `${JSON.stringify(key)}:${visit(entry, `${path}.${key}`)}`;
      });
      return `{${members.join(',')}}`;
    }
    throw new Error(`${path} contains a value outside the canonical JSON domain`);
  };

  return visit(value, '$');
};

const hasExactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
};

const requireObject = (value: unknown, label: string, keys: readonly string[]): Record<string, unknown> => {
  if (!isPlainObject(value) || !hasExactKeys(value, keys)) {
    throw new Error(`${label} is malformed or contains missing/unknown fields`);
  }
  return value;
};

const requireNonEmptyString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  assertUnicodeScalarString(value, label);
  return value;
};

const requireSha256 = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 hex digest`);
  }
  return value;
};

const requireSortedUniqueStrings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const strings = value.map((item, index) => requireNonEmptyString(item, `${label}[${index}]`));
  for (let index = 1; index < strings.length; index++) {
    if (strings[index - 1] >= strings[index]) {
      throw new Error(`${label} must be sorted and contain no duplicates`);
    }
  }
  return strings;
};

const validatePayload = (value: unknown): RlsPolicySnapshotPayload => {
  const payload = requireObject(value, 'payload', [
    'profile', 'source', 'generatorFormatVersion', 'postgresBuild', 'state',
  ]);
  const profile = requireObject(payload.profile, 'payload.profile', ['id', 'cutoff']);
  const profileId = requireNonEmptyString(profile.id, 'payload.profile.id');
  const cutoff = requireNonEmptyString(profile.cutoff, 'payload.profile.cutoff');

  const source = requireObject(payload.source, 'payload.source', [
    'schemaSha256', 'migrationsSha256', 'schemaGitCommit',
  ]);
  const schemaSha256 = requireSha256(source.schemaSha256, 'payload.source.schemaSha256');
  const migrationsSha256 = requireSha256(source.migrationsSha256, 'payload.source.migrationsSha256');
  const schemaGitCommit = source.schemaGitCommit === null
    ? null
    : requireNonEmptyString(source.schemaGitCommit, 'payload.source.schemaGitCommit');
  if (schemaGitCommit !== null && !/^[a-f0-9]{40}$/.test(schemaGitCommit)) {
    throw new Error('payload.source.schemaGitCommit must be a lowercase 40-character Git SHA or null');
  }

  if (payload.generatorFormatVersion !== RLS_POLICY_SNAPSHOT_GENERATOR_FORMAT_VERSION) {
    throw new Error(`Unsupported generator format version '${String(payload.generatorFormatVersion)}'`);
  }

  const postgresBuild = requireObject(payload.postgresBuild, 'payload.postgresBuild', [
    'imageReference', 'imageDigest', 'platform', 'serverVersionNum', 'version',
  ]);
  const imageReference = requireNonEmptyString(postgresBuild.imageReference, 'payload.postgresBuild.imageReference');
  const imageDigest = postgresBuild.imageDigest;
  if (typeof imageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(imageDigest)) {
    throw new Error('payload.postgresBuild.imageDigest must be a verified sha256 image digest');
  }
  const platform = requireNonEmptyString(postgresBuild.platform, 'payload.postgresBuild.platform');
  if (!/^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9._-]+)?$/.test(platform)) {
    throw new Error('payload.postgresBuild.platform must be an explicit OS/architecture[/variant]');
  }
  if (!Number.isSafeInteger(postgresBuild.serverVersionNum) || Number(postgresBuild.serverVersionNum) <= 0) {
    throw new Error('payload.postgresBuild.serverVersionNum must be a positive safe integer');
  }
  const version = requireNonEmptyString(postgresBuild.version, 'payload.postgresBuild.version');

  const state = requireObject(payload.state, 'payload.state', ['tables']);
  if (!Array.isArray(state.tables)) throw new Error('payload.state.tables must be an array');
  const tables = state.tables.map((rawTable, tableIndex): RlsPolicySnapshotTable => {
    const table = requireObject(rawTable, `payload.state.tables[${tableIndex}]`, [
      'schema', 'name', 'enabled', 'forced', 'policies',
    ]);
    const schema = requireNonEmptyString(table.schema, `tables[${tableIndex}].schema`);
    const name = requireNonEmptyString(table.name, `tables[${tableIndex}].name`);
    if (typeof table.enabled !== 'boolean' || typeof table.forced !== 'boolean') {
      throw new Error(`tables[${tableIndex}] ENABLE/FORCE flags must be booleans`);
    }
    if (!Array.isArray(table.policies)) throw new Error(`tables[${tableIndex}].policies must be an array`);
    const policies = table.policies.map((rawPolicy, policyIndex): RlsPolicySnapshotPolicy => {
      const policy = requireObject(rawPolicy, `tables[${tableIndex}].policies[${policyIndex}]`, [
        'name', 'command', 'roles', 'permissive', 'using', 'withCheck',
      ]);
      const policyName = requireNonEmptyString(policy.name, 'policy.name');
      if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'ALL'].includes(String(policy.command))) {
        throw new Error(`policy '${policyName}' has an unsupported command`);
      }
      const roles = requireSortedUniqueStrings(policy.roles, `policy '${policyName}' roles`);
      if (roles.length === 0) throw new Error(`policy '${policyName}' must have at least one target role`);
      if (typeof policy.permissive !== 'boolean') throw new Error(`policy '${policyName}' permissive must be boolean`);
      if (policy.using !== null && typeof policy.using !== 'string') {
        throw new Error(`policy '${policyName}' using must be a string or null`);
      }
      if (policy.withCheck !== null && typeof policy.withCheck !== 'string') {
        throw new Error(`policy '${policyName}' withCheck must be a string or null`);
      }
      return {
        name: policyName,
        command: policy.command as RlsPolicySnapshotPolicy['command'],
        roles,
        permissive: policy.permissive,
        using: policy.using as string | null,
        withCheck: policy.withCheck as string | null,
      };
    });
    for (let index = 1; index < policies.length; index++) {
      if (policies[index - 1].name >= policies[index].name) {
        throw new Error(`table '${schema}.${name}' policies must be sorted by unique name`);
      }
    }
    return { schema, name, enabled: table.enabled, forced: table.forced, policies };
  });
  for (let index = 1; index < tables.length; index++) {
    const previous = `${tables[index - 1].schema}\u0000${tables[index - 1].name}`;
    const current = `${tables[index].schema}\u0000${tables[index].name}`;
    if (previous >= current) throw new Error('payload.state.tables must be sorted with unique schema/table identities');
  }

  return {
    profile: { id: profileId, cutoff },
    source: { schemaSha256, migrationsSha256, schemaGitCommit },
    generatorFormatVersion: payload.generatorFormatVersion as number,
    postgresBuild: {
      imageReference,
      imageDigest,
      platform,
      serverVersionNum: postgresBuild.serverVersionNum as number,
      version,
    },
    state: { tables },
  };
};

const validateEnvelope = (value: unknown): RlsPolicySnapshotEnvelope => {
  const envelope = requireObject(value, 'snapshot envelope', [
    'format', 'formatVersion', 'keyId', 'payload', 'signature',
  ]);
  if (envelope.format !== RLS_POLICY_SNAPSHOT_FORMAT) throw new Error('Unknown RLS policy snapshot format');
  if (envelope.formatVersion !== RLS_POLICY_SNAPSHOT_VERSION) {
    throw new Error(`Unsupported RLS policy snapshot format version '${String(envelope.formatVersion)}'`);
  }
  if (typeof envelope.keyId !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.keyId)) {
    throw new Error('snapshot keyId must be a lowercase SHA-256 public-key fingerprint');
  }
  if (typeof envelope.signature !== 'string') throw new Error('snapshot signature must be base64 text');
  const signature = Buffer.from(envelope.signature, 'base64');
  if (
    signature.length !== 64
    || signature.toString('base64') !== envelope.signature
  ) {
    throw new Error('snapshot signature must be canonical base64 encoding of a 64-byte Ed25519 signature');
  }
  return {
    format: RLS_POLICY_SNAPSHOT_FORMAT,
    formatVersion: RLS_POLICY_SNAPSHOT_VERSION,
    keyId: envelope.keyId,
    payload: validatePayload(envelope.payload),
    signature: envelope.signature,
  };
};

type ValidatedRlsPolicySnapshotTrust = Readonly<{
  activeKeys: ReadonlyMap<string, string>;
  previousKeys: ReadonlyMap<string, string>;
  revokedKeyIds: ReadonlySet<string>;
}>;

const validateTrustKeyId = (keyId: string, label: string): void => {
  if (!/^[a-f0-9]{64}$/.test(keyId)) throw new Error(`${label} must be a lowercase SHA-256 public-key fingerprint`);
};

const validatePublicKeyPem = (keyId: string, value: unknown): string => {
  validateTrustKeyId(keyId, 'RLS snapshot trust key ID');
  if (typeof value !== 'string' || !value.startsWith('-----BEGIN PUBLIC KEY-----') || value.includes('PRIVATE KEY')) {
    throw new Error(`RLS snapshot trust entry '${keyId}' must contain public-key PEM only`);
  }
  let actualKeyId: string;
  try {
    const key = crypto.createPublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not Ed25519');
    actualKeyId = crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
  } catch {
    throw new Error(`RLS snapshot trust entry '${keyId}' is not a valid Ed25519 public key`);
  }
  if (actualKeyId !== keyId) throw new Error(`RLS snapshot trust entry '${keyId}' has a key fingerprint mismatch`);
  return value;
};

const validateTrustKeyMap = (value: unknown, label: string): Map<string, string> => {
  const result = new Map<string, string>();
  for (const [keyId, pem] of getPlainDataObjectEntries(value, label)) {
    validateTrustKeyId(keyId, `${label} key ID`);
    result.set(keyId, validatePublicKeyPem(keyId, pem));
  }
  return result;
};

const validateRevokedKeyIds = (value: unknown): Set<string> => {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value) || !Array.isArray(value)) {
    throw new Error('RLS snapshot revokedKeyIds must be a plain array');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Array.prototype && prototype !== null) {
    throw new Error('RLS snapshot revokedKeyIds must not have a custom prototype');
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== 'string')) {
    throw new Error('RLS snapshot revokedKeyIds must not contain symbol properties');
  }
  const length = value.length;
  if (ownKeys.length !== length + 1) throw new Error('RLS snapshot revokedKeyIds has unexpected properties');
  const result = new Set<string>();
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor) throw new Error('RLS snapshot revokedKeyIds must not contain sparse entries');
    if (!descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw new Error('RLS snapshot revokedKeyIds entries must be enumerable data properties');
    }
    const keyId = descriptor.value;
    if (typeof keyId !== 'string') throw new Error('RLS snapshot revoked key IDs must be strings');
    validateTrustKeyId(keyId, 'RLS snapshot revoked key ID');
    if (result.has(keyId)) throw new Error('RLS snapshot trust configuration has duplicate key IDs');
    result.add(keyId);
  }
  return result;
};

const validateTrustConfiguration = (value: unknown): ValidatedRlsPolicySnapshotTrust => {
  const entries = getPlainDataObjectEntries(value, 'RLS snapshot trust configuration');
  const expected = new Set(['activeKeys', 'previousKeys', 'revokedKeyIds']);
  if (entries.length !== expected.size || entries.some(([key]) => !expected.has(key))) {
    throw new Error('RLS snapshot trust configuration is malformed or contains unknown fields');
  }
  const fields = new Map(entries);
  const activeKeys = validateTrustKeyMap(fields.get('activeKeys'), 'RLS snapshot activeKeys');
  const previousKeys = validateTrustKeyMap(fields.get('previousKeys'), 'RLS snapshot previousKeys');
  const revokedKeyIds = validateRevokedKeyIds(fields.get('revokedKeyIds'));
  for (const keyId of activeKeys.keys()) {
    if (previousKeys.has(keyId) || revokedKeyIds.has(keyId)) {
      throw new Error('RLS snapshot trust configuration has duplicate or conflicting key IDs');
    }
  }
  for (const keyId of previousKeys.keys()) {
    if (revokedKeyIds.has(keyId)) {
      throw new Error('RLS snapshot trust configuration has duplicate or conflicting key IDs');
    }
  }
  return { activeKeys, previousKeys, revokedKeyIds };
};

const getPublicKeyForVerification = (
  keyId: string,
  trust: RlsPolicySnapshotTrust
): string => {
  const validatedTrust = validateTrustConfiguration(trust);
  if (validatedTrust.revokedKeyIds.has(keyId)) throw new Error(`RLS snapshot signing key '${keyId}' is revoked`);
  const pem = validatedTrust.activeKeys.get(keyId) ?? validatedTrust.previousKeys.get(keyId);
  if (!pem) throw new Error(`Unknown RLS snapshot signing key '${keyId}'`);
  return pem;
};

const signatureMessage = (envelope: Pick<RlsPolicySnapshotEnvelope, 'format' | 'formatVersion' | 'keyId' | 'payload'>): Buffer =>
  Buffer.from(canonicalizeRlsPolicyJson({
    domain: SIGNATURE_DOMAIN,
    format: envelope.format,
    formatVersion: envelope.formatVersion,
    keyId: envelope.keyId,
    payload: envelope.payload,
  }), 'utf8');

export const getRlsPolicySnapshotPayloadDigest = (payload: RlsPolicySnapshotPayload): string =>
  crypto.createHash('sha256').update(canonicalizeRlsPolicyJson(payload), 'utf8').digest('hex');

export const verifyRlsPolicySnapshot = ({
  artifactBytes,
  profileIdentity,
  trust = RLS_POLICY_SNAPSHOT_TRUST,
}: {
  artifactBytes: string | Buffer;
  profileIdentity: string;
  trust?: RlsPolicySnapshotTrust;
}): VerifiedRlsPolicySnapshot => {
  const profile = resolveRlsPolicySnapshotProfile(profileIdentity);
  const bytes = Buffer.isBuffer(artifactBytes) ? artifactBytes : Buffer.from(artifactBytes, 'utf8');
  if (bytes.length === 0) throw new Error('RLS policy snapshot artifact is empty');
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new Error('RLS policy snapshot artifact exceeds the size limit');
  const sourceText = bytes.toString('utf8');
  if (!Buffer.from(sourceText, 'utf8').equals(bytes)) throw new Error('RLS policy snapshot is not valid UTF-8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceText) as unknown;
  } catch {
    throw new Error('RLS policy snapshot is malformed JSON');
  }
  const envelope = validateEnvelope(parsed);
  if (canonicalizeRlsPolicyJson(envelope) !== sourceText) {
    throw new Error('RLS policy snapshot bytes are not RFC 8785 canonical JSON');
  }

  const payload = envelope.payload;
  if (
    payload.profile.id !== profile.id
    || payload.profile.cutoff !== profile.cutoff
    || payload.source.schemaSha256 !== profile.schemaSha256
    || payload.source.migrationsSha256 !== profile.migrationsSha256
    || payload.source.schemaGitCommit !== profile.schemaGitCommit
  ) {
    throw new Error(`RLS policy snapshot source/profile mismatch for '${profile.id}'`);
  }

  const publicKey = getPublicKeyForVerification(envelope.keyId, trust);
  const valid = crypto.verify(
    null,
    signatureMessage(envelope),
    publicKey,
    Buffer.from(envelope.signature, 'base64')
  );
  if (!valid) throw new Error('RLS policy snapshot Ed25519 signature is invalid');

  return { envelope, payloadDigest: getRlsPolicySnapshotPayloadDigest(payload) };
};

export const loadRlsPolicySnapshot = ({
  artifactPath,
  profileIdentity,
  trust = RLS_POLICY_SNAPSHOT_TRUST,
}: {
  artifactPath: string;
  profileIdentity: string;
  trust?: RlsPolicySnapshotTrust;
}): VerifiedRlsPolicySnapshot => {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(artifactPath);
  } catch {
    throw new Error(`RLS policy snapshot artifact is missing or unreadable: ${artifactPath}`);
  }
  return verifyRlsPolicySnapshot({ artifactBytes: bytes, profileIdentity, trust });
};
