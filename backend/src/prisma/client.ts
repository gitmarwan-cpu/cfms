import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ensurePrismaDatabaseUrl } from './databaseUrl';
import { createRlsAwarePrismaClient } from './rlsClientProxy';

export { createRlsAwarePrismaClient };

const runtimeDatabaseUrl = ensurePrismaDatabaseUrl();

const basePrisma = new PrismaClient({
  datasources: { db: { url: runtimeDatabaseUrl } },
  log: process.env.PRISMA_QUERY_LOG === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
});

const prisma: PrismaClient = createRlsAwarePrismaClient(basePrisma);

export default prisma;
