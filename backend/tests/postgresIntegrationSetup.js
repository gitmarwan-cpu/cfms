'use strict';

if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  require('dotenv').config({ path: '.env.test' });
}

const { PrismaClient } = require('@prisma/client');
const { validateTestEnvironment } = require('./validateTestEnvironment');
const { createPostgresFixtureHarness } = require('./postgresFixtureHarness');

const aggregateErrors = (errors, message) => {
  if (errors.length === 1) return errors[0];
  return new AggregateError(errors, message);
};

const disconnectFailure = (label, error) => {
  const wrapped = new Error(`Failed to disconnect ${label} Prisma client`, { cause: error });
  wrapped.clientLabel = label;
  return wrapped;
};

const isThenable = (value) => value && typeof value.then === 'function';

const disconnectClients = async (clients) => {
  const failures = [];
  await Promise.all(clients.map(async ({ label, client }) => {
    if (!client || typeof client.$disconnect !== 'function') return;
    try {
      await client.$disconnect();
    } catch (error) {
      failures.push(disconnectFailure(label, error));
    }
  }));
  return failures;
};

const constructionFailure = (primaryError, disconnectFailures) => {
  const aggregate = new AggregateError(
    [primaryError, ...disconnectFailures],
    'Integration context construction and cleanup failed'
  );
  aggregate.cause = primaryError;
  aggregate.primaryError = primaryError;
  return aggregate;
};

const createPostgresIntegrationContext = async ({
  environment = process.env,
  validate = validateTestEnvironment,
  createApplicationClient = () => require('../src/prisma/client').default,
  createCleanupClient = (target) => new PrismaClient({ datasources: { db: { url: target.url } } }),
  createHarness = () => createPostgresFixtureHarness(),
} = {}) => {
  const validation = validate({
    environment,
    requireCleanup: true,
  });
  const { application, cleanup } = isThenable(validation) ? await validation : validation;
  if (!cleanup) {
    throw new Error('CFMS_TEST_ADMIN_DATABASE_URL is required for PostgreSQL integration tests');
  }

  const applicationCandidate = createApplicationClient(application);
  const applicationClient = isThenable(applicationCandidate)
    ? await applicationCandidate
    : applicationCandidate;
  let cleanupClient;
  try {
    const cleanupCandidate = createCleanupClient(cleanup);
    cleanupClient = isThenable(cleanupCandidate) ? await cleanupCandidate : cleanupCandidate;
    const harnessCandidate = createHarness();
    const fixtureHarness = isThenable(harnessCandidate) ? await harnessCandidate : harnessCandidate;
    return createIntegrationContextLifecycle({
      application,
      cleanup,
      applicationClient,
      cleanupClient,
      fixtureHarness,
    });
  } catch (error) {
    const disconnectFailures = await disconnectClients([
      { label: 'cleanup', client: cleanupClient },
      { label: 'application', client: applicationClient },
    ]);
    if (disconnectFailures.length > 0) {
      throw constructionFailure(error, disconnectFailures);
    }
    throw error;
  }
};

const createIntegrationContextLifecycle = ({
  application,
  cleanup,
  applicationClient,
  cleanupClient,
  fixtureHarness,
}) => {
  let closed = false;
  let closingPromise;

  const cleanupFixtures = async () => {
    if (fixtureHarness.getRegisteredFixtures().length === 0) {
      return { runId: fixtureHarness.runId, deleted: [] };
    }
    return fixtureHarness.cleanup(cleanupClient);
  };

  const close = async () => {
    if (closed) return;
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      try {
        await cleanupFixtures();
      } catch (error) {
        // Keep both clients usable so a failed scoped cleanup can be retried.
        // Do not disconnect or mark the context closed until cleanup commits.
        closingPromise = undefined;
        throw error;
      }
      const disconnectFailures = await disconnectClients([
        { label: 'application', client: applicationClient },
        { label: 'cleanup', client: cleanupClient },
      ]);
      if (disconnectFailures.length > 0) {
        closingPromise = undefined;
        throw aggregateErrors(disconnectFailures, 'Integration context teardown failed');
      }
      closed = true;
    })();
    return closingPromise;
  };

  return {
    application,
    cleanup,
    applicationClient,
    cleanupClient,
    fixtureHarness,
    registerCreatedFixture: (args) => fixtureHarness.registerCreatedFixture(args),
    cleanupFixtures,
    close,
  };
};

module.exports = { createPostgresIntegrationContext, createIntegrationContextLifecycle };
