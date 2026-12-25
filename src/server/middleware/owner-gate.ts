/**
 * Once an owner is configured (`CODEBUDDY_OWNER_USER_ID`), the server is
 * closed to every other signed-in user, except for the entries listed here,
 * each with its reason. A route or a message type added elsewhere is closed
 * until it is listed; `tests/server/owner-gate-inventory.test.ts` reads what
 * the server really mounts and fails on any entry it does not know.
 *
 * `scopes` entries are for machines that hold one of these scopes; no default user token does.
 */
import { Router, type Request, type RequestHandler } from 'express';
import { isHostOwner } from './resource-access.js';

export const OWNER_ONLY = 'This part of the server is reserved for its owner.';

type Principal = Parameters<typeof isHostOwner>[0];

interface OpenEntry {
  /** Reason to leave it open. */
  why: string;
  scopes?: readonly string[];
}

interface OpenRoute extends OpenEntry {
  path: string;
  /** `all`: the path and what is under it. Otherwise this exact path, with this method. */
  method: 'all' | 'get' | 'post';
}

const FLEET: readonly string[] = ['fleet:listen', 'peer:invoke'];
const OWN_DATA = 'each user has a store of their own';

/** Routes mounted after authentication (`src/server/index.ts`). */
export const OPEN_ROUTES: readonly OpenRoute[] = [
  { method: 'get', path: '/', why: 'name and version of the server' },
  { method: 'get', path: '/api/docs', why: 'public description of the API' },
  { method: 'get', path: '/api/csrf-token', why: 'needed to change the user’s own data' },
  { method: 'get', path: '/api/a2a/.well-known/agent.json', why: 'public agent card' },
  { method: 'all', path: '/api/memory', why: OWN_DATA },
  { method: 'all', path: '/api/lessons', why: OWN_DATA },
  { method: 'all', path: '/api/sessions', why: 'each user sees their sessions and those shared with them' },
  { method: 'get', path: '/api/fleet/status', scopes: FLEET, why: 'connection counts, for a fleet machine' },
  { method: 'get', path: '/api/fleet/describe', scopes: FLEET, why: 'description of this peer, for a fleet machine' },
  { method: 'get', path: '/api/cognition/snapshot', scopes: ['cognition:read'], why: 'a machine of the cognitive bus, filtered by its clearance' },
];

/** Routes of the mobile application, which checks its tokens itself (`src/server/mobile/index.ts`). */
export const OPEN_MOBILE_ROUTES: readonly OpenRoute[] = [
  { method: 'get', path: '/', why: 'page of the application' },
  { method: 'get', path: '/manifest.webmanifest', why: 'file of the application' },
  { method: 'get', path: '/sw.js', why: 'file of the application' },
  { method: 'all', path: '/assets', why: 'files of the application' },
  { method: 'all', path: '/lisa-3d', why: 'files of the application' },
  { method: 'get', path: '/health', why: 'health check' },
  { method: 'get', path: '/pairing-qr', why: 'fixed placeholder' },
  { method: 'get', path: '/status', why: 'reduced to the display options of the application' },
  { method: 'get', path: '/history', why: 'the user’s own conversation with the companion' },
  { method: 'get', path: '/link-preview', why: 'title of a public page' },
  { method: 'all', path: '/push', why: 'the user’s own notifications' },
  { method: 'get', path: '/sessions', why: 'the user’s own sessions and those shared' },
  { method: 'get', path: '/sessions/:id', why: 'the user’s own sessions and those shared' },
  { method: 'get', path: '/sessions/:id/presence', why: 'the user’s own sessions and those shared' },
  { method: 'post', path: '/sessions/:id/grant', why: 'share a session of the user’s own' },
];

const RENDERER: readonly string[] = ['avatar:read', 'avatar:write'];
const COGNITION: readonly string[] = ['cognition:read', 'cognition:write', 'cognition:admin'];
const RENDERER_WHY = 'a program that draws the avatar, on its own scope';
const COGNITION_WHY = 'a machine of the cognitive bus, filtered by its clearance';
const ROOMS_WHY = 'a fleet machine; the room checks a signed key';

