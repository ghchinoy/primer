/**
 * @jest-environment node
 */

jest.mock('@/app/lib/classAuth', () => ({
  canAccessExperience: jest.fn(),
  canManageClasses: jest.fn(),
  isClassInExperience: jest.fn(),
}));
jest.mock('@/app/lib/sessions/sessionOwnership', () => ({
  isSessionOwner: jest.fn(),
  sessionExists: jest.fn(),
}));
jest.mock('@/config/user-storage', () => ({
  hasMergedPermission: jest.fn(),
}));

import { canAccessExperience, canManageClasses, isClassInExperience } from '@/app/lib/classAuth';
import { isSessionOwner, sessionExists } from '@/app/lib/sessions/sessionOwnership';
import { hasMergedPermission } from '@/config/user-storage';
import { Permission } from '@/config/auth';
import {
  canPlayExperience,
  canRunAdminAgent,
  canUseSession,
  checkAdminAgentTarget,
  createExperienceAccessChecker,
  createSessionAccessChecker,
  isValidExperienceId,
} from '../socketAuthorization';

const mockCanAccess = canAccessExperience as jest.MockedFunction<typeof canAccessExperience>;
const mockCanManage = canManageClasses as jest.MockedFunction<typeof canManageClasses>;
const mockHasPermission = hasMergedPermission as jest.MockedFunction<typeof hasMergedPermission>;
const mockIsClassInExperience = isClassInExperience as jest.MockedFunction<typeof isClassInExperience>;
const mockIsSessionOwner = isSessionOwner as jest.MockedFunction<typeof isSessionOwner>;
const mockSessionExists = sessionExists as jest.MockedFunction<typeof sessionExists>;

const SESSION = 'sess_11111111-2222-3333-4444-555555555555';

beforeEach(() => {
  jest.resetAllMocks();
});

describe('isValidExperienceId', () => {
  it.each(['exp_123', 'my-experience', 'A1'])('accepts %s', (id) => {
    expect(isValidExperienceId(id)).toBe(true);
  });

  it.each([undefined, null, '', '../etc', 'a/b', 'a b', 123, {}])('rejects %p', (id) => {
    expect(isValidExperienceId(id)).toBe(false);
  });
});

describe('canPlayExperience', () => {
  it('uses the same rule as the play page (PLAY_EXPERIENCE, owner, or class member)', async () => {
    mockHasPermission.mockReturnValue(false);
    mockCanAccess.mockResolvedValue({ canAccess: true, reason: 'class' });

    await expect(canPlayExperience('student@example.edu', 'exp_1')).resolves.toBe(true);
    expect(mockHasPermission).toHaveBeenCalledWith('student@example.edu', Permission.PLAY_EXPERIENCE);
    expect(mockCanAccess).toHaveBeenCalledWith('exp_1', 'student@example.edu', false);
  });

  it('denies users without access', async () => {
    mockHasPermission.mockReturnValue(false);
    mockCanAccess.mockResolvedValue({ canAccess: false, reason: 'none' });
    await expect(canPlayExperience('outsider@gmail.com', 'exp_1')).resolves.toBe(false);
  });

  it('denies when there is no signed-in user, without touching storage', async () => {
    await expect(canPlayExperience(undefined, 'exp_1')).resolves.toBe(false);
    expect(mockCanAccess).not.toHaveBeenCalled();
  });

  it('denies malformed experience ids, without touching storage', async () => {
    await expect(canPlayExperience('admin@example.edu', '../../secrets')).resolves.toBe(false);
    expect(mockCanAccess).not.toHaveBeenCalled();
  });

  it('fails closed when the access check throws', async () => {
    mockHasPermission.mockReturnValue(false);
    mockCanAccess.mockRejectedValue(new Error('storage down'));
    await expect(canPlayExperience('student@example.edu', 'exp_1')).resolves.toBe(false);
  });
});

