'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  createPostgresIntegrationContext,
  createIntegrationContextLifecycle,
} = require('./postgresIntegrationSetup');

const application = { url: 'postgresql://cfms_app@127.0.0.1:5432/cfms_test' };
const cleanup = { url: 'postgresql://cfms_cleanup@127.0.0.1:5432/cfms_test' };

const createClient = () => ({
  $disconnect: jest.fn().mockResolvedValue(undefined),
});

const createHarness = (registered = []) => ({
  runId: 'run-test',
  getRegisteredFixtures: jest.fn(() => registered),
  cleanup: jest.fn().mockResolvedValue({ runId: 'run-test', deleted: [] }),
});

const isIdentifierCharacter = (value) => Boolean(value && /[A-Za-z0-9_$]/.test(value));

const skipWhitespace = (source, index) => {
  let cursor = index;
  while (/\s/.test(source[cursor] || '')) cursor += 1;
  return cursor;
};

const readStringLiteral = (source, index) => {
  const quote = source[index];
  if (quote !== '\'' && quote !== '"') return null;

  let value = '';
  for (let cursor = index + 1; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === '\\') {
      value += source[cursor + 1] || '';
      cursor += 1;
      continue;
    }
    if (character === quote) return { value, end: cursor + 1 };
    value += character;
  }
  return null;
};

const skipQuotedLiteral = (source, index) => {
  const quote = source[index];
  let cursor = index + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) return cursor + 1;
    cursor += 1;
  }
  return source.length;
};

const skipComment = (source, index) => {
  if (source[index + 1] === '/') {
    const newline = source.indexOf('\n', index + 2);
    return newline === -1 ? source.length : newline + 1;
  }
  const end = source.indexOf('*/', index + 2);
  return end === -1 ? source.length : end + 2;
};

const findFromSpecifier = (source, index) => {
  let cursor = index;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === ';') return null;
    if (character === '/' && (source[cursor + 1] === '/' || source[cursor + 1] === '*')) {
      cursor = skipComment(source, cursor);
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      cursor = skipQuotedLiteral(source, cursor);
      continue;
    }
    if (source.startsWith('from', cursor)
      && !isIdentifierCharacter(source[cursor - 1])
      && !isIdentifierCharacter(source[cursor + 4])) {
      return readStringLiteral(source, skipWhitespace(source, cursor + 4));
    }
    cursor += 1;
  }
  return null;
};

const findModuleSpecifiers = (source) => {
  const specifiers = [];
  let cursor = 0;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === '/' && (source[cursor + 1] === '/' || source[cursor + 1] === '*')) {
      cursor = skipComment(source, cursor);
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      cursor = skipQuotedLiteral(source, cursor);
      continue;
    }
    if (!/[A-Za-z_$]/.test(character)) {
      cursor += 1;
      continue;
    }

    const wordStart = cursor;
    while (isIdentifierCharacter(source[cursor])) cursor += 1;
    const word = source.slice(wordStart, cursor);
    if (word === 'require') {
      const openParenthesis = skipWhitespace(source, cursor);
      if (source[openParenthesis] !== '(') continue;
      const literal = readStringLiteral(source, skipWhitespace(source, openParenthesis + 1));
      if (literal) {
        specifiers.push(literal.value);
        cursor = literal.end;
      }
      continue;
    }
    if (word !== 'import') continue;

    const importStart = skipWhitespace(source, cursor);
    if (source[importStart] === '(') {
      const literal = readStringLiteral(source, skipWhitespace(source, importStart + 1));
      if (literal) {
        specifiers.push(literal.value);
        cursor = literal.end;
      }
      continue;
    }
    const sideEffectImport = readStringLiteral(source, importStart);
    if (sideEffectImport) {
      specifiers.push(sideEffectImport.value);
      cursor = sideEffectImport.end;
      continue;
    }
    const fromSpecifier = findFromSpecifier(source, importStart);
    if (fromSpecifier) {
      specifiers.push(fromSpecifier.value);
      cursor = fromSpecifier.end;
    }
  }
  return specifiers;
};

const normalizeModulePath = (value) => path
  .normalize(value)
  .replace(/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i, '')
  .toLowerCase();

const resolvesTo = (filePath, specifier, targetPath) => {
  if (!specifier.startsWith('.')) return false;
  return normalizeModulePath(path.resolve(path.dirname(filePath), specifier))
    === normalizeModulePath(targetPath);
};

const hasSharedSetupPrismaBypass = (filePath, source) => {
  const specifiers = findModuleSpecifiers(source);
  const setupPath = path.resolve(__dirname, 'setup');
  const prismaClientPath = path.resolve(__dirname, '../src/prisma/client');
  return specifiers.some((specifier) => resolvesTo(filePath, specifier, setupPath))
    && specifiers.some((specifier) => resolvesTo(filePath, specifier, prismaClientPath));
};

const collectTestFiles = (directory) => fs.readdirSync(directory, { withFileTypes: true })
  .flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectTestFiles(entryPath);
    return /\.test\.[cm]?[jt]sx?$/i.test(entry.name) ? [entryPath] : [];
  });

