/**
 * Sessions Routes
 *
 * Handles session management API endpoints.
 */

import { Router, Request, Response } from 'express';
import { requireScope, asyncHandler, ApiServerError, validateRequired } from '../middleware/index.js';
import type { Session } from '../../persistence/session-store.js';
import { canAccessResumeSession, guestView, ownsResumeSession } from '../mobile/resume-sessions.js';
import { resolveServerAgentConfig } from '../agent-adapter.js';
import type { SessionInfo, SessionListResponse } from '../types.js';

// Session interface for server routes
interface SessionData {
  id: string;
  name: string;
  description?: string;
  createdAt: Date | string;
  lastAccessedAt?: Date | string;
  updatedAt?: Date | string;
  messages?: Array<{
    role?: string;
    type?: string;
    content: string;
    timestamp?: string;
    metadata?: unknown;
  }>;
  tokenCount?: number;
  model?: string;
  metadata?: Record<string, unknown>;
}

interface SessionStoreAPI {
  listSessions(): Promise<SessionData[]>;
  searchSessions?(query: string): Promise<SessionData[]>;
  loadSession(id: string): Promise<SessionData | null>;
  createSession(name?: string, model?: string): Promise<SessionData>;
  saveSession(session: SessionData): Promise<void>;
  updateSession?(id: string, data: Record<string, unknown>): Promise<SessionData>;
  deleteSession(id: string): Promise<void>;
  addMessage?(id: string, message: Record<string, unknown>): Promise<void>;
  cloneSession?(id: string, newName?: string, metadata?: Record<string, unknown>): Promise<SessionData | null>;
  saveCopy(session: SessionData & { workingDirectory: string }, parentSessionId: string): Promise<SessionData>;
  branchSession?(id: string, atMessageIndex: number, newName?: string, metadata?: Record<string, unknown>): Promise<SessionData | null>;
}

// Lazy load the session store
let sessionStoreInstance: SessionStoreAPI | null = null;
async function getSessionStore(): Promise<SessionStoreAPI> {
  if (!sessionStoreInstance) {
    const { SessionStore } = await import('../../persistence/session-store.js');
    sessionStoreInstance = new SessionStore() as unknown as SessionStoreAPI;
  }
  return sessionStoreInstance!;
}

const router = Router();

// Scope checks authorize an operation; ownership separately authorizes its data.
router.use((req, _res, next) => {
  if (typeof req.auth?.userId !== 'string' || !req.auth.userId.trim()) {
    next(ApiServerError.unauthorized('Session access requires an authenticated subject'));
    return;
  }
  next();
});

function canAccessSession(req: Request, session: SessionData): boolean {
  return canAccessResumeSession(session, req.auth?.userId);
}

/** The session as this user may read it: whole for its owner, its redacted turns for a guest. */
function readableBy(req: Request, session: SessionData): SessionData {
  return ownsResumeSession(session, req.auth?.userId) ? session : guestView(session as unknown as Session);
}

/** A session shared with someone is theirs to read, not to change: their own copy is (`/:id/fork`). */
function requireSessionOwner(req: Request, session: SessionData): void {
  if (!ownsResumeSession(session, req.auth?.userId)) {
    throw ApiServerError.forbidden('Only the owner of this session can change it. Fork it to work on a copy.');
  }
}

// Helper to extract string param (Express params can be string | string[])
function getStringParam(param: string | string[] | undefined): string {
  return (Array.isArray(param) ? param[0] : param) || '';
}

function getSessionTimestamp(session: SessionData, field: 'created' | 'updated'): Date | string {
  if (field === 'created') {
    return session.createdAt;
  }

  return session.updatedAt || session.lastAccessedAt || session.createdAt;
}

function getParentSessionId(session: SessionData): string | undefined {
  const metadata = session.metadata || {};
  const parent = metadata.parentSessionId || metadata.branchedFrom || metadata.clonedFrom || metadata.forkedFrom;
  return typeof parent === 'string' ? parent : undefined;
}

/**
 * GET /api/sessions
 * List all sessions
 */
