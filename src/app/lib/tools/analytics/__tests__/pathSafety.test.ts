/**
 * @jest-environment node
 *
 * The analytics tools take classId / sessionId / filePath / subPath from model
 * tool calls (and classId also from the client's agent.run event). The storage
 * layer only keeps paths inside the storage root, which also holds other
 * experiences and config/users.json (user roles). These tests make sure
 * every analytics tool stays inside {experienceId}/{class_data|session_data}/{id}/.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { StorageServiceFactory } from '@/app/lib/storage/StorageServiceFactory';
import {
  analyticsStoragePath,
  batchReadSessionFiles,
  listClassSessions,
  listSessionFiles,
  readClassData,
  readSessionFile,
  writeClassData,
  writeSessionFile,
} from '../index';

const EXP = 'exp_a';
const OTHER_EXP = 'exp_b';
const SESSION = 'sess_11111111-2222-3333-4444-555555555555';
const CLASS = 'class-abc123';
const USERS_JSON = JSON.stringify({ users: { 'student@example.edu': { roles: ['PLAYER'] } } });

let storageRoot: string;
let originalStorageRoot: string | undefined;
const context = { experienceId: EXP, sessionId: SESSION } as any;

beforeAll(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'analytics-path-safety-'));
  originalStorageRoot = process.env.STORAGE_ROOT_PATH;
  process.env.STORAGE_ROOT_PATH = storageRoot;
  (StorageServiceFactory as any).instance = undefined;
});

beforeEach(async () => {
  await fs.rm(storageRoot, { recursive: true, force: true });
  await fs.mkdir(path.join(storageRoot, 'config'), { recursive: true });
  await fs.writeFile(path.join(storageRoot, 'config', 'users.json'), USERS_JSON);
  await fs.mkdir(path.join(storageRoot, OTHER_EXP), { recursive: true });
  await fs.writeFile(path.join(storageRoot, OTHER_EXP, 'experience.json'), '{"name":"B"}');
  await fs.mkdir(path.join(storageRoot, EXP, 'session_data', SESSION), { recursive: true });
  await fs.writeFile(path.join(storageRoot, EXP, 'session_data', SESSION, 'transcript.md'), 'hello');
  await fs.mkdir(path.join(storageRoot, EXP, 'class_data', CLASS), { recursive: true });
  await fs.writeFile(path.join(storageRoot, EXP, 'class_data', CLASS, 'class_report.md'), 'report');
});

afterAll(async () => {
  (StorageServiceFactory as any).instance = undefined;
  if (originalStorageRoot === undefined) delete process.env.STORAGE_ROOT_PATH;
  else process.env.STORAGE_ROOT_PATH = originalStorageRoot;
  await fs.rm(storageRoot, { recursive: true, force: true });
});

async function expectProtectedFilesUnchanged() {
  await expect(fs.readFile(path.join(storageRoot, 'config', 'users.json'), 'utf8')).resolves.toBe(USERS_JSON);
  await expect(fs.readFile(path.join(storageRoot, OTHER_EXP, 'experience.json'), 'utf8')).resolves.toBe('{"name":"B"}');
}

describe('analyticsStoragePath', () => {
  it('builds paths for normal ids and relative paths', () => {
    expect(analyticsStoragePath(EXP, 'class_data', CLASS, 'class_report.md')).toBe(
      path.join(EXP, 'class_data', CLASS, 'class_report.md'),
    );
    expect(analyticsStoragePath(EXP, 'session_data', SESSION, 'analytics/student_report.md')).toBe(
      path.join(EXP, 'session_data', SESSION, 'analytics/student_report.md'),
    );
    expect(analyticsStoragePath(EXP, 'session_data', SESSION)).toBe(path.join(EXP, 'session_data', SESSION));
  });

  it.each([
    ['classId traversal', () => analyticsStoragePath(EXP, 'class_data', '../../config', 'users.json')],
    ['classId with slash', () => analyticsStoragePath(EXP, 'class_data', 'a/b', 'x.md')],
    ['sessionId traversal', () => analyticsStoragePath(EXP, 'session_data', '../../exp_b', 'experience.json')],
    ['filePath traversal', () => analyticsStoragePath(EXP, 'class_data', CLASS, '../../../config/users.json')],
    ['backslash traversal', () => analyticsStoragePath(EXP, 'class_data', CLASS, '..\\..\\..\\config\\users.json')],
    ['absolute filePath', () => analyticsStoragePath(EXP, 'class_data', CLASS, '/etc/passwd')],
    ['null byte', () => analyticsStoragePath(EXP, 'class_data', CLASS, 'a\0b')],
    ['bad experienceId', () => analyticsStoragePath('../x', 'class_data', CLASS, 'a.md')],
    ['empty filePath', () => analyticsStoragePath(EXP, 'class_data', CLASS, '')],
  ])('rejects %s', (_label, build) => {
    expect(build).toThrow();
  });
});

describe('analytics tools reject traversal', () => {
  it('writeClassData cannot overwrite config/users.json via classId', async () => {
    const result = await writeClassData(
      { classId: '../../config', filePath: 'users.json', content: '{"users":{"attacker@x":{"roles":["ADMIN"]}}}' },
      context,
    );
    expect(result.status).toBe('error');
    await expectProtectedFilesUnchanged();
  });

  it('writeClassData cannot overwrite config/users.json via filePath', async () => {
    const result = await writeClassData(
      { classId: CLASS, filePath: '../../../config/users.json', content: 'pwned' },
      context,
    );
    expect(result.status).toBe('error');
    await expectProtectedFilesUnchanged();
  });

  it('writeClassData rejects a traversal classId that came from context (agent.run)', async () => {
    const result = await writeClassData(
      { filePath: 'users.json', content: 'pwned' },
      { ...context, classId: '../../config' },
    );
    expect(result.status).toBe('error');
    await expectProtectedFilesUnchanged();
  });

  it('writeSessionFile cannot write into another experience', async () => {
    const viaSession = await writeSessionFile(
      { sessionId: `../../${OTHER_EXP}`, filePath: 'experience.json', content: 'pwned' },
      context,
    );
    const viaPath = await writeSessionFile(
      { sessionId: SESSION, filePath: `../../../${OTHER_EXP}/experience.json`, content: 'pwned' },
      context,
    );
    expect(viaSession.status).toBe('error');
    expect(viaPath.status).toBe('error');
    await expectProtectedFilesUnchanged();
  });

  it('read tools cannot read outside their folder', async () => {
    const results = await Promise.all([
      readClassData({ classId: '../../config', filePath: 'users.json' }, context),
      readClassData({ classId: CLASS, filePath: '../../../config/users.json' }, context),
      readSessionFile({ sessionId: SESSION, filePath: '../../../config/users.json' }, context),
      listSessionFiles({ sessionId: SESSION, subPath: '../../..' }, context),
      listSessionFiles({ sessionId: '../..' }, context),
      listClassSessions({ classId: '../../config' }, context),
    ]);
    for (const r of results) {
      expect(r.status).toBe('error');
      expect(JSON.stringify(r.data)).not.toContain('attacker');
      expect(JSON.stringify(r.data)).not.toContain('PLAYER');
    }
  });

  it('batchReadSessionFiles rejects a traversal filePath and traversal session ids', async () => {
    const badPath = await batchReadSessionFiles(
      { sessionIds: [SESSION], filePath: '../../../config/users.json' },
      context,
    );
    expect(badPath.status).toBe('error');

    const badSession = await batchReadSessionFiles(
      { sessionIds: ['../../config', SESSION], filePath: 'transcript.md' },
      context,
    );
    expect(badSession.status).toBe('success');
    const results = (badSession.data as any).results;
    expect(results['../../config'].error).toBeTruthy();
    expect(results[SESSION]).toEqual({ content: 'hello' });
  });
});

describe('analytics tools still work for normal paths', () => {
  it('reads and writes class and session data', async () => {
    await expect(readClassData({ classId: CLASS, filePath: 'class_report.md' }, context)).resolves.toMatchObject({
      status: 'success',
      data: { content: 'report' },
    });
    await expect(
      writeClassData({ classId: CLASS, filePath: 'class_report.md', content: 'new report' }, context),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(
      fs.readFile(path.join(storageRoot, EXP, 'class_data', CLASS, 'class_report.md'), 'utf8'),
    ).resolves.toBe('new report');

    await expect(readSessionFile({ sessionId: SESSION, filePath: 'transcript.md' }, context)).resolves.toMatchObject({
      status: 'success',
      data: { content: 'hello' },
    });
    await expect(
      writeSessionFile({ sessionId: SESSION, filePath: 'analytics/student_report.md', content: 'r' }, context),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(listSessionFiles({ sessionId: SESSION }, context)).resolves.toMatchObject({ status: 'success' });
  });

  it('uses the synthetic class_analytics_ session id to resolve the class', async () => {
    await expect(
      writeClassData(
        { filePath: 'class_report.md', content: 'from synthetic' },
        { experienceId: EXP, sessionId: `class_analytics_${CLASS}` } as any,
      ),
    ).resolves.toMatchObject({ status: 'success' });
  });
});