describe('PostgreSQL integration context lifecycle', () => {
  it('does not permit shared-setup test files to import the raw Prisma client', () => {
    const bypasses = collectTestFiles(__dirname)
      .filter((filePath) => path.resolve(filePath) !== path.resolve(__filename))
      .filter((filePath) => hasSharedSetupPrismaBypass(filePath, fs.readFileSync(filePath, 'utf8')))
      .map((filePath) => path.relative(__dirname, filePath));

    expect(bypasses).toEqual([]);
  });

  it('detects direct Prisma imports across supported syntax and resolved relative paths', () => {
    const directSamples = [
      {
        filePath: path.join(__dirname, 'single-quoted.test.js'),
        source: "require('./setup'); const prisma = require('../src/prisma/client');",
      },
      {
        filePath: path.join(__dirname, 'double-quoted.test.js'),
        source: 'require("./setup.js"); const prisma = require("../src/prisma/client.ts");',
      },
      {
        filePath: path.join(__dirname, 'esm.test.js'),
        source: "import './setup'; import prisma from '../src/prisma/client.js';",
      },
      {
        filePath: path.join(__dirname, 'nested', 'esm.test.ts'),
        source: "import '../setup'; import { default as prisma } from '../../src/prisma/client.ts';",
      },
    ];

    for (const sample of directSamples) {
      expect(hasSharedSetupPrismaBypass(sample.filePath, sample.source)).toBe(true);
    }

    const commentsAndStringsOnly = [
      "// require('./setup'); require('../src/prisma/client')",
      "/* import prisma from '../src/prisma/client'; */",
      'const text = "require(\\\'../src/prisma/client\\\')";',
    ].join('\n');
    expect(hasSharedSetupPrismaBypass(path.join(__dirname, 'comments.test.js'), commentsAndStringsOnly)).toBe(false);
  });

  it('validates identities before constructing either Prisma client', async () => {
    const events = [];
    const validate = jest.fn(() => {
      events.push('validate');
      return { application, cleanup };
    });
    const createApplicationClient = jest.fn(() => {
      events.push('application-client');
      return createClient();
    });
    const createCleanupClient = jest.fn(() => {
      events.push('cleanup-client');
      return createClient();
    });

    await createPostgresIntegrationContext({
      validate,
      createApplicationClient,
      createCleanupClient,
      createHarness: () => createHarness(),
    });

    expect(events).toEqual(['validate', 'application-client', 'cleanup-client']);
  });

  it('does not construct clients when identity validation fails', async () => {
    const createApplicationClient = jest.fn();
    const createCleanupClient = jest.fn();

    await expect(createPostgresIntegrationContext({
      validate: () => {
        throw new Error('invalid test identity');
      },
      createApplicationClient,
      createCleanupClient,
      createHarness: jest.fn(),
    })).rejects.toThrow('invalid test identity');

    expect(createApplicationClient).not.toHaveBeenCalled();
    expect(createCleanupClient).not.toHaveBeenCalled();
  });

  it('disconnects an already-created client when harness construction fails', async () => {
    const applicationClient = createClient();
    const cleanupClient = createClient();

    await expect(createPostgresIntegrationContext({
      validate: () => ({ application, cleanup }),
      createApplicationClient: () => applicationClient,
      createCleanupClient: () => cleanupClient,
      createHarness: () => {
        throw new Error('harness construction failed');
      },
    })).rejects.toThrow('harness construction failed');

    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(1);
  });

  it('preserves cleanup-client construction and application disconnect failures', async () => {
    const applicationClient = createClient();
    const disconnectError = new Error('application disconnect failed');
    applicationClient.$disconnect.mockRejectedValue(disconnectError);

    const constructionErrorPromise = createPostgresIntegrationContext({
      validate: () => ({ application, cleanup }),
      createApplicationClient: () => applicationClient,
      createCleanupClient: () => {
        throw new Error('cleanup client construction failed');
      },
      createHarness: jest.fn(),
    });

    const constructionError = await constructionErrorPromise.catch((error) => error);
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(constructionError).toMatchObject({
      cause: expect.objectContaining({ message: 'cleanup client construction failed' }),
      errors: expect.arrayContaining([
        expect.objectContaining({ message: 'cleanup client construction failed' }),
        expect.objectContaining({ cause: disconnectError, clientLabel: 'application' }),
      ]),
    });
  });

  it('waits for application disconnect completion before rejecting cleanup construction', async () => {
    let resolveDisconnect;
    const applicationClient = createClient();
    applicationClient.$disconnect.mockImplementation(() => new Promise((resolve) => {
      resolveDisconnect = resolve;
    }));

    const constructionPromise = createPostgresIntegrationContext({
      validate: () => ({ application, cleanup }),
      createApplicationClient: () => applicationClient,
      createCleanupClient: () => {
        throw new Error('cleanup client construction failed');
      },
      createHarness: jest.fn(),
    });
    let settled = false;
    const observed = constructionPromise.catch((error) => {
      settled = true;
      return error;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    resolveDisconnect();
    const error = await observed;
    expect(settled).toBe(true);
    expect(error).toHaveProperty('message', 'cleanup client construction failed');
  });

  it('attempts every disconnect after harness construction fails and preserves all errors', async () => {
    const applicationClient = createClient();
    const cleanupClient = createClient();
    const applicationDisconnectError = new Error('application disconnect failed');
    const cleanupDisconnectError = new Error('cleanup disconnect failed');
    applicationClient.$disconnect.mockRejectedValue(applicationDisconnectError);
    cleanupClient.$disconnect.mockRejectedValue(cleanupDisconnectError);

    const constructionErrorPromise = createPostgresIntegrationContext({
      validate: () => ({ application, cleanup }),
      createApplicationClient: () => applicationClient,
      createCleanupClient: () => cleanupClient,
      createHarness: () => {
        throw new Error('harness construction failed');
      },
    });

    const constructionError = await constructionErrorPromise.catch((error) => error);
    expect(constructionError).toMatchObject({
      cause: expect.objectContaining({ message: 'harness construction failed' }),
      errors: expect.arrayContaining([
        expect.objectContaining({ message: 'harness construction failed' }),
        expect.objectContaining({ cause: applicationDisconnectError, clientLabel: 'application' }),
        expect.objectContaining({ cause: cleanupDisconnectError, clientLabel: 'cleanup' }),
      ]),
    });
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(1);
  });

  it('waits for both disconnect attempts before rejecting harness construction', async () => {
    let resolveApplicationDisconnect;
    let resolveCleanupDisconnect;
    const applicationClient = createClient();
    const cleanupClient = createClient();
    applicationClient.$disconnect.mockImplementation(() => new Promise((resolve) => {
      resolveApplicationDisconnect = resolve;
    }));
    cleanupClient.$disconnect.mockImplementation(() => new Promise((resolve) => {
      resolveCleanupDisconnect = resolve;
    }));

    const constructionPromise = createPostgresIntegrationContext({
      validate: () => ({ application, cleanup }),
      createApplicationClient: () => applicationClient,
      createCleanupClient: () => cleanupClient,
      createHarness: () => {
        throw new Error('harness construction failed');
      },
    });
    let settled = false;
    const observed = constructionPromise.catch((error) => {
      settled = true;
      return error;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    resolveApplicationDisconnect();
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    resolveCleanupDisconnect();
    const error = await observed;
    expect(settled).toBe(true);
    expect(error).toHaveProperty('message', 'harness construction failed');
  });

  it('propagates cleanup failure and permits a later retry', async () => {
    const applicationClient = createClient();
    const cleanupClient = createClient();
    const harness = createHarness([{ model: 'complaints', id: 'fixture-1' }]);
    harness.cleanup
      .mockRejectedValueOnce(new Error('scoped cleanup failed'))
      .mockResolvedValueOnce({ runId: harness.runId, deleted: ['fixture-1'] });

    const context = createIntegrationContextLifecycle({
      application,
      cleanup,
      applicationClient,
      cleanupClient,
      fixtureHarness: harness,
    });

    await expect(context.close()).rejects.toThrow('scoped cleanup failed');
    expect(applicationClient.$disconnect).not.toHaveBeenCalled();
    expect(cleanupClient.$disconnect).not.toHaveBeenCalled();

    await expect(context.close()).resolves.toBeUndefined();
    expect(harness.cleanup).toHaveBeenCalledTimes(2);
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(1);
  });

  it('preserves disconnect failures and does not report the context closed', async () => {
    const applicationClient = createClient();
    const cleanupClient = createClient();
    const applicationDisconnectError = new Error('application disconnect failed');
    const cleanupDisconnectError = new Error('cleanup disconnect failed');
    applicationClient.$disconnect.mockRejectedValue(applicationDisconnectError);
    cleanupClient.$disconnect.mockRejectedValue(cleanupDisconnectError);

    const context = createIntegrationContextLifecycle({
      application,
      cleanup,
      applicationClient,
      cleanupClient,
      fixtureHarness: createHarness(),
    });

    await expect(context.close()).rejects.toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({ cause: applicationDisconnectError, clientLabel: 'application' }),
        expect.objectContaining({ cause: cleanupDisconnectError, clientLabel: 'cleanup' }),
      ]),
    });
    await expect(context.close()).rejects.toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({ cause: applicationDisconnectError, clientLabel: 'application' }),
        expect.objectContaining({ cause: cleanupDisconnectError, clientLabel: 'cleanup' }),
      ]),
    });
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(2);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(2);
  });

  it('closes only once after successful scoped cleanup', async () => {
    const applicationClient = createClient();
    const cleanupClient = createClient();
    const harness = createHarness([{ model: 'complaints', id: 'fixture-1' }]);
    const context = createIntegrationContextLifecycle({
      application,
      cleanup,
      applicationClient,
      cleanupClient,
      fixtureHarness: harness,
    });

    await context.close();
    await context.close();

    expect(harness.cleanup).toHaveBeenCalledTimes(1);
    expect(applicationClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(cleanupClient.$disconnect).toHaveBeenCalledTimes(1);
  });
});