/** Message types received on `/ws`. */
export const OPEN_MESSAGES: Readonly<Record<string, OpenEntry>> = {
  authenticate: { why: 'needed to say who is speaking' },
  ping: { why: 'keeps the connection open' },
  status: { why: 'state of the user’s own connection' },
  stop: { why: 'stops the user’s own turn' },
  chat: { why: 'the companion, without the owner’s data; the handler checks the agent' },
  'session.attach': { why: 'the user’s own sessions and those shared' },
  'session.detach': { why: 'the user’s own sessions and those shared' },
  'bmp.location.update': { why: 'the user’s own position' },
  'bmp.location.stop': { why: 'the user’s own position' },
  'peer:request': { why: 'the fleet, on the peer:invoke scope; the refusal carries the request id' },
  'fleet.rooms.hello': { scopes: FLEET, why: ROOMS_WHY },
  'fleet.rooms.auth': { scopes: FLEET, why: ROOMS_WHY },
  'fleet.rooms.publish': { scopes: FLEET, why: ROOMS_WHY },
  'fleet.rooms.subscribe': { scopes: FLEET, why: ROOMS_WHY },
  'fleet.rooms.close': { scopes: FLEET, why: ROOMS_WHY },
  'avatar.sync': { scopes: RENDERER, why: RENDERER_WHY },
  'avatar.status': { scopes: RENDERER, why: RENDERER_WHY },
  'avatar.renderer.hello': { scopes: RENDERER, why: RENDERER_WHY },
  'avatar.renderer.status': { scopes: RENDERER, why: RENDERER_WHY },
  'cognition.publish': { scopes: COGNITION, why: COGNITION_WHY },
  'cognition.subscribe': { scopes: COGNITION, why: COGNITION_WHY },
  'cognition.cancel': { scopes: COGNITION, why: COGNITION_WHY },
  'cognition.context.acquire': { scopes: COGNITION, why: COGNITION_WHY },
  'cognition.context.commit': { scopes: COGNITION, why: COGNITION_WHY },
  'cognition.context.release': { scopes: COGNITION, why: COGNITION_WHY },
};

/** Messages that the server sends on its own to several connections. The rest, confirmations included, is the owner's. */
const OPEN_BROADCASTS = /^(?:session_presence|session_message|avatar:event|fleet:.+)$/;

function isOpenTo(user: Principal, entry: OpenEntry | undefined): boolean {
  if (isHostOwner(user)) return true;
  if (!entry) return false;
  return !entry.scopes || entry.scopes.some((scope) => user.scopes?.includes(scope));
}

/** Whether this user may send this type of message on `/ws`. */
export function mayUseMessage(user: Principal, type: string): boolean {
  return isOpenTo(user, Object.hasOwn(OPEN_MESSAGES, type) ? OPEN_MESSAGES[type] : undefined);
}

/** Whether this user may receive this type of broadcast on `/ws`. Nobody known (no scopes) receives none. */
export function mayReceiveBroadcast(user: Principal, type: string): boolean {
  return isHostOwner(user) || (user.scopes !== undefined && OPEN_BROADCASTS.test(type));
}

/**
 * The gate, to mount before the routes it protects. It is a router, so that
 * the listed paths are compared exactly as Express compares the routes.
 * Without a user (`principalOf` returns undefined), a closed entry asks for a
 * token, and an open one leaves the question to the route.
 */
export function ownerGate(
  entries: readonly OpenRoute[],
  principalOf: (req: Request) => Principal | undefined,
): Router {
  const gate = Router();
  const pass = (entry?: OpenEntry): RequestHandler => (req, _res, next) => {
    const user = principalOf(req);
    next((user ? isOpenTo(user, entry) : entry || isHostOwner({})) ? 'router' : undefined);
  };
  gate.use(pass());
  for (const entry of entries) gate[entry.method === 'all' ? 'use' : entry.method](entry.path, pass(entry));
  gate.use((req, res) => {
    if (principalOf(req)) res.status(403).json({ code: 'FORBIDDEN', message: OWNER_ONLY, status: 403 });
    else res.status(401).json({ code: 'UNAUTHORIZED', message: 'Authentication required', status: 401 });
  });
  return gate;
}
