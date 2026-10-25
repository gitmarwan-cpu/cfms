'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const testUploadDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-upload-test-root-'));
process.env.CFMS_UPLOAD_DIR = testUploadDirectory;
const { validateUploadedFileSignatures } = require('../src/middlewares/upload');

const createTempFile = (contents) => {
  const filename = `upload-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  const filePath = path.join(testUploadDirectory, filename);
  fs.writeFileSync(filePath, contents);
  return { filePath, filename };
};

const removeTempFile = (filePath) => {
  fs.rmSync(filePath, { force: true });
};

afterAll(() => {
  fs.rmSync(testUploadDirectory, { recursive: true, force: true });
});

describe('uploaded file signature validation', () => {
  it('accepts a PNG whose content matches its declared MIME type', async () => {
    const { filePath, filename } = createTempFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const next = jest.fn();

    try {
      await validateUploadedFileSignatures({ files: [{ path: filePath, filename, mimetype: 'image/png' }] }, {}, next);
      expect(next).toHaveBeenCalledWith();
      expect(fs.existsSync(filePath)).toBe(true);
    } finally {
      removeTempFile(filePath);
    }
  });

  it('rejects content that does not match its declared MIME type and removes it', async () => {
    const { filePath, filename } = createTempFile(Buffer.from('not a png'));
    const next = jest.fn();

    try {
      await validateUploadedFileSignatures({ files: [{ path: filePath, filename, mimetype: 'image/png' }] }, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      removeTempFile(filePath);
    }
  });
});
