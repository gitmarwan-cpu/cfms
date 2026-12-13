if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  throw new Error('Runtime role-verification tests must run through the isolated clone runner');
}

const { validateRoleVerificationTestEnvironment } = require('./validateTestEnvironment');
const { application: applicationTarget, roleVerifier: adminTarget } = validateRoleVerificationTestEnvironment();
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { verifyRuntimeDatabaseRoleForTest } = require('../src/prisma/runtimeRoleVerification.ts');

const quoteIdentifier = (value) => `"${value.replace(/"/g, '""')}"`;
const quoteLiteral = (value) => `'${value.replace(/'/g, "''")}'`;

describe('P0-1 runtime role membership verification', () => {
    const suffix = crypto.randomBytes(6).toString('hex');
    const safeRoleName = `cfms_wp_c_safe_${suffix}`;
    const safeIntermediateRoleName = `cfms_wp_c_safe_intermediate_${suffix}`;
    const safePrivilegedRoleName = `cfms_wp_c_safe_privileged_${suffix}`;
    const unsafeRoleName = `cfms_wp_c_unsafe_${suffix}`;
    const unsafeIntermediateRoleName = `cfms_wp_c_unsafe_intermediate_${suffix}`;
    const unsafePrivilegedRoleName = `cfms_wp_c_unsafe_privileged_${suffix}`;
    const safePassword = crypto.randomBytes(24).toString('base64url');
    const unsafePassword = crypto.randomBytes(24).toString('base64url');
    const createdRoles = [];
    let admin;
    let safeClient;
    let unsafeClient;

    const roleDatabaseUrl = (roleName, password) => {
      const url = new URL(applicationTarget.url);
      url.username = roleName;
      url.password = password;
      return url.toString();
    };

    const grantRuntimePrivileges = async (roleName) => {
      const role = quoteIdentifier(roleName);
      await admin.$executeRawUnsafe(`GRANT CONNECT ON DATABASE ${quoteIdentifier(applicationTarget.databaseName)} TO ${role}`);
      await admin.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await admin.$executeRawUnsafe(`GRANT SELECT, INSERT ON TABLE public.complaint_sla_history TO ${role}`);
      await admin.$executeRawUnsafe(`GRANT USAGE, SELECT ON SEQUENCE public.complaint_sla_history_id_seq TO ${role}`);
    };

    const createLoginRole = async (roleName, password) => {
      const role = quoteIdentifier(roleName);
      await admin.$executeRawUnsafe(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS INHERIT PASSWORD ${quoteLiteral(password)}`
      );
      createdRoles.push(roleName);
      await grantRuntimePrivileges(roleName);
    };

    const createNoLoginRole = async (roleName) => {
      const role = quoteIdentifier(roleName);
      await admin.$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT`);
      createdRoles.push(roleName);
    };

    const grantMembership = async (grantedRoleName, memberRoleName, options) => {
      await admin.$executeRawUnsafe(
        `GRANT ${quoteIdentifier(grantedRoleName)} TO ${quoteIdentifier(memberRoleName)} `
        + `WITH INHERIT ${options.inherit ? 'TRUE' : 'FALSE'}, `
        + `SET ${options.set ? 'TRUE' : 'FALSE'}, ADMIN ${options.admin ? 'TRUE' : 'FALSE'}`
      );
    };

    beforeAll(async () => {
      admin = new PrismaClient({ datasources: { db: { url: adminTarget.url } } });
      await createLoginRole(safeRoleName, safePassword);
      await createLoginRole(unsafeRoleName, unsafePassword);
      await createNoLoginRole(safeIntermediateRoleName);
      await createNoLoginRole(safePrivilegedRoleName);
      await createNoLoginRole(unsafeIntermediateRoleName);
      await createNoLoginRole(unsafePrivilegedRoleName);
      await admin.$executeRawUnsafe(`GRANT UPDATE ON TABLE public.complaint_sla_history TO ${quoteIdentifier(safePrivilegedRoleName)}`);
      await admin.$executeRawUnsafe(`GRANT UPDATE ON TABLE public.complaint_sla_history TO ${quoteIdentifier(unsafePrivilegedRoleName)}`);

      // Safe control: the runtime role has a nested membership path, but the first edge
      // does not allow INHERIT, SET ROLE, or ADMIN, so the privileged leaf is unreachable.
      await grantMembership(safePrivilegedRoleName, safeIntermediateRoleName, { inherit: false, set: true, admin: false });
      await grantMembership(safeIntermediateRoleName, safeRoleName, { inherit: false, set: false, admin: false });

      // Unsafe case: both edges expose SET ROLE, and the privileged leaf is genuinely nested.
      await grantMembership(unsafePrivilegedRoleName, unsafeIntermediateRoleName, { inherit: false, set: true, admin: false });
      await grantMembership(unsafeIntermediateRoleName, unsafeRoleName, { inherit: false, set: true, admin: false });
      safeClient = new PrismaClient({ datasources: { db: { url: roleDatabaseUrl(safeRoleName, safePassword) } } });
      unsafeClient = new PrismaClient({ datasources: { db: { url: roleDatabaseUrl(unsafeRoleName, unsafePassword) } } });
    });

    afterAll(async () => {
      const cleanupErrors = [];
      const disconnectClient = async (client, label) => {
        if (!client) return;
        try {
          await client.$disconnect();
        } catch (error) {
          cleanupErrors.push({ label, error });
        }
      };

      await disconnectClient(safeClient, 'safe client disconnect');
      await disconnectClient(unsafeClient, 'unsafe client disconnect');
      if (admin) {
        try {
          for (const roleName of [...createdRoles].reverse()) {
            const role = quoteIdentifier(roleName);
            const revokeStatements = [
              `REVOKE ALL ON TABLE public.complaint_sla_history FROM ${role}`,
              `REVOKE ALL ON SEQUENCE public.complaint_sla_history_id_seq FROM ${role}`,
              `REVOKE ALL ON SCHEMA public FROM ${role}`,
              `REVOKE ALL ON DATABASE ${quoteIdentifier(applicationTarget.databaseName)} FROM ${role}`,
            ];
            for (const stmt of revokeStatements) {
              try {
                await admin.$executeRawUnsafe(stmt);
              } catch {
                // Best-effort privilege revocation before DROP ROLE
              }
            }
            // In PostgreSQL 16 CREATEROLE non-superusers cannot run DROP OWNED BY unless granted SET;
            // temporary test roles create zero owned objects and only hold revoked privileges above.
            try {
              await admin.$executeRawUnsafe(`DROP ROLE ${role}`);
            } catch (error) {
              cleanupErrors.push({ label: `DROP ROLE ${roleName}`, error });
            }
          }
        } finally {
          await disconnectClient(admin, 'admin client disconnect');
        }
      }
      if (cleanupErrors.length) {
        const details = cleanupErrors.map(({ label, error }) => `${label}: ${error?.message || String(error)}`).join('; ');
        throw new Error(`Runtime role verification cleanup failed: ${details}`);
      }
    });

    it('accepts a local role with only the required history privileges', async () => {
      await expect(verifyRuntimeDatabaseRoleForTest(safeClient, {
        expectedDatabase: applicationTarget.databaseName,
        expectedRole: safeRoleName,
      })).resolves.toBeUndefined();
    });

    it('accepts a nested path with no effective INHERIT, SET, or ADMIN capability', async () => {
      await expect(verifyRuntimeDatabaseRoleForTest(safeClient, {
        expectedDatabase: applicationTarget.databaseName,
        expectedRole: safeRoleName,
      })).resolves.toBeUndefined();
    });

    it('rejects a genuinely nested SET ROLE path to a role with history UPDATE', async () => {
      await expect(verifyRuntimeDatabaseRoleForTest(unsafeClient, {
        expectedDatabase: applicationTarget.databaseName,
        expectedRole: unsafeRoleName,
      })).rejects.toThrow(/SET ROLE|UPDATE/);
    });
  });
