import { PrismaClient } from '@prisma/client';
import {
  getRequiredIsolatedTemplateTarget,
  ISOLATED_TEST_TEMPLATE_DB_PATTERN,
  SCHEMA_OWNER_ROLE,
} from '../src/config/testDatabaseUrl';
import { assertIsolatedTemplateMigrationIdentity } from '../src/prisma/migrationIdentity';
import { computeTemplateManifest, HISTORICAL_M27_CUTOFF, TemplateManifest } from '../src/prisma/rlsInventory';
import {
  TEMPLATE_COUNTRY_YE,
  TEMPLATE_DEFAULT_WORKFLOW,
  TEMPLATE_DISTRICTS,
  TEMPLATE_EXTRA_CATALOG_PERMISSIONS,
  TEMPLATE_GOVERNORATES,
  TEMPLATE_HISTORICAL_M27_EXTRA_CATALOG_PERMISSIONS,
  TEMPLATE_HISTORICAL_M27_PLATFORM_PERMISSION_CODES,
  TEMPLATE_PLATFORM_PERMISSION_CODES,
  TEMPLATE_REFERENCE_LISTS,
  TEMPLATE_SYSTEM_ROLES,
  TEMPLATE_TENANT_ADMIN_PERMISSION_CODES,
} from './templateCatalogSpec';

type TemplateIdentityRow = {
  database_name: string;
  session_user: string;
  runtime_user: string;
  is_superuser: boolean;
  can_create_database: boolean;
  can_create_role: boolean;
  is_replication: boolean;
  bypasses_rls: boolean;
  inherits_roles: boolean;
  has_role_membership: boolean;
  shared_db_exists: boolean;
  odoo_role_exists: boolean;
};

export const assertTemplateBuilderConnectionIdentity = async (
  client: PrismaClient,
  expectedDatabaseName: string
): Promise<void> => {
  if (!ISOLATED_TEST_TEMPLATE_DB_PATTERN.test(expectedDatabaseName)) {
    throw new Error(`Template builder refuses unapproved database '${expectedDatabaseName}'`);
  }

  const rows = await client.$queryRaw<TemplateIdentityRow[]>`
    SELECT
      current_database() AS database_name,
      session_user AS session_user,
      current_user AS runtime_user,
      r.rolsuper AS is_superuser,
      r.rolcreatedb AS can_create_database,
      r.rolcreaterole AS can_create_role,
      r.rolreplication AS is_replication,
      r.rolbypassrls AS bypasses_rls,
      r.rolinherit AS inherits_roles,
      EXISTS (
        SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid
      ) AS has_role_membership,
      EXISTS (
        SELECT 1 FROM pg_database d
        WHERE d.datname IN ('cfms_db', 'cfms_test') OR d.datname LIKE 'odoo%'
      ) AS shared_db_exists,
      EXISTS (
        SELECT 1 FROM pg_roles p WHERE p.rolname LIKE 'odoo%'
      ) AS odoo_role_exists
    FROM pg_roles r
    WHERE r.rolname = current_user
  `;

  const identity = rows[0];
  if (!identity) {
    throw new Error('Could not verify isolated template builder identity');
  }
  if (identity.session_user !== SCHEMA_OWNER_ROLE || identity.runtime_user !== SCHEMA_OWNER_ROLE) {
    throw new Error(`Template builder must execute as ${SCHEMA_OWNER_ROLE}`);
  }
  assertIsolatedTemplateMigrationIdentity(identity, expectedDatabaseName, identity);
};