describe('canRunAdminAgent', () => {
  it('uses the same rule as the analytics API (canManageClasses)', async () => {
    mockCanManage.mockResolvedValue(true);
    await expect(canRunAdminAgent('educator@example.edu', 'exp_1')).resolves.toBe(true);
    expect(mockCanManage).toHaveBeenCalledWith('exp_1', 'educator@example.edu');
  });

  it('denies users who cannot manage classes', async () => {
    mockCanManage.mockResolvedValue(false);
    await expect(canRunAdminAgent('student@example.edu', 'exp_1')).resolves.toBe(false);
  });

  it('denies when there is no signed-in user or the id is malformed', async () => {
    await expect(canRunAdminAgent(undefined, 'exp_1')).resolves.toBe(false);
    await expect(canRunAdminAgent('admin@example.edu', 'a/b')).resolves.toBe(false);
    expect(mockCanManage).not.toHaveBeenCalled();
  });

  it('fails closed when the check throws', async () => {
    mockCanManage.mockRejectedValue(new Error('storage down'));
    await expect(canRunAdminAgent('admin@example.edu', 'exp_1')).resolves.toBe(false);
  });
});

describe('createExperienceAccessChecker', () => {
  it('caches successful checks for a few minutes', async () => {
    let time = 1_000_000;
    const check = jest.fn().mockResolvedValue(true);
    const canUse = createExperienceAccessChecker(() => 'student@example.edu', check, () => time);

    await expect(canUse('exp_1')).resolves.toBe(true);
    await expect(canUse('exp_1')).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(1);

    time += 6 * 60 * 1000; // past the cache window
    await expect(canUse('exp_1')).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('does not cache denials', async () => {
    const check = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const canUse = createExperienceAccessChecker(() => 'student@example.edu', check);

    await expect(canUse('exp_1')).resolves.toBe(false);
    await expect(canUse('exp_1')).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('checks each experience separately and passes the current user', async () => {
    const check = jest.fn(async (_email: string | undefined, id: unknown) => id === 'exp_allowed');
    const canUse = createExperienceAccessChecker(() => 'student@example.edu', check);

    await expect(canUse('exp_allowed')).resolves.toBe(true);
    await expect(canUse('exp_other')).resolves.toBe(false);
    expect(check).toHaveBeenCalledWith('student@example.edu', 'exp_other');
  });

  it('rejects malformed ids without calling the check', async () => {
    const check = jest.fn();
    const canUse = createExperienceAccessChecker(() => 'student@example.edu', check);
    await expect(canUse(undefined)).resolves.toBe(false);
    await expect(canUse('../x')).resolves.toBe(false);
    expect(check).not.toHaveBeenCalled();
  });
});

describe('canUseSession', () => {
  it('allows the session owner', async () => {
    mockIsSessionOwner.mockResolvedValue(true);
    await expect(canUseSession('alice@example.edu', 'exp_1', SESSION)).resolves.toBe(true);
    expect(mockIsSessionOwner).toHaveBeenCalledWith('exp_1', SESSION, 'alice@example.edu');
  });

  it('denies other users', async () => {
    mockIsSessionOwner.mockResolvedValue(false);
    await expect(canUseSession('bob@example.edu', 'exp_1', SESSION)).resolves.toBe(false);
  });

  it.each([
    ['no user', undefined, 'exp_1', SESSION],
    ['bad experience id', 'alice@example.edu', '../x', SESSION],
    ['placeholder session id', 'alice@example.edu', 'exp_1', 'current-session'],
    ['traversal session id', 'alice@example.edu', 'exp_1', 'sess_../../x'],
    ['missing session id', 'alice@example.edu', 'exp_1', undefined],
  ])('denies %s without reading storage', async (_label, email, exp, sess) => {
    await expect(canUseSession(email as any, exp, sess)).resolves.toBe(false);
    expect(mockIsSessionOwner).not.toHaveBeenCalled();
  });

  it('fails closed when the ownership check throws', async () => {
    mockIsSessionOwner.mockRejectedValue(new Error('disk'));
    await expect(canUseSession('alice@example.edu', 'exp_1', SESSION)).resolves.toBe(false);
  });
});

describe('checkAdminAgentTarget (agent.run)', () => {
  it('accepts a real session of the experience (student analytics)', async () => {
    mockSessionExists.mockResolvedValue(true);
    await expect(checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION })).resolves.toBeNull();
    expect(mockSessionExists).toHaveBeenCalledWith('exp_1', SESSION);
  });

  it('accepts a real session plus a classId of the experience', async () => {
    mockSessionExists.mockResolvedValue(true);
    mockIsClassInExperience.mockResolvedValue(true);
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION, classId: 'class-1' }),
    ).resolves.toBeNull();
    expect(mockIsClassInExperience).toHaveBeenCalledWith('exp_1', 'class-1');
  });

  it('accepts the synthetic class analytics session for a class of the experience', async () => {
    mockIsClassInExperience.mockResolvedValue(true);
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'class_analytics_class-1', classId: 'class-1' }),
    ).resolves.toBeNull();
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'class_analytics_class-1' }),
    ).resolves.toBeNull();
  });

  it('rejects a classId from another experience', async () => {
    mockSessionExists.mockResolvedValue(true);
    mockIsClassInExperience.mockResolvedValue(false);
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION, classId: 'class-of-exp-2' }),
    ).resolves.toBe('Class not found in this experience');
  });

  it.each(['../../config', 'a/b', 'x y'])('rejects a malformed classId %p without reading storage', async (classId) => {
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION, classId }),
    ).resolves.toBe('Invalid classId');
    expect(mockIsClassInExperience).not.toHaveBeenCalled();
  });

  it('rejects a synthetic session that names a different class than classId', async () => {
    mockIsClassInExperience.mockResolvedValue(true);
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'class_analytics_class-2', classId: 'class-1' }),
    ).resolves.toBe('sessionId does not match classId');
  });

  it('rejects a synthetic session for a class outside the experience', async () => {
    mockIsClassInExperience.mockResolvedValue(false);
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'class_analytics_class-of-exp-2' }),
    ).resolves.toBe('Class not found in this experience');
  });

  it('rejects a synthetic session with a traversal class id', async () => {
    await expect(
      checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'class_analytics_../../config' }),
    ).resolves.toBe('Invalid sessionId');
  });

  it('rejects sessions that are missing, malformed or from another experience', async () => {
    mockSessionExists.mockResolvedValue(false);
    await expect(checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION })).resolves.toBe(
      'Session not found in this experience',
    );
    await expect(checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: 'x' })).resolves.toBe(
      'Session not found in this experience',
    );
    await expect(checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: undefined })).resolves.toBe(
      'sessionId is required',
    );
  });

  it('fails closed when a storage check throws', async () => {
    mockSessionExists.mockRejectedValue(new Error('disk'));
    await expect(checkAdminAgentTarget({ experienceId: 'exp_1', sessionId: SESSION })).resolves.toBe(
      'Could not verify the agent target',
    );
  });
});

