/**
 * Detached `Session` for plugin tests.
 *
 * `0.3.0-rc.1` removed `Session.create`. A session is `Session.fromData` over
 * array-backed session data, and `toolHistory()` throws unless the
 * `sessionData` state map has the store's registrations. One Cordis context
 * per process supplies that service; each call still gets its own data.
 */
import { Context } from "@deepseek-ai/cordis";
import { ArraySessionData } from "@deepseek-ai/dsh-session-data";
import { buildSessionHeader, checkSessionLog, SessionId } from "@deepseek-ai/dsh-session";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { PersistedSessionDataService } from "@deepseek-ai/dsh-session-data-persisted";
import { Session, SessionStore } from "@deepseek-ai/dsh-session-store";

const ctx = new Context();
await ctx.plugin(PersistedSessionDataService);
await ctx.plugin(SessionStore);

/**
 * `BasicCompactionEngine` registers an answered-route projection at construction.
 * The live host provides `sessionProjections`; a detached test context does not.
 */
export function provideAnsweredRouteProjection(target: Context): void {
  (target as unknown as { provide: (name: string, value: unknown) => void }).provide("sessionProjections", {
    register: () => Promise.resolve({ stateOf: () => undefined }),
  });
}

export function detachedSession(
  id: string,
  seed?: readonly SessionEvent[],
  meta?: { createdAt?: number; cwd?: string; isSeeded?: boolean },
): Session {
  const sessionId = SessionId(id);
  const header = buildSessionHeader(sessionId, {
    ...(meta?.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
    ...(meta?.cwd !== undefined ? { cwd: meta.cwd } : {}),
    ...(meta?.isSeeded !== undefined ? { isSeeded: meta.isSeeded } : {}),
  });
  const log = checkSessionLog(sessionId, header, seed, undefined, "snapshot");
  return Session.fromData(new ArraySessionData(log, ctx.sessionData), { mode: "create" });
}