const upsertSystemRoles = async (
  tx: Pick<PrismaClient, 'roles'>,
  rolesSpec: ReadonlyArray<{ code: string; nameAr: string; nameEn: string | null; scope: 'tenant' | 'platform' }>,
  now = () => new Date()
): Promise<Map<string, { id: number }>> => {
  const rolesByCode = new Map<string, { id: number }>();
  for (const spec of rolesSpec) {
    let role = await tx.roles.findFirst({
      where: { code: spec.code, scope: spec.scope, organization_id: null },
    });
    if (!role) {
      role = await tx.roles.create({
        data: {
          code: spec.code,
          name_ar: spec.nameAr,
          ...(spec.nameEn ? { name_en: spec.nameEn } : {}),
          is_system: true,
          is_active: true,
          scope: spec.scope,
          organization_id: null,
          create_date: now(),
          write_date: now(),
        },
      });
    }
    rolesByCode.set(spec.code, role);
  }
  return rolesByCode;
};

/**
 * Migration `20261117100000_add_notification_outbox_view_permission` requires the
 * baseline tenant system roles (`admin`, `staff`) to already exist before it runs.
 * This helper populates ONLY those roles inside an isolated template DB between
 * pre-20261117 schema setup and the remaining forward migrations.
 */
export const seedBaselineSystemRolesPrerequisite = async ({
  client,
  expectedDatabaseName,
}: {
  client: PrismaClient;
  expectedDatabaseName: string;
}): Promise<void> => {
  await assertTemplateBuilderConnectionIdentity(client, expectedDatabaseName);
  const tenantSystemRoles = TEMPLATE_SYSTEM_ROLES.filter((role) => role.scope === 'tenant');
  await client.$transaction(async (tx) => {
    await upsertSystemRoles(tx, tenantSystemRoles);
  });
};

export const getCatalogPermissionsForCutoff = (untilMigration?: string): {
  tenantAdminCodes: readonly string[];
  extraPermissions: ReadonlyArray<readonly [string, string]>;
  platformCodes: readonly string[];
} => {
  if (untilMigration === undefined) {
    return {
      tenantAdminCodes: TEMPLATE_TENANT_ADMIN_PERMISSION_CODES,
      extraPermissions: TEMPLATE_EXTRA_CATALOG_PERMISSIONS,
      platformCodes: TEMPLATE_PLATFORM_PERMISSION_CODES,
    };
  }
  if (untilMigration !== HISTORICAL_M27_CUTOFF) {
    throw new Error(`Unsupported historical catalog cutoff '${untilMigration}'`);
  }
  return {
    tenantAdminCodes: TEMPLATE_TENANT_ADMIN_PERMISSION_CODES,
    extraPermissions: TEMPLATE_HISTORICAL_M27_EXTRA_CATALOG_PERMISSIONS,
    platformCodes: TEMPLATE_HISTORICAL_M27_PLATFORM_PERMISSION_CODES,
  };
};

