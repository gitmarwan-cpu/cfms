import { runTestMigrationsWithIdentity } from '../src/prisma/migrationIdentity';

runTestMigrationsWithIdentity().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown migration failure';
  console.error(`Test migration refused: ${message}`);
  process.exitCode = 1;
});
