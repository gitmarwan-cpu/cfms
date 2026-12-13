import {
  buildDatabaseUrlWithCredentials,
  ensureIsolatedTestTemplate,
  getDefaultIsolatedCredentials,
  sweepOrphanedTestClones,
} from '../src/prisma/isolatedLifecycle';
import {
  ISOLATED_TEST_CONTROL_DB,
  TEST_PROVISIONER_ROLE,
} from '../src/config/testDatabaseUrl';

const parseUntilMigrationArg = (argv: string[]): string | undefined => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--until-migration=')) {
      const value = arg.slice('--until-migration='.length).trim();
      if (!value) throw new Error('--until-migration requires a non-empty migration name');
      return value;
    }
    if (arg === '--until-migration') {
      const value = argv[i + 1]?.trim();
      if (!value || value.startsWith('--')) {
        throw new Error('--until-migration requires a migration name argument');
      }
      return value;
    }
  }
  return undefined;
};

const main = async () => {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const rebuild = args.has('--rebuild');
  const sweep = args.has('--sweep');
  const untilMigration = parseUntilMigrationArg(argv);
  const creds = getDefaultIsolatedCredentials(process.env);
  const provisionerUrl = process.env.CFMS_TEST_PROVISIONER_DATABASE_URL?.trim()
    || buildDatabaseUrlWithCredentials({
      baseControlUrl: `postgresql://${TEST_PROVISIONER_ROLE}@${creds.host}:${creds.port}/${ISOLATED_TEST_CONTROL_DB}`,
      databaseName: ISOLATED_TEST_CONTROL_DB,
      role: TEST_PROVISIONER_ROLE,
      password: creds.provisionerPassword,
    });

  if (sweep) {
    const swept = await sweepOrphanedTestClones({ provisionerUrl });
    console.log(JSON.stringify({ action: 'sweep', ...swept }));
  }

  const result = await ensureIsolatedTestTemplate({
    provisionerUrl,
    schemaOwnerPassword: creds.schemaOwnerPassword,
    rebuild,
    untilMigration,
  });

  console.log(
    JSON.stringify({
      action: 'ensure_template',
      templateDatabaseName: result.manifest.templateDatabaseName,
      templateTag: result.manifest.templateTag,
      rebuilt: result.rebuilt,
      untilMigration: result.manifest.untilMigration ?? null,
      activeTableCount: result.manifest.activeTableCount,
      rlsTableCount: result.manifest.rlsTableCount,
      rlsPolicyCount: result.manifest.rlsPolicyCount,
    })
  );
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Isolated template provisioning failed: ${message}`);
  process.exitCode = 1;
});