const stampManifestTableRaw = async (
  tx: Pick<PrismaClient, '$executeRawUnsafe'>,
  manifest: TemplateManifest
): Promise<void> => {
  await tx.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS public._cfms_template_manifest (
      id INTEGER PRIMARY KEY,
      template_tag TEXT NOT NULL,
      manifest_json JSONB NOT NULL,
      built_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await tx.$executeRawUnsafe(`REVOKE ALL ON TABLE public._cfms_template_manifest FROM PUBLIC`);
  await tx.$executeRawUnsafe(`REVOKE ALL ON TABLE public._cfms_template_manifest FROM cfms_app`);
  await tx.$executeRawUnsafe(
    `
      INSERT INTO public._cfms_template_manifest (id, template_tag, manifest_json, built_at)
      VALUES (1, $1, $2::jsonb, NOW())
      ON CONFLICT (id) DO UPDATE
      SET template_tag = EXCLUDED.template_tag,
          manifest_json = EXCLUDED.manifest_json,
          built_at = NOW()
    `,
    manifest.templateTag,
    JSON.stringify(manifest)
  );
};

export const populateHistoricalTestTemplateCatalog = async ({
  client,
  expectedDatabaseName,
  manifest,
}: {
  client: PrismaClient;
  expectedDatabaseName: string;
  manifest: TemplateManifest;
}): Promise<void> => {
  if (!manifest.untilMigration) {
    throw new Error('populateHistoricalTestTemplateCatalog requires manifest.untilMigration');
  }
  const permsSpec = getCatalogPermissionsForCutoff(manifest.untilMigration);

  await assertTemplateBuilderConnectionIdentity(client, expectedDatabaseName);

  const preOrgRows = await client.$queryRaw<Array<{ cnt: number | bigint }>>`
    SELECT COUNT(*)::int AS cnt FROM public.organizations
  `;
  const preOrgCount = Number(preOrgRows[0]?.cnt ?? 0);
  if (preOrgCount !== 0) {
    throw new Error(
      `Template database must not contain tenant organizations before catalog build (found ${preOrgCount})`
    );
  }

  await client.$transaction(async (tx) => {
    let countryRows = await tx.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM public.countries WHERE iso2 = ${TEMPLATE_COUNTRY_YE.iso2} LIMIT 1
    `;
    if (countryRows.length === 0) {
      countryRows = await tx.$queryRaw<Array<{ id: number }>>`
        INSERT INTO public.countries (iso2, iso3, name_ar, name_en, create_date, write_date)
        VALUES (${TEMPLATE_COUNTRY_YE.iso2}, ${TEMPLATE_COUNTRY_YE.iso3}, ${TEMPLATE_COUNTRY_YE.name_ar}, ${TEMPLATE_COUNTRY_YE.name_en}, NOW(), NOW())
        RETURNING id
      `;
    }
    const yemenId = countryRows[0].id;

    const govByName = new Map<string, number>();
    for (const gov of TEMPLATE_GOVERNORATES) {
      let govRows = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.governorates WHERE country_id = ${yemenId} AND name_en = ${gov.name_en} LIMIT 1
      `;
      if (govRows.length === 0) {
        govRows = await tx.$queryRaw<Array<{ id: number }>>`
          INSERT INTO public.governorates (country_id, name_en, name_ar, create_date, write_date)
          VALUES (${yemenId}, ${gov.name_en}, ${gov.name_ar}, NOW(), NOW())
          RETURNING id
        `;
      }
      govByName.set(gov.name_en, govRows[0].id);
    }

    for (const dist of TEMPLATE_DISTRICTS) {
      const govId = govByName.get(dist.governorate_en);
      if (!govId) throw new Error(`Missing governorate ${dist.governorate_en} in template spec`);
      const existingDist = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.districts WHERE governorate_id = ${govId} AND name_en = ${dist.name_en} LIMIT 1
      `;
      if (existingDist.length === 0) {
        await tx.$executeRaw`
          INSERT INTO public.districts (governorate_id, name_en, name_ar, create_date, write_date)
          VALUES (${govId}, ${dist.name_en}, ${dist.name_ar}, NOW(), NOW())
        `;
      }
    }

    for (const list of TEMPLATE_REFERENCE_LISTS) {
      let listRows = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.reference_lists WHERE key = ${list.key} AND organization_id IS NULL LIMIT 1
      `;
      if (listRows.length === 0) {
        listRows = await tx.$queryRaw<Array<{ id: number }>>`
          INSERT INTO public.reference_lists (key, name_ar, is_system, organization_id, create_date, write_date)
          VALUES (${list.key}, ${list.nameAr}, true, NULL, NOW(), NOW())
          RETURNING id
        `;
      }
      const refListId = listRows[0].id;

      for (let idx = 0; idx < list.items.length; idx++) {
        const item = list.items[idx];
        const isDefault = Boolean('isDefault' in item && item.isDefault);
        await tx.$executeRaw`
          INSERT INTO public.reference_list_items (reference_list_id, code, label_ar, sort_order, is_active, is_default, create_date, write_date)
          SELECT ${refListId}, ${item.code}, ${item.labelAr}, ${idx + 1}, true, ${isDefault}, NOW(), NOW()
          WHERE NOT EXISTS (
            SELECT 1 FROM public.reference_list_items WHERE reference_list_id = ${refListId} AND code = ${item.code}
          )
        `;
      }
    }

    const rolesByCode = new Map<string, number>();
    for (const spec of TEMPLATE_SYSTEM_ROLES) {
      let roleRows = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.roles WHERE code = ${spec.code} AND scope = ${spec.scope}::public.enum_role_scope AND organization_id IS NULL LIMIT 1
      `;
      if (roleRows.length === 0) {
        roleRows = await tx.$queryRaw<Array<{ id: number }>>`
          INSERT INTO public.roles (code, name_ar, name_en, is_system, is_active, scope, organization_id, create_date, write_date)
          VALUES (${spec.code}, ${spec.nameAr}, ${spec.nameEn}, true, true, ${spec.scope}::public.enum_role_scope, NULL, NOW(), NOW())
          RETURNING id
        `;
      }
      rolesByCode.set(spec.code, roleRows[0].id);
    }

    const allPermissions: Array<{ code: string; mod: string }> = [
      ...permsSpec.tenantAdminCodes.map((code) => ({ code, mod: code.split('.')[0] })),
      ...permsSpec.extraPermissions.map(([code, mod]) => ({ code, mod })),
      ...permsSpec.platformCodes.map((code) => ({ code, mod: 'platform' })),
    ];
    for (const perm of allPermissions) {
      await tx.$executeRaw`
        INSERT INTO public.permissions (code, module, create_date, write_date)
        VALUES (${perm.code}, ${perm.mod}, NOW(), NOW())
        ON CONFLICT (code) DO NOTHING
      `;
    }

    const permRows = await tx.$queryRaw<Array<{ id: number; code: string }>>`
      SELECT id, code FROM public.permissions
    `;
    const permIdByCode = new Map(permRows.map((p) => [p.code, p.id]));

    const adminRoleId = rolesByCode.get('admin')!;
    const staffRoleId = rolesByCode.get('staff')!;
    const platformAdminRoleId = rolesByCode.get('platform_admin')!;

    for (const code of permsSpec.tenantAdminCodes) {
      const permId = permIdByCode.get(code);
      if (!permId) throw new Error(`Missing historical permission ${code}`);
      await tx.$executeRaw`
        INSERT INTO public.role_permissions (role_id, permission_id, created_at)
        VALUES (${adminRoleId}, ${permId}, NOW())
        ON CONFLICT DO NOTHING
      `;
    }

    const viewOwnPermId = permIdByCode.get('complaints.view_own');
    if (!viewOwnPermId) throw new Error('Missing complaints.view_own permission');
    await tx.$executeRaw`
      INSERT INTO public.role_permissions (role_id, permission_id, created_at)
      VALUES (${staffRoleId}, ${viewOwnPermId}, NOW())
      ON CONFLICT DO NOTHING
    `;

    for (const code of permsSpec.platformCodes) {
      const permId = permIdByCode.get(code);
      if (!permId) throw new Error(`Missing historical platform permission ${code}`);
      await tx.$executeRaw`
        INSERT INTO public.role_permissions (role_id, permission_id, created_at)
        VALUES (${platformAdminRoleId}, ${permId}, NOW())
        ON CONFLICT DO NOTHING
      `;
    }

    let wfRows = await tx.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM public.workflow_definitions WHERE code = ${TEMPLATE_DEFAULT_WORKFLOW.code} AND organization_id IS NULL LIMIT 1
    `;
    if (wfRows.length === 0) {
      wfRows = await tx.$queryRaw<Array<{ id: number }>>`
        INSERT INTO public.workflow_definitions (code, name_ar, name_en, entity_type, organization_id, is_active, create_date, write_date)
        VALUES (${TEMPLATE_DEFAULT_WORKFLOW.code}, ${TEMPLATE_DEFAULT_WORKFLOW.nameAr}, ${TEMPLATE_DEFAULT_WORKFLOW.nameEn}, ${TEMPLATE_DEFAULT_WORKFLOW.entityType}, NULL, true, NOW(), NOW())
        RETURNING id
      `;
    }
    const wfId = wfRows[0].id;

    const statesByCode = new Map<string, number>();
    for (const [code, nameAr, nameEn, isInitial, isFinal, sortOrder] of TEMPLATE_DEFAULT_WORKFLOW.states) {
      let stateRows = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.workflow_states WHERE workflow_definition_id = ${wfId} AND code = ${code} LIMIT 1
      `;
      if (stateRows.length === 0) {
        stateRows = await tx.$queryRaw<Array<{ id: number }>>`
          INSERT INTO public.workflow_states (workflow_definition_id, code, name_ar, name_en, is_initial, is_final, sort_order, create_date, write_date)
          VALUES (${wfId}, ${code}, ${nameAr}, ${nameEn}, ${isInitial}, ${isFinal}, ${sortOrder}, NOW(), NOW())
          RETURNING id
        `;
      }
      statesByCode.set(code, stateRows[0].id);
    }

    for (const [code, fromCode, toCode] of TEMPLATE_DEFAULT_WORKFLOW.transitions) {
      const existingTr = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM public.workflow_transitions WHERE workflow_definition_id = ${wfId} AND code = ${code} LIMIT 1
      `;
      if (existingTr.length === 0) {
        const fromId = statesByCode.get(fromCode);
        const toId = statesByCode.get(toCode);
        if (!fromId || !toId) {
          throw new Error(`Missing workflow state mapping for transition ${code}`);
        }
        await tx.$executeRaw`
          INSERT INTO public.workflow_transitions (workflow_definition_id, from_state_id, to_state_id, code, name_ar, name_en, requires_permission, create_date, write_date)
          VALUES (${wfId}, ${fromId}, ${toId}, ${code}, ${code}, ${code}, NULL, NOW(), NOW())
        `;
      }
    }

    await stampManifestTableRaw(tx, manifest);
  });

  const postOrgRows = await client.$queryRaw<Array<{ cnt: number | bigint }>>`
    SELECT COUNT(*)::int AS cnt FROM public.organizations
  `;
  const postOrgCount = Number(postOrgRows[0]?.cnt ?? 0);
  if (postOrgCount !== 0) {
    throw new Error(`Template database must preserve 0 organizations after build (found ${postOrgCount})`);
  }
};

export const populateIsolatedTestTemplateCatalog = async ({
  client,
  expectedDatabaseName,
  manifest,
}: {
  client: PrismaClient;
  expectedDatabaseName: string;
  manifest: TemplateManifest;
}): Promise<void> => {
  if (manifest.untilMigration !== undefined) {
    await populateHistoricalTestTemplateCatalog({
      client,
      expectedDatabaseName,
      manifest,
    });
    return;
  }

  await assertTemplateBuilderConnectionIdentity(client, expectedDatabaseName);

  const preOrgCount = await client.organizations.count();
  if (preOrgCount !== 0) {
    throw new Error(
      `Template database must not contain tenant organizations before catalog build (found ${preOrgCount})`
    );
  }

  const now = () => new Date();

  await client.$transaction(async (tx) => {
    let yemen = await tx.countries.findUnique({ where: { iso2: TEMPLATE_COUNTRY_YE.iso2 } });
    if (!yemen) {
      yemen = await tx.countries.create({
        data: {
          iso2: TEMPLATE_COUNTRY_YE.iso2,
          iso3: TEMPLATE_COUNTRY_YE.iso3,
          name_ar: TEMPLATE_COUNTRY_YE.name_ar,
          name_en: TEMPLATE_COUNTRY_YE.name_en,
          create_date: now(),
          write_date: now(),
        },
      });
    }

    const govByName = new Map<string, { id: number }>();
    for (const gov of TEMPLATE_GOVERNORATES) {
      let existing = await tx.governorates.findFirst({
        where: { country_id: yemen.id, name_en: gov.name_en },
      });
      if (!existing) {
        existing = await tx.governorates.create({
          data: {
            country_id: yemen.id,
            name_en: gov.name_en,
            name_ar: gov.name_ar,
            create_date: now(),
            write_date: now(),
          },
        });
      }
      govByName.set(gov.name_en, existing);
    }

    for (const dist of TEMPLATE_DISTRICTS) {
      const gov = govByName.get(dist.governorate_en);
      if (!gov) throw new Error(`Missing governorate ${dist.governorate_en} in template spec`);
      const existing = await tx.districts.findFirst({
        where: { governorate_id: gov.id, name_en: dist.name_en },
      });
      if (!existing) {
        await tx.districts.create({
          data: {
            governorate_id: gov.id,
            name_en: dist.name_en,
            name_ar: dist.name_ar,
            create_date: now(),
            write_date: now(),
          },
        });
      }
    }

    for (const list of TEMPLATE_REFERENCE_LISTS) {
      let refList = await tx.reference_lists.findFirst({
        where: { key: list.key, organization_id: null },
      });
      if (!refList) {
        refList = await tx.reference_lists.create({
          data: {
            key: list.key,
            name_ar: list.nameAr,
            is_system: true,
            organization_id: null,
            create_date: now(),
            write_date: now(),
          },
        });
      }

      const existingItems = await tx.reference_list_items.findMany({
        where: { reference_list_id: refList.id },
        select: { code: true },
      });
      const existingCodes = new Set(existingItems.map((i) => i.code));
      const missingItems = list.items
        .map((item, idx) => ({
          reference_list_id: refList.id,
          code: item.code,
          label_ar: item.labelAr,
          sort_order: idx + 1,
          is_active: true,
          is_default: Boolean('isDefault' in item && item.isDefault),
          create_date: now(),
          write_date: now(),
        }))
        .filter((item) => !existingCodes.has(item.code));

      if (missingItems.length > 0) {
        await tx.reference_list_items.createMany({ data: missingItems, skipDuplicates: true });
      }
    }

    const rolesByCode = await upsertSystemRoles(tx, TEMPLATE_SYSTEM_ROLES, now);

    await tx.permissions.createMany({
      data: [
        ...TEMPLATE_TENANT_ADMIN_PERMISSION_CODES.map((code) => ({
          code,
          module: code.split('.')[0],
          create_date: now(),
          write_date: now(),
        })),
        ...TEMPLATE_EXTRA_CATALOG_PERMISSIONS.map(([code, mod]) => ({
          code,
          module: mod,
          create_date: now(),
          write_date: now(),
        })),
        ...TEMPLATE_PLATFORM_PERMISSION_CODES.map((code) => ({
          code,
          module: 'platform',
          create_date: now(),
          write_date: now(),
        })),
      ],
      skipDuplicates: true,
    });

    const tenantPerms = await tx.permissions.findMany({
      where: { code: { in: [...TEMPLATE_TENANT_ADMIN_PERMISSION_CODES] } },
    });
    const adminRole = rolesByCode.get('admin')!;
    const staffRole = rolesByCode.get('staff')!;
    const platformAdminRole = rolesByCode.get('platform_admin')!;

    await tx.role_permissions.createMany({
      data: tenantPerms.map((permission) => ({
        role_id: adminRole.id,
        permission_id: permission.id,
        created_at: now(),
      })),
      skipDuplicates: true,
    });

    const viewOwnPerm = tenantPerms.find((p) => p.code === 'complaints.view_own');
    if (!viewOwnPerm) throw new Error('Missing complaints.view_own permission');
    await tx.role_permissions.createMany({
      data: [{ role_id: staffRole.id, permission_id: viewOwnPerm.id, created_at: now() }],
      skipDuplicates: true,
    });

    const platformPerms = await tx.permissions.findMany({
      where: { code: { in: [...TEMPLATE_PLATFORM_PERMISSION_CODES] } },
    });
    await tx.role_permissions.createMany({
      data: platformPerms
        .filter((permission) => permission.code !== 'platform.users.view_tenant_roles')
        .map((permission) => ({
          role_id: platformAdminRole.id,
          permission_id: permission.id,
          created_at: now(),
        })),
      skipDuplicates: true,
    });

    let workflow = await tx.workflow_definitions.findFirst({
      where: { code: TEMPLATE_DEFAULT_WORKFLOW.code, organization_id: null },
    });
    if (!workflow) {
      workflow = await tx.workflow_definitions.create({
        data: {
          code: TEMPLATE_DEFAULT_WORKFLOW.code,
          name_ar: TEMPLATE_DEFAULT_WORKFLOW.nameAr,
          name_en: TEMPLATE_DEFAULT_WORKFLOW.nameEn,
          entity_type: TEMPLATE_DEFAULT_WORKFLOW.entityType,
          organization_id: null,
          is_active: true,
          create_date: now(),
          write_date: now(),
        },
      });
    }

    const statesByCode = new Map<string, { id: number }>();
    for (const [code, nameAr, nameEn, isInitial, isFinal, sortOrder] of TEMPLATE_DEFAULT_WORKFLOW.states) {
      let state = await tx.workflow_states.findFirst({
        where: { workflow_definition_id: workflow.id, code },
      });
      if (!state) {
        state = await tx.workflow_states.create({
          data: {
            workflow_definition_id: workflow.id,
            code,
            name_ar: nameAr,
            name_en: nameEn,
            is_initial: isInitial,
            is_final: isFinal,
            sort_order: sortOrder,
            create_date: now(),
            write_date: now(),
          },
        });
      }
      statesByCode.set(code, state);
    }

    for (const [code, fromCode, toCode] of TEMPLATE_DEFAULT_WORKFLOW.transitions) {
      const existingTransition = await tx.workflow_transitions.findFirst({
        where: { workflow_definition_id: workflow.id, code },
      });
      if (!existingTransition) {
        const fromState = statesByCode.get(fromCode);
        const toState = statesByCode.get(toCode);
        if (!fromState || !toState) {
          throw new Error(`Missing workflow state mapping for transition ${code}`);
        }
        await tx.workflow_transitions.create({
          data: {
            workflow_definition_id: workflow.id,
            from_state_id: fromState.id,
            to_state_id: toState.id,
            code,
            name_ar: code,
            name_en: code,
            requires_permission: null,
            create_date: now(),
            write_date: now(),
          },
        });
      }
    }

    await tx.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS public._cfms_template_manifest (
        id INTEGER PRIMARY KEY,
        template_tag TEXT NOT NULL,
        manifest_json JSONB NOT NULL,
        built_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await tx.$executeRawUnsafe(
      `REVOKE ALL ON TABLE public._cfms_template_manifest FROM PUBLIC`
    );
    await tx.$executeRawUnsafe(
      `REVOKE ALL ON TABLE public._cfms_template_manifest FROM cfms_app`
    );
    await tx.$executeRawUnsafe(`
      INSERT INTO public._cfms_template_manifest (id, template_tag, manifest_json, built_at)
      VALUES (1, $1, $2::jsonb, NOW())
      ON CONFLICT (id) DO UPDATE
      SET template_tag = EXCLUDED.template_tag,
          manifest_json = EXCLUDED.manifest_json,
          built_at = NOW()
    `, manifest.templateTag, JSON.stringify(manifest));
  });

  const postOrgCount = await client.organizations.count();
  if (postOrgCount !== 0) {
    throw new Error(`Template database must preserve 0 organizations after build (found ${postOrgCount})`);
  }
};

export const runTemplateCatalogCli = async (environment = process.env): Promise<void> => {
  const target = getRequiredIsolatedTemplateTarget(environment);
  const manifest = computeTemplateManifest();
  const client = new PrismaClient({ datasources: { db: { url: target.url } } });
  try {
    await populateIsolatedTestTemplateCatalog({
      client,
      expectedDatabaseName: target.databaseName,
      manifest,
    });
  } finally {
    await client.$disconnect();
  }
};

if (require.main === module) {
  runTemplateCatalogCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Isolated template catalog build refused/failed: ${message}`);
    process.exitCode = 1;
  });
}
