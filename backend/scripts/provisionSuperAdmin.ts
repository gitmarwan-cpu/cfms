import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import readline from 'node:readline';
import { validatePasswordPolicy } from '../src/validations/passwordPolicy';
import { lockSuperAdminInvariant } from '../src/services/superAdminInvariant';
import { recordAuditEvent } from '../src/services/auditService';
import {
  RUNTIME_DATABASE,
  RUNTIME_ROLE,
  verifyRuntimeDatabaseRole,
} from '../src/prisma/runtimeRoleVerification';
import ApiError from '../src/utils/ApiError';

export interface ProvisionSuperAdminOptions {
  email: string;
  fullName: string;
  password: string;
  method?: 'cli_bootstrap' | 'test_bootstrap';
}

export interface ProvisionSuperAdminResult {
  id: number;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
  isActive: boolean;
}

const PASSWORD_SALT_ROUNDS = 10;

export const provisionInitialSuperAdmin = async (
  client: PrismaClient,
  options: ProvisionSuperAdminOptions
): Promise<ProvisionSuperAdminResult> => {
  const email = options.email.trim().toLowerCase();
  const fullName = options.fullName.trim();

  if (!/^\S+@\S+\.\S+$/.test(email)) {
    throw new ApiError(422, 'البريد الإلكتروني غير صالح');
  }
  if (fullName.length < 2 || fullName.length > 150) {
    throw new ApiError(422, 'الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً');
  }

  const policy = validatePasswordPolicy(options.password);
  if (!policy.valid) {
    throw new ApiError(422, policy.message ?? 'كلمة المرور غير صالحة');
  }

  const passwordHash = await bcrypt.hash(options.password, PASSWORD_SALT_ROUNDS);
  const now = new Date();

  return client.$transaction(async (tx) => {
    await lockSuperAdminInvariant(tx);

    const existingSuperAdmins = await tx.users.count({
      where: { is_super_admin: true },
    });
    if (existingSuperAdmins > 0) {
      throw new ApiError(409, 'تمت تهيئة حساب المدير الأعلى للمنصة مسبقاً؛ لا يمكن استخدام التهيئة الأولية', {
        code: 'INITIAL_SUPER_ADMIN_ALREADY_EXISTS',
      });
    }

    const emailCollision = await tx.users.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (emailCollision) {
      throw new ApiError(409, 'البريد الإلكتروني مستخدم لحساب موجود مسبقاً؛ يجب تخصيص حساب مستقل للمدير الأعلى', {
        code: 'SUPER_ADMIN_EMAIL_COLLISION',
      });
    }

    const created = await tx.users.create({
      data: {
        full_name: fullName,
        email,
        password_hash: passwordHash,
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        primary_organization_node_id: null,
        create_date: now,
        write_date: now,
        create_uid: null,
        write_uid: null,
      },
      select: {
        id: true,
        email: true,
        full_name: true,
        is_super_admin: true,
        is_active: true,
      },
    });

    await recordAuditEvent(tx, {
      organizationId: null,
      actorUserId: null,
      action: 'super_admin.bootstrap_provisioned',
      entityType: 'user',
      entityId: created.id,
      metadata: {
        source: 'platform',
        method: options.method ?? 'cli_bootstrap',
        outcome: 'success',
        targetUserId: created.id,
      },
    });

    return {
      id: created.id,
      email: created.email,
      fullName: created.full_name,
      isSuperAdmin: created.is_super_admin,
      isActive: created.is_active,
    };
  });
};

const parseCliArgs = (argv: readonly string[]) => {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--password' || token === '-p' || token.startsWith('--password=')) {
      throw new Error(
        'Refusing plaintext --password CLI flag to avoid shell history/process exposure. Omit it for masked prompt or use --password-env <VAR_NAME>.'
      );
    }
    if (token === '--yes-confirm-initial-bootstrap') {
      args.set('confirmed', true);
      continue;
    }
    if (!token.startsWith('--')) continue;
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      args.set(token.slice(2, eqIndex), token.slice(eqIndex + 1));
    } else {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args.set(token.slice(2), true);
      } else {
        args.set(token.slice(2), next);
        i += 1;
      }
    }
  }
  return args;
};

const promptMasked = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Interactive masked prompt requires a TTY. Use --password-env <VAR_NAME> in non-TTY environments.'));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = true;
    const origWrite = (rl as any)._writeToOutput;
    (rl as any)._writeToOutput = function writeToOutput(stringToWrite: string) {
      if (muted && stringToWrite && !stringToWrite.includes(question)) {
        return;
      }
      origWrite.call(this, stringToWrite);
    };
    rl.question(question, (answer) => {
      muted = false;
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
  });

const promptText = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Interactive confirmation requires a TTY or --yes-confirm-initial-bootstrap.'));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });

export const PROVISION_DATABASE_ENV = 'CFMS_PROVISION_DATABASE_URL';
export const PROVISION_DATABASE = RUNTIME_DATABASE;
export const PROVISION_ROLE = RUNTIME_ROLE;

export interface ProvisionDatabaseIdentity {
  database_name: string;
  session_user_name: string;
  current_user_name: string;
}

