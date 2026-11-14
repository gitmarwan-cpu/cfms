import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ensurePrismaDatabaseUrl } from './databaseUrl';

const runtimeDatabaseUrl = ensurePrismaDatabaseUrl();

const prisma = new PrismaClient({
  datasources: { db: { url: runtimeDatabaseUrl } },
  log: process.env.PRISMA_QUERY_LOG === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
});

export default prisma;
