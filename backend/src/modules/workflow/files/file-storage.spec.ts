import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  fileStorageFrom,
  LocalFileStorage,
  S3FileStorage,
  UnavailableFileStorage,
} from './file-storage';

describe('workflow file storage', () => {
  it('TC-WF-440 a bucket means S3; no bucket means a directory, except in a deployed environment', () => {
    expect(fileStorageFrom({ WORKFLOW_FILES_BUCKET: 'b', NODE_ENV: 'production' })).toBeInstanceOf(
      S3FileStorage,
    );
    expect(fileStorageFrom({ NODE_ENV: 'development' })).toBeInstanceOf(LocalFileStorage);
    expect(fileStorageFrom({ NODE_ENV: 'production' })).toBeInstanceOf(UnavailableFileStorage);
    expect(fileStorageFrom({ NODE_ENV: 'staging' })).toBeInstanceOf(UnavailableFileStorage);
  });

  it('TC-WF-441 without storage an upload is a 503 with a code of its own', async () => {
    await expect(new UnavailableFileStorage().put()).rejects.toMatchObject({
      response: { errorCode: 'WORKFLOW_FILE_STORAGE_UNAVAILABLE' },
    });
  });

  it('TC-WF-442 the directory gives back what was put and does not overwrite a key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dbs-files-spec-'));
    try {
      const storage = new LocalFileStorage(root);
      await storage.put('a/one', Buffer.from('một'));
      expect((await storage.get('a/one')).toString()).toBe('một');
      await expect(storage.put('a/one', Buffer.from('hai'))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('TC-WF-443 S3 puts and gets the object under the bucket and key', async () => {
    const sent: unknown[] = [];
    const client = {
      send: (command: unknown) => {
        sent.push(command);
        return Promise.resolve({
          Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([1, 2])) },
        });
      },
    };
    const storage = new S3FileStorage('bucket-1', client as never);
    await storage.put('k', Buffer.from([9]), 'application/pdf');
    expect([...(await storage.get('k'))]).toEqual([1, 2]);
    expect(sent[0]).toBeInstanceOf(PutObjectCommand);
    expect((sent[0] as PutObjectCommand).input).toMatchObject({
      Bucket: 'bucket-1',
      Key: 'k',
      ContentType: 'application/pdf',
    });
    expect(sent[1]).toBeInstanceOf(GetObjectCommand);
    expect((sent[1] as GetObjectCommand).input).toEqual({ Bucket: 'bucket-1', Key: 'k' });
  });
});
