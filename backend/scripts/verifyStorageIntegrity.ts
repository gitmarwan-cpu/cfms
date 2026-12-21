import prisma from '../prisma/client';
import { scanStorageIntegrity } from '../services/storageIntegrityService';

const parseArgs = (argv: string[]) => {
  let verifyChecksums = false;
  let jsonOutput = false;
  let failOnIssues = false;
  let includeSoftDeletedPresent = false;
  let hasGlobalVisibility = false;
  let staleTempMinutes = 60;
  let organizationId: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify-checksums') {
      verifyChecksums = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--fail-on-issues') {
      failOnIssues = true;
    } else if (arg === '--include-soft-deleted-present') {
      includeSoftDeletedPresent = true;
    } else if (arg === '--global-visibility') {
      // Operator explicitly asserts the configured DB connection can see all organizations.
      hasGlobalVisibility = true;
    } else if (arg === '--stale-temp-minutes') {
      const parsed = Number(argv[i + 1]);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('--stale-temp-minutes must be a non-negative number');
      }
      staleTempMinutes = parsed;
      i += 1;
    } else if (arg === '--org-id') {
      const parsed = Number(argv[i + 1]);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error('--org-id must be a positive integer');
      }
      organizationId = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    verifyChecksums,
    jsonOutput,
    failOnIssues,
    includeSoftDeletedPresent,
    hasGlobalVisibility,
    staleTempMinutes,
    organizationId,
  };
};

const main = async (): Promise<void> => {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const report = await scanStorageIntegrity({
      client: prisma,
      verifyChecksums: opts.verifyChecksums,
      includeSoftDeletedPresent: opts.includeSoftDeletedPresent,
      hasGlobalVisibility: opts.hasGlobalVisibility,
      staleTempMinutes: opts.staleTempMinutes,
      ...(opts.organizationId !== undefined ? { organizationId: opts.organizationId } : {}),
    });

    if (opts.jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Storage integrity scan (dry-run): scope=${report.visibilityScope} backend=${report.storageBackend}`
      );
      console.log(
        `Scanned: db=${report.counts.storedFilesScanned} (active=${report.counts.activeFilesScanned}, softDeleted=${report.counts.softDeletedFilesScanned}) legacy=${report.counts.legacyAttachmentsScanned} orgs=${report.counts.organizationsScanned} disk=${report.counts.physicalFilesScanned} tmp=${report.counts.tempFilesScanned} checksums=${report.counts.checksumsVerified}`
      );
      console.log(
        `Issues: total=${report.issues.length} critical=${report.counts.bySeverity.critical} warning=${report.counts.bySeverity.warning} info=${report.counts.bySeverity.info}`
      );
      for (const issue of report.issues) {
        console.log(
          `- [${issue.severity}] ${issue.category} id=${issue.issueId} fileId=${issue.fileId ?? '-'} orgId=${issue.organizationId ?? '-'} path=${issue.relativePath ?? '-'}: ${issue.message}`
        );
      }
    }

    if (opts.failOnIssues && report.counts.bySeverity.critical > 0) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((err) => {
  console.error('Storage integrity scan failed:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