router.get(
  '/',
  requireScope('sessions'),
  asyncHandler(async (req: Request, res: Response) => {
    const store = await getSessionStore();
    const { limit = 50, offset = 0, search } = req.query;

    // Validate pagination parameters
    const parsedLimit = Number(limit);
    const parsedOffset = Number(offset);

    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
      throw ApiServerError.badRequest('Limit must be an integer between 1 and 1000');
    }
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
      throw ApiServerError.badRequest('Offset must be a non-negative integer');
    }

    // Validate search parameter if provided
    if (search !== undefined && search !== null && typeof search !== 'string') {
      throw ApiServerError.badRequest('Search must be a string');
    }
    if (typeof search === 'string' && search.length > 500) {
      throw ApiServerError.badRequest('Search query must not exceed 500 characters');
    }

    const listed = (await store.listSessions()).filter((session) => canAccessSession(req, session));
    let sessions = listed;
    if (search && typeof search === 'string' && store.searchSessions) {
      // The content search reads everything, so it only answers an owner. A guest searches what they can read.
      const wanted = search.trim().toLowerCase();
      const isOwn = (session: SessionData) => ownsResumeSession(session, req.auth?.userId);
      sessions = [
        ...(await store.searchSessions(search)).filter(isOwn),
        ...listed.filter((session) => !isOwn(session)).map((session) => readableBy(req, session))
          .filter((view) => [view.id, view.name, ...(view.messages ?? []).map(({ content }) => content)]
            .some((text) => text.toLowerCase().includes(wanted))),
      ];
    }

    // Apply search filter if provided and the store has no content search.
    if (search && typeof search === 'string' && !store.searchSessions) {
      const searchLower = search.toLowerCase();
      sessions = sessions.map((s) => readableBy(req, s)).filter((s) =>
        s.name?.toLowerCase().includes(searchLower) ||
        s.description?.toLowerCase().includes(searchLower) ||
        s.id?.toLowerCase().includes(searchLower)
      );
    }

    // Apply pagination
    const total = sessions.length;
    const paginatedSessions = sessions.slice(
      parsedOffset,
      parsedOffset + parsedLimit
    );

    const sessionInfos: SessionInfo[] = paginatedSessions.map((session) => readableBy(req, session)).map((s: SessionData) => {
      const metadata = s.metadata || {};
      const origin =
        metadata.handoffSource === 'cowork' || metadata.origin === 'cowork' || s.id.startsWith('cowork-')
          ? 'cowork'
          : metadata.surface === 'mobile' || metadata.origin === 'mobile' || metadata.lastSurface === 'mobile'
            ? 'mobile'
            : 'cli';
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        createdAt: getSessionTimestamp(s, 'created'),
        updatedAt: getSessionTimestamp(s, 'updated'),
        messageCount: s.messages?.length || 0,
        tokenCount: s.tokenCount || 0,
        model: s.model,
        parentSessionId: getParentSessionId(s),
        origin,
      };
    });

    const response: SessionListResponse = {
      sessions: sessionInfos,
      total,
      limit: parsedLimit,
      offset: parsedOffset,
    };

    res.json(response);
  })
);

/**
 * GET /api/sessions/latest
 * Get the most recent session
 * NOTE: Must be registered before /:id to avoid route shadowing
 */
router.get(
  '/latest',
  requireScope('sessions'),
  asyncHandler(async (req: Request, res: Response) => {
    const store = await getSessionStore();
    const sessions = (await store.listSessions()).filter((session) => canAccessSession(req, session));

    if (sessions.length === 0) {
      throw ApiServerError.notFound('No sessions found');
    }

    // Sort by updatedAt or createdAt
    const sorted = sessions.sort((a: SessionData, b: SessionData) => {
      const dateA = new Date(a.updatedAt || a.createdAt).getTime();
      const dateB = new Date(b.updatedAt || b.createdAt).getTime();
      return dateB - dateA;
    });

    if (!sorted[0]) {
      throw ApiServerError.notFound('No sessions found');
    }
    const latest = readableBy(req, sorted[0]);

    res.json({
      id: latest.id,
      name: latest.name,
      description: latest.description,
      createdAt: latest.createdAt,
      updatedAt: getSessionTimestamp(latest, 'updated'),
      messageCount: latest.messages?.length || 0,
      parentSessionId: getParentSessionId(latest),
    });
  })
);

