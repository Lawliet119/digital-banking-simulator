import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ServiceUnavailableException } from '@nestjs/common';
import { ErrorCode } from '@common/errors/error-code.enum';

export const FILE_STORAGE = Symbol('FILE_STORAGE');

/** Where the bytes of workflow attachments live. A key is written once and never removed. */
export interface FileStorage {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
}

/** A directory on this machine: development and tests. */
export class LocalFileStorage implements FileStorage {
  constructor(private readonly root: string) {}

  async put(key: string, bytes: Buffer): Promise<void> {
    const path = join(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }

  get(key: string): Promise<Buffer> {
    return readFile(join(this.root, key));
  }
}

export class S3FileStorage implements FileStorage {
  constructor(
    private readonly bucket: string,
    private readonly client: Pick<S3Client, 'send'>,
  ) {}

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const found = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!found.Body) throw new Error('Stored file has no body');
    return Buffer.from(await found.Body.transformToByteArray());
  }
}

/** A deployed environment without a bucket: a container's disk would lose the files, so nothing is taken. */
export class UnavailableFileStorage implements FileStorage {
  put(): Promise<void> {
    return Promise.reject(unavailable());
  }

  get(): Promise<Buffer> {
    return Promise.reject(unavailable());
  }
}

const unavailable = () =>
  new ServiceUnavailableException({
    errorCode: ErrorCode.WORKFLOW_FILE_STORAGE_UNAVAILABLE,
    message: 'File storage is not configured',
  });

/** S3 when `WORKFLOW_FILES_BUCKET` is set; otherwise a local directory, except in a deployed environment. */
export function fileStorageFrom(env: NodeJS.ProcessEnv): FileStorage {
  if (env.WORKFLOW_FILES_BUCKET) {
    return new S3FileStorage(
      env.WORKFLOW_FILES_BUCKET,
      new S3Client({ region: env.AWS_REGION || 'ap-southeast-2' }),
    );
  }
  if (['staging', 'production'].includes(env.NODE_ENV ?? '')) return new UnavailableFileStorage();
  return new LocalFileStorage(env.WORKFLOW_FILES_DIR || join(tmpdir(), 'dbs-workflow-files'));
}
