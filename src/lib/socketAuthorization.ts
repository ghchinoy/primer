/**
 * Authorization checks for Socket.IO events.
 *
 * These mirror the checks the equivalent pages and API routes already make,
 * so the socket path grants no more than the HTTP path:
 *
 * - Playing an experience (tool calls, agent delegation): the same rule as
 *   `/play/[id]` — PLAY_EXPERIENCE permission, experience owner, or a member
 *   of an active class for the experience (`canAccessExperience`).
 * - Running admin agents (`agent.run`, used by the analytics panel): the same
 *   rule as `/api/analytics/*` — permission to manage classes for the
 *   experience (`canManageClasses`). The session and class the run targets
 *   must also belong to that experience (`checkAdminAgentTarget`).
 * - Using a play session's data (notes, information, artifacts): the user
 *   must own the session (`canUseSession`), as the HTTP session routes do.
 *
 * The user email passed in must come from the authenticated handshake
 * (`socket.data.userEmail`), never from client-supplied event fields.
 */

import { Permission } from '@/config/auth';
import { hasMergedPermission } from '@/config/user-storage';
import { canAccessExperience, canManageClasses, isClassInExperience } from '@/app/lib/classAuth';
import { isSessionOwner, sessionExists } from '@/app/lib/sessions/sessionOwnership';
import { EXPERIENCE_ID_RE, SESSION_ID_RE } from '@/app/server-actions/_validation';
import { createModuleLogger } from '@/lib/logger';

const logger = createModuleLogger('socket-authz');

export function isValidExperienceId(experienceId: unknown): experienceId is string {
  return typeof experienceId === 'string' && EXPERIENCE_ID_RE.test(experienceId);
}

/** Whether the user may play (use tools / delegate agents in) an experience. */
export async function canPlayExperience(
  userEmail: string | undefined,
  experienceId: unknown,
): Promise<boolean> {
  if (!userEmail || !isValidExperienceId(experienceId)) return false;
  try {
    const hasPlayPermission = hasMergedPermission(userEmail, Permission.PLAY_EXPERIENCE);
    const result = await canAccessExperience(experienceId, userEmail, hasPlayPermission);
    return result.canAccess;
  } catch (err) {
    logger.error({ err, experienceId }, 'canPlayExperience check failed');
    return false;
  }
}

/** Whether the user may run admin/analytics agents for an experience. */
export async function canRunAdminAgent(
  userEmail: string | undefined,
  experienceId: unknown,
): Promise<boolean> {
  if (!userEmail || !isValidExperienceId(experienceId)) return false;
  try {
    return await canManageClasses(experienceId, userEmail);
  } catch (err) {
    logger.error({ err, experienceId }, 'canRunAdminAgent check failed');
    return false;
  }
}

/** Whether the user owns this play session in this experience. */
export async function canUseSession(
  userEmail: string | undefined,
  experienceId: unknown,
  sessionId: unknown,
): Promise<boolean> {
  if (!userEmail || !isValidExperienceId(experienceId)) return false;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return false;
  try {
    return await isSessionOwner(experienceId, sessionId, userEmail);
  } catch (err) {
    logger.error({ err, experienceId, sessionId }, 'canUseSession check failed');
    return false;
  }
}

export const CLASS_ANALYTICS_SESSION_PREFIX = 'class_analytics_';

/**
 * Validate the session and class an `agent.run` targets, after the caller has
 * passed `canRunAdminAgent` for `experienceId`. Returns an error message, or
 * null when the target is valid.
 *
 * - `classId`, if given, must be a class of this experience.
 * - `sessionId` must be either the synthetic class-analytics id
 *   (`class_analytics_<classId>`, for a class of this experience, matching
 *   `classId` if one is given) or a real session row in this experience.
 */
export async function checkAdminAgentTarget(params: {
  experienceId: string;
  sessionId: unknown;
  classId?: unknown;
}): Promise<string | null> {
  const { experienceId, sessionId, classId } = params;
  try {
    if (classId !== undefined && classId !== null && classId !== '') {
      if (typeof classId !== 'string' || !EXPERIENCE_ID_RE.test(classId)) {
        return 'Invalid classId';
      }
      if (!(await isClassInExperience(experienceId, classId))) {
        return 'Class not found in this experience';
      }
    }

    if (typeof sessionId !== 'string' || !sessionId) {
      return 'sessionId is required';
    }

    if (sessionId.startsWith(CLASS_ANALYTICS_SESSION_PREFIX)) {
      const sessionClassId = sessionId.slice(CLASS_ANALYTICS_SESSION_PREFIX.length);
      if (!EXPERIENCE_ID_RE.test(sessionClassId)) return 'Invalid sessionId';
      if (typeof classId === 'string' && classId && classId !== sessionClassId) {
        return 'sessionId does not match classId';
      }
      if (!(await isClassInExperience(experienceId, sessionClassId))) {
        return 'Class not found in this experience';
      }
      return null;
    }

    if (!SESSION_ID_RE.test(sessionId) || !(await sessionExists(experienceId, sessionId))) {
      return 'Session not found in this experience';
    }
    return null;
  } catch (err) {
    logger.error({ err, experienceId }, 'checkAdminAgentTarget failed');
    return 'Could not verify the agent target';
  }
}

const ACCESS_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Cache successful checks for a few minutes. Denials are never cached, so
 * revoked access takes effect quickly and transient errors aren't sticky.
 */
function createCachedAllow<A extends unknown[]>(
  keyOf: (...args: A) => string | null,
  check: (...args: A) => Promise<boolean>,
  now: () => number,
) {
  const allowedUntil = new Map<string, number>();
  return async (...args: A): Promise<boolean> => {
    const key = keyOf(...args);
    if (key === null) return false;
    const cached = allowedUntil.get(key);
    if (cached !== undefined && cached > now()) return true;

    const allowed = await check(...args);
    if (allowed) {
      allowedUntil.set(key, now() + ACCESS_CACHE_TTL_MS);
    } else {
      allowedUntil.delete(key);
    }
    return allowed;
  };
}

/**
 * Per-socket cache of successful play-access checks, so frequent tool calls
 * don't re-read class/experience files from storage every time. Only
 * successful checks are cached, and only for a few minutes, so revoked access
 * takes effect quickly.
 */
export function createExperienceAccessChecker(
  getUserEmail: () => string | undefined,
  check: typeof canPlayExperience = canPlayExperience,
  now: () => number = Date.now,
) {
  return createCachedAllow(
    (experienceId: unknown) => (isValidExperienceId(experienceId) ? experienceId : null),
    (experienceId: unknown) => check(getUserEmail(), experienceId),
    now,
  );
}

/**
 * Per-socket cache of successful session-ownership checks, keyed by the
 * (experienceId, sessionId) pair actually being used.
 */
export function createSessionAccessChecker(
  getUserEmail: () => string | undefined,
  check: typeof canUseSession = canUseSession,
  now: () => number = Date.now,
) {
  return createCachedAllow(
    (experienceId: unknown, sessionId: unknown) =>
      isValidExperienceId(experienceId) &&
      typeof sessionId === 'string' &&
      SESSION_ID_RE.test(sessionId)
        ? `${experienceId}\n${sessionId}`
        : null,
    (experienceId: unknown, sessionId: unknown) => check(getUserEmail(), experienceId, sessionId),
    now,
  );
}