describe('createSessionAccessChecker', () => {
  it('caches by (experienceId, sessionId) pair, not by session alone', async () => {
    const check = jest.fn(async (_e: string | undefined, exp: unknown) => exp === 'exp_1');
    const canUse = createSessionAccessChecker(() => 'alice@example.edu', check);

    await expect(canUse('exp_1', SESSION)).resolves.toBe(true);
    await expect(canUse('exp_1', SESSION)).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(1);

    // Same session id under a different experience is checked separately.
    await expect(canUse('exp_2', SESSION)).resolves.toBe(false);
    expect(check).toHaveBeenCalledWith('alice@example.edu', 'exp_2', SESSION);
  });

  it('does not cache denials and expires approvals', async () => {
    let time = 0;
    const check = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const canUse = createSessionAccessChecker(() => 'alice@example.edu', check, () => time);

    await expect(canUse('exp_1', SESSION)).resolves.toBe(false);
    await expect(canUse('exp_1', SESSION)).resolves.toBe(true);
    time += 6 * 60 * 1000;
    await expect(canUse('exp_1', SESSION)).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed ids and the client placeholder without calling the check', async () => {
    const check = jest.fn();
    const canUse = createSessionAccessChecker(() => 'alice@example.edu', check);
    await expect(canUse('exp_1', 'current-session')).resolves.toBe(false);
    await expect(canUse('exp_1', undefined)).resolves.toBe(false);
    await expect(canUse(undefined, SESSION)).resolves.toBe(false);
    expect(check).not.toHaveBeenCalled();
  });
});