export const getRequiredProvisionDatabaseUrl = (
  environment: NodeJS.ProcessEnv = process.env
): string => {
  const provisionUrl = environment[PROVISION_DATABASE_ENV]?.trim();
  if (!provisionUrl) {
    throw new Error(
      `${PROVISION_DATABASE_ENV} is required for Super Admin provisioning; DATABASE_URL is reserved for migrations`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(provisionUrl);
  } catch {
    throw new Error(
      `${PROVISION_DATABASE_ENV} must be a valid PostgreSQL URL targeting ${PROVISION_DATABASE} as ${PROVISION_ROLE}`
    );
  }

  let databaseName: string;
  let roleName: string;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    roleName = decodeURIComponent(parsed.username);
  } catch {
    throw new Error(
      `${PROVISION_DATABASE_ENV} must target PostgreSQL database ${PROVISION_DATABASE} as role ${PROVISION_ROLE}`
    );
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error(
      `${PROVISION_DATABASE_ENV} must target PostgreSQL database ${PROVISION_DATABASE} as role ${PROVISION_ROLE}`
    );
  }
  if (databaseName !== PROVISION_DATABASE) {
    throw new Error(
      `${PROVISION_DATABASE_ENV} must target PostgreSQL database ${PROVISION_DATABASE} (received '${databaseName}')`
    );
  }
  if (roleName === 'cfms_schema_owner' || roleName === 'postgres' || roleName !== PROVISION_ROLE) {
    throw new Error(
      `${PROVISION_DATABASE_ENV} must use the approved runtime role ${PROVISION_ROLE} (rejected role '${roleName || '<empty>'}')`
    );
  }

  return provisionUrl;
};

export const assertProvisionDatabaseIdentity = (identity: ProvisionDatabaseIdentity): void => {
  if (identity.database_name !== PROVISION_DATABASE) {
    throw new Error(
      `Super Admin provisioning requires PostgreSQL database ${PROVISION_DATABASE} (connected to '${identity.database_name}')`
    );
  }
  if (
    identity.session_user_name === 'cfms_schema_owner'
    || identity.session_user_name === 'postgres'
    || identity.session_user_name !== PROVISION_ROLE
  ) {
    throw new Error(
      `Super Admin provisioning requires PostgreSQL session role ${PROVISION_ROLE} (connected as '${identity.session_user_name}')`
    );
  }
  if (
    identity.current_user_name === 'cfms_schema_owner'
    || identity.current_user_name === 'postgres'
    || identity.current_user_name !== PROVISION_ROLE
  ) {
    throw new Error(
      `Super Admin provisioning requires PostgreSQL runtime role ${PROVISION_ROLE} (active role '${identity.current_user_name}')`
    );
  }
};

export const verifyProvisionDatabaseIdentity = async (
  client: PrismaClient,
  verifyRuntimeRole: (prismaClient: PrismaClient) => Promise<void> = verifyRuntimeDatabaseRole
): Promise<ProvisionDatabaseIdentity> => {
  const identityRows = await client.$queryRaw<ProvisionDatabaseIdentity[]>`
    SELECT current_database() AS database_name,
           session_user AS session_user_name,
           current_user AS current_user_name
  `;
  const identity = identityRows[0];
  if (!identity) {
    throw new Error('Unable to verify target PostgreSQL database identity.');
  }
  assertProvisionDatabaseIdentity(identity);
  await verifyRuntimeRole(client);
  return identity;
};

const runCli = async (): Promise<void> => {
  const args = parseCliArgs(process.argv.slice(2));
  const email = typeof args.get('email') === 'string' ? (args.get('email') as string) : '';
  const fullName = typeof args.get('full-name') === 'string' ? (args.get('full-name') as string) : '';
  const passwordEnvName = typeof args.get('password-env') === 'string' ? (args.get('password-env') as string) : '';
  const targetDbUrl = getRequiredProvisionDatabaseUrl();

  if (!email || !fullName) {
    throw new Error('Explicit --email <email> and --full-name <name> are required.');
  }

  let password: string;
  if (passwordEnvName) {
    password = process.env[passwordEnvName] ?? '';
    if (!password) {
      throw new Error(`Environment variable '${passwordEnvName}' is missing or empty.`);
    }
  } else {
    password = await promptMasked('Super Administrator password: ');
    const confirmPassword = await promptMasked('Confirm password: ');
    if (password !== confirmPassword) {
      throw new Error('Passwords do not match.');
    }
  }

  const prisma = new PrismaClient({ datasources: { db: { url: targetDbUrl } } });
  try {
    await prisma.$connect();
    const identity = await verifyProvisionDatabaseIdentity(prisma);

    if (args.get('confirmed') !== true) {
      const confirmation = await promptText(
        `Provision initial dedicated Super Administrator (${email.trim().toLowerCase()}) in database '${identity.database_name}' as DB user '${identity.current_user_name}'? Type YES to continue: `
      );
      if (confirmation !== 'YES') {
        throw new Error('Operator confirmation declined; aborted with zero database changes.');
      }
    }

    const created = await provisionInitialSuperAdmin(prisma, {
      email,
      fullName,
      password,
      method: 'cli_bootstrap',
    });

    console.log(
      `[provisionSuperAdmin] Created dedicated Super Administrator id=${created.id} email=${created.email} database=${identity.database_name}`
    );
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  runCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[provisionSuperAdmin] FAILED: ${message}`);
    process.exitCode = 1;
  });
}
