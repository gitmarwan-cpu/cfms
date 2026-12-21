import app from './app';
import prisma from './prisma/client';
import { verifyAuditLogDatabaseRole, verifyRuntimeDatabaseRole } from './prisma/runtimeRoleVerification';
import { startSlaEvaluationWorker, stopSlaEvaluationWorker } from './workers/slaWorker';
import { startStorageCleanupWorker, stopStorageCleanupWorker } from './workers/storageCleanupWorker';
import { getValidatedJwtSecret } from './middlewares/auth';
import { setPostCommitCleanupFailureHandler, validateStorageConfiguration } from './services/fileStorageService';
import { PostgresCleanupJobQueue } from './services/storageGovernanceService';

const PORT = process.env.PORT || 4000;

const validateProductionConfiguration = async (): Promise<void> => {
  getValidatedJwtSecret();
  if (process.env.NODE_ENV !== 'production') return;
  if (!process.env.CORS_ORIGIN) {
    throw new Error('CORS_ORIGIN is required in production');
  }
  await validateStorageConfiguration();
};

const start = async (): Promise<void> => {
  try {
    await validateProductionConfiguration();
    await prisma.$connect();
    if (process.env.NODE_ENV !== 'test') {
      await verifyRuntimeDatabaseRole(prisma);
      await verifyAuditLogDatabaseRole(prisma);
    }
    console.log('✓ تم الاتصال بقاعدة البيانات بنجاح');
    if (process.env.NODE_ENV !== 'test') {
      startSlaEvaluationWorker();
      console.log('✓ تم تشغيل خدمة تقييم مهلة المعالجة الآلية في الخلفية');
      const cleanupTimer = startStorageCleanupWorker();
      if (cleanupTimer) {
        const durableQueue = new PostgresCleanupJobQueue(prisma);
        setPostCommitCleanupFailureHandler(async (details) => {
          await durableQueue.enqueue({
            scope: details.organizationId !== null ? 'tenant' : 'platform',
            operation: details.operation,
            fileId: details.fileId,
            organizationId: details.organizationId,
            storageBackend: details.storageBackend,
            storageKey: details.storageKey,
            lastError: details.error instanceof Error ? details.error.message : String(details.error),
          });
          return true;
        });
        console.log('✓ تم تشغيل عامل تنظيف ملفات التخزين الدائم في الخلفية');
      }
    }
    const server = app.listen(PORT, () => console.log(`✓ خادم CFMS يعمل على المنفذ ${PORT}`));
    const shutdown = (signal: string) => {
      console.log(`إيقاف الخادم بسبب ${signal}`);
      stopSlaEvaluationWorker();
      setPostCommitCleanupFailureHandler(null);
      void stopStorageCleanupWorker().finally(() => {
        server.close(() => {
          void prisma.$disconnect().finally(() => process.exit(0));
        });
      });
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    console.error('✗ فشل الاتصال بقاعدة البيانات:', (err as Error).message);
    process.exit(1);
  }
};

start();
