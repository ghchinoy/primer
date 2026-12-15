/**
 * Session ownership checks.
 *
 * Every play session row is created by `createFreshSessionRow`, which records
 * the signed-in user's email in
 * `storage/{experienceId}/session_data/{sessionId}/session.json`. These
 * helpers read that owner so callers (e.g. the Socket.IO server) can refuse
 * to act on a session the current user does not own.
 */

import fs from 'fs/promises';
import { getSessionMetadataFilePath } from '@/app/lib/file-utils';
import { EXPERIENCE_ID_RE, SESSION_ID_RE } from '@/app/server-actions/_validation';

function isValidPair(experienceId: unknown, sessionId: unknown): boolean {
  return (
    typeof experienceId === 'string' &&
    typeof sessionId === 'string' &&
    EXPERIENCE_ID_RE.test(experienceId) &&
    SESSION_ID_RE.test(sessionId)
  );
}

/** The owner email recorded for a session, or null if unknown/unreadable. */
export async function readSessionOwnerEmail(
  experienceId: unknown,
  sessionId: unknown,
): Promise<string | null> {
  if (!isValidPair(experienceId, sessionId)) return null;
  try {
    const metadataPath = await getSessionMetadataFilePath(
      experienceId as string,
      sessionId as string,
    );
    const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    return typeof metadata?.userEmail === 'string' && metadata.userEmail
      ? metadata.userEmail
      : null;
  } catch {
    return null;
  }
}

/** Whether `userEmail` owns the session (case-insensitive). */
export async function isSessionOwner(
  experienceId: unknown,
  sessionId: unknown,
  userEmail: string | undefined,
): Promise<boolean> {
  if (!userEmail) return false;
  const owner = await readSessionOwnerEmail(experienceId, sessionId);
  return owner !== null && owner.toLowerCase() === userEmail.toLowerCase();
}

/** Whether a real session row exists for this experience. */
export async function sessionExists(experienceId: unknown, sessionId: unknown): Promise<boolean> {
  if (!isValidPair(experienceId, sessionId)) return false;
  try {
    const metadataPath = await getSessionMetadataFilePath(
      experienceId as string,
      sessionId as string,
    );
    await fs.access(metadataPath);
    return true;
  } catch {
    return false;
  }
}
