import { runMigrationsWithIdentity } from '../src/prisma/migrationIdentity';

runMigrationsWithIdentity().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown migration failure';
  console.error(`Migration refused: ${message}`);
  process.exitCode = 1;
});