/**
 * GET /api/sessions/:id
 * Get session details
 */
router.get(
  '/:id',
  requireScope('sessions'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const store = await getSessionStore();

    const stored = await store.loadSession(id);
    if (!stored || !canAccessSession(req, stored)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    const session = readableBy(req, stored);
    res.json({
      id: session.id,
      name: session.name,
      description: session.description,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      model: session.model,
      messages: session.messages,
      messageCount: session.messages?.length || 0,
      tokenCount: session.tokenCount || 0,
      parentSessionId: getParentSessionId(session),
      metadata: session.metadata,
    });
  })
);

/**
 * POST /api/sessions
 * Create a new session
 */
router.post(
  '/',
  requireScope('sessions:write'),
  asyncHandler(async (req: Request, res: Response) => {
    const store = await getSessionStore();
    const { name, description, model, metadata } = req.body;

    // Validate optional fields
    if (name !== undefined && name !== null) {
      if (typeof name !== 'string') {
        throw ApiServerError.badRequest('Session name must be a string');
      }
      if (name.length > 200) {
        throw ApiServerError.badRequest('Session name must not exceed 200 characters');
      }
    }
    if (description !== undefined && description !== null) {
      if (typeof description !== 'string') {
        throw ApiServerError.badRequest('Session description must be a string');
      }
      if (description.length > 2000) {
        throw ApiServerError.badRequest('Session description must not exceed 2000 characters');
      }
    }
    if (model !== undefined && model !== null) {
      if (typeof model !== 'string' || model.trim().length === 0) {
        throw ApiServerError.badRequest('Model must be a non-empty string if provided');
      }
    }
    if (metadata !== undefined && metadata !== null) {
      if (typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw ApiServerError.badRequest('Metadata must be an object if provided');
      }
    }

    const session = await store.createSession(
      name || `Session ${Date.now()}`,
      model || resolveServerAgentConfig().model,
    );
    session.description = description;
    session.metadata = { ...metadata, ownerUserId: req.auth!.userId };
    await store.saveSession(session);

    res.status(201).json({
      id: session.id,
      name: session.name,
      description: session.description,
      createdAt: session.createdAt,
      model: session.model,
    });
  })
);

/**
 * PUT /api/sessions/:id
 * Update session metadata
 */
router.put(
  '/:id',
  requireScope('sessions:write'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    requireSessionOwner(req, session);

    const { name, description, metadata } = req.body;
    const updatedMetadata = metadata ? {
      ...metadata,
      ownerUserId: session.metadata?.ownerUserId,
      authorizedUserIds: session.metadata?.authorizedUserIds,
    } : session.metadata;

    if (store.updateSession) {
      const updated = await store.updateSession(id, {
        name: name ?? session.name,
        description: description ?? session.description,
        metadata: updatedMetadata,
      });

      res.json({
        id: updated.id,
        name: updated.name,
        description: updated.description,
        updatedAt: getSessionTimestamp(updated, 'updated'),
      });
      return;
    }

    session.name = name ?? session.name;
    session.description = description ?? session.description;
    session.metadata = updatedMetadata;
    await store.saveSession(session);

    res.json({
      id: session.id,
      name: session.name,
      description: session.description,
      updatedAt: getSessionTimestamp(session, 'updated'),
    });
  })
);

/**
 * DELETE /api/sessions/:id
 * Delete a session
 */
router.delete(
  '/:id',
  requireScope('sessions:write'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    requireSessionOwner(req, session);
    await store.deleteSession(id);

    res.status(204).send();
  })
);

/**
 * GET /api/sessions/:id/messages
 * Get messages for a session
 */
router.get(
  '/:id/messages',
  requireScope('sessions'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const limitNum = Math.min(Math.max(parseInt(String(req.query.limit ?? '100'), 10) || 100, 1), 500);
    const offsetNum = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    const messages = readableBy(req, session).messages || [];
    const total = messages.length;
    const paginatedMessages = messages.slice(offsetNum, offsetNum + limitNum);

    res.json({
      messages: paginatedMessages,
      total,
      limit: limitNum,
      offset: offsetNum,
    });
  })
);

