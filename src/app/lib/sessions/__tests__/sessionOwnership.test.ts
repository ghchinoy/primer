/**
 * @jest-environment node
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { StorageServiceFactory } from '@/app/lib/storage/StorageServiceFactory';
import { isSessionOwner, readSessionOwnerEmail, sessionExists } from '../sessionOwnership';
import { isClassInExperience } from '@/app/lib/classAuth';

const EXP = 'exp_a';
const SESSION = 'sess_11111111-2222-3333-4444-555555555555';
const NO_OWNER = 'sess_99999999-0000-0000-0000-000000000000';

let storageRoot: string;
let originalStorageRoot: string | undefined;

beforeAll(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'session-ownership-'));
  originalStorageRoot = process.env.STORAGE_ROOT_PATH;
  process.env.STORAGE_ROOT_PATH = storageRoot;
  (StorageServiceFactory as any).instance = undefined;

  const write = async (rel: string, data: unknown) => {
    const full = path.join(storageRoot, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, JSON.stringify(data));
  };
  await write(`${EXP}/session_data/${SESSION}/session.json`, { sessionId: SESSION, userEmail: 'Alice@Example.edu' });
  await write(`${EXP}/session_data/${NO_OWNER}/session.json`, { sessionId: NO_OWNER });
  await write(`${EXP}/classes.json`, {
    lastModified: '2026-12-01T00:00:00Z',
    classes: [
      { id: 'class-active', isActive: true, members: [] },
      { id: 'class-archived', isActive: false, members: [] },
    ],
  });
  await write('exp_b/classes.json', { classes: [{ id: 'class-in-b', isActive: true, members: [] }] });
});

afterAll(async () => {
  (StorageServiceFactory as any).instance = undefined;
  if (originalStorageRoot === undefined) delete process.env.STORAGE_ROOT_PATH;
  else process.env.STORAGE_ROOT_PATH = originalStorageRoot;
  await fs.rm(storageRoot, { recursive: true, force: true });
});

describe('readSessionOwnerEmail', () => {
  it('returns the recorded owner', async () => {
    await expect(readSessionOwnerEmail(EXP, SESSION)).resolves.toBe('Alice@Example.edu');
  });

  it('returns null for missing sessions, sessions without an owner, and malformed ids', async () => {
    await expect(readSessionOwnerEmail(EXP, 'sess_does-not-exist')).resolves.toBeNull();
    await expect(readSessionOwnerEmail('exp_b', SESSION)).resolves.toBeNull();
    await expect(readSessionOwnerEmail(EXP, NO_OWNER)).resolves.toBeNull();
    await expect(readSessionOwnerEmail(EXP, '../../config')).resolves.toBeNull();
    await expect(readSessionOwnerEmail('../x', SESSION)).resolves.toBeNull();
    await expect(readSessionOwnerEmail(EXP, 'current-session')).resolves.toBeNull();
  });
});

describe('isSessionOwner', () => {
  it('accepts the owner, case-insensitively', async () => {
    await expect(isSessionOwner(EXP, SESSION, 'alice@example.edu')).resolves.toBe(true);
  });

  it('rejects other users, missing users and sessions without an owner', async () => {
    await expect(isSessionOwner(EXP, SESSION, 'bob@example.edu')).resolves.toBe(false);
    await expect(isSessionOwner(EXP, SESSION, undefined)).resolves.toBe(false);
    await expect(isSessionOwner(EXP, NO_OWNER, 'alice@example.edu')).resolves.toBe(false);
  });

  it('rejects the right session id under the wrong experience', async () => {
    await expect(isSessionOwner('exp_b', SESSION, 'alice@example.edu')).resolves.toBe(false);
  });
});

describe('sessionExists', () => {
  it('is true only for a real session row in that experience', async () => {
    await expect(sessionExists(EXP, SESSION)).resolves.toBe(true);
    await expect(sessionExists('exp_b', SESSION)).resolves.toBe(false);
    await expect(sessionExists(EXP, 'sess_missing')).resolves.toBe(false);
    await expect(sessionExists(EXP, '../..')).resolves.toBe(false);
  });
});

describe('isClassInExperience', () => {
  it('finds active and inactive classes of the experience', async () => {
    await expect(isClassInExperience(EXP, 'class-active')).resolves.toBe(true);
    await expect(isClassInExperience(EXP, 'class-archived')).resolves.toBe(true);
  });

  it('rejects classes of other experiences and unknown classes', async () => {
    await expect(isClassInExperience(EXP, 'class-in-b')).resolves.toBe(false);
    await expect(isClassInExperience(EXP, 'class-missing')).resolves.toBe(false);
    await expect(isClassInExperience(EXP, '')).resolves.toBe(false);
    await expect(isClassInExperience('exp_no_classes', 'class-active')).resolves.toBe(false);
  });
});