/**
 * POST /api/sessions/:id/messages
 * Add a message to a session
 */
router.post(
  '/:id/messages',
  requireScope('sessions:write'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    requireSessionOwner(req, session);
    validateRequired(req.body, ['role', 'content']);
    const { role, content, metadata } = req.body;

    if (!['user', 'assistant', 'system'].includes(role)) {
      throw ApiServerError.badRequest('Role must be user, assistant, or system');
    }

    const message = {
      role,
      content,
      timestamp: new Date().toISOString(),
      metadata,
    };

    if (store.addMessage) {
      await store.addMessage(id, message);
    } else {
      session.messages = [
        ...(session.messages || []),
        { type: role, content, timestamp: message.timestamp, metadata },
      ];
      await store.saveSession(session);
    }

    res.status(201).json(message);
  })
);

/**
 * POST /api/sessions/:id/fork
 * Fork a session (create a copy)
 */
router.post(
  '/:id/fork',
  requireScope('sessions:write'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    const { name, description, fromMessage } = req.body;

    const readable = readableBy(req, session);
    const forkName = name || `${readable.name} (fork)`;
    // The copy belongs to whoever makes it, and is shared with nobody.
    const own = { ownerUserId: req.auth!.userId, authorizedUserIds: undefined };
    const isPartial = typeof fromMessage === 'number' && fromMessage >= 0;
    let forked: SessionData | null;
    if (readable !== session) {
      const messages = readable.messages ?? [];
      forked = await store.saveCopy({
        ...readable,
        name: forkName,
        workingDirectory: '',
        messages: isPartial ? messages.slice(0, fromMessage + 1) : messages,
        metadata: { ...readable.metadata, ...own, parentSessionId: id },
      }, id);
    } else if (isPartial && store.branchSession) {
      forked = await store.branchSession(id, fromMessage, forkName, own);
    } else {
      forked = store.cloneSession
        ? await store.cloneSession(id, forkName, own)
        : await store.createSession(forkName, session.model);
    }

    if (!forked) {
      throw ApiServerError.internal('Failed to fork session');
    }

    forked.description = description || `Forked from ${session.id}`;
    forked.metadata = {
      ...forked.metadata,
      ...own,
      forkedFrom: session.id,
      forkedAt: new Date().toISOString(),
    };
    await store.saveSession(forked);

    res.status(201).json({
      id: forked.id,
      name: forked.name,
      description: forked.description,
      createdAt: forked.createdAt,
      messageCount: forked.messages?.length || 0,
      forkedFrom: session.id,
      parentSessionId: getParentSessionId(forked),
    });
  })
);

/**
 * POST /api/sessions/:id/export
 * Export session data
 */
router.post(
  '/:id/export',
  requireScope('sessions'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = getStringParam(req.params.id);
    const { format = 'json' } = req.body;
    const store = await getSessionStore();

    const session = await store.loadSession(id);
    if (!session || !canAccessSession(req, session)) {
      throw ApiServerError.notFound(`Session '${id}'`);
    }

    const readable = readableBy(req, session);
    if (format === 'markdown') {
      // Export as markdown
      let markdown = `# ${readable.name || 'Session'}\n\n`;
      markdown += `**Created:** ${readable.createdAt}\n`;
      markdown += `**Model:** ${readable.model}\n\n`;
      markdown += `---\n\n`;

      for (const msg of readable.messages || []) {
        const speaker = msg.role ?? msg.type;
        const role = speaker === 'user' ? '**User**' : speaker === 'assistant' ? '**Assistant**' : '**System**';
        markdown += `${role}:\n\n${msg.content}\n\n---\n\n`;
      }

      res.setHeader('Content-Type', 'text/markdown');
      res.setHeader('Content-Disposition', `attachment; filename="${id}.md"`);
      res.send(markdown);
    } else {
      // Export as JSON
      res.setHeader('Content-Disposition', `attachment; filename="${id}.json"`);
      res.json(readable);
    }
  })
);

export default router;
