/**
 * The only module that reaches a private member of a shipped DSH service.
 *
 * Every adapter below was verified against DSH 0.4.0-rc.2 and 0.4.1-alpha.1 sources; the
 * public alternative that was checked first is named on each one. Everything
 * else in this plugin calls these functions, so the private surface is one
 * auditable list instead of calls scattered through the deletion flow.
 *
 * When an upgrade removes or renames one of these members the adapter throws a
 * named error instead of silently doing nothing, so a broken upgrade fails the
 * delete (and leaves accounting untouched) rather than corrupting state.
 */

/** Fail with the adapter, private member, and DSH release the code expects. */
function unsupported(service, member, memberKind) {
	throw new Error(
		`archive-manager: ${service} no longer exposes the ${memberKind} "${member}"; `
		+ "this plugin was verified against DSH 0.4.0-rc.2 and 0.4.1-alpha.1 and refuses to continue"
	);
}

/**
 * Run one operation inside the workspace registry's write queue.
 *
 * Public alternative: none. `WorkspaceRegistry` exposes no generic queue hook;
 * archive/pin/create/delete each enqueue privately, and this plugin must
 * serialize a deletion against them.
 * @param registry - the mounted workspace registry.
 * @param operation - the operation to serialize.
 * @returns the operation's result.
 */
export function enqueueRegistryOperation(registry, operation) {
	if (typeof registry.enqueueOperation !== "function") {
		throw unsupported("WorkspaceRegistry", "enqueueOperation", "private method");
	}
	return registry.enqueueOperation(operation);
}

/**
 * Read the registry-global state (archive set, pin set, workspace order).
 *
 * Public alternative: the `archivedSessionIds` and `pinnedSessionIds` getters
 * read the same state, but no public method writes both sets in one durable
 * write, and the inherited public archive/unarchive/pin/unpin methods enqueue,
 * which would deadlock inside {@link enqueueRegistryOperation}.
 * @param registry - the mounted workspace registry.
 * @returns the current in-memory state snapshot.
 */
export function workspaceState(registry) {
	if (typeof registry.requireState !== "function") {
		throw unsupported("WorkspaceRegistry", "requireState", "private method");
	}
	return registry.requireState();
}

/**
 * Replace the registry-global state durably and refresh the in-memory snapshot.
 *
 * Public alternative: none (see {@link workspaceState}).
 * @param registry - the mounted workspace registry.
 * @param state - the complete next state.
 * @returns resolution after the domain write lands.
 */
export function setWorkspaceState(registry, state) {
	if (typeof registry.setState !== "function") {
		throw unsupported("WorkspaceRegistry", "setState", "private method");
	}
	return registry.setState(state);
}

/**
 * Rebuild the session header index from stored headers.
 *
 * The index is what makes an identity "known" to the inherited archive, pin,
 * and attach paths, so after the stored session is gone the deleted id must
 * leave it. Public alternative: none — the index map has no public write path,
 * and the listing itself is public (`sessionPersistence.list()`).
 * @param registry - the mounted workspace registry.
 * @returns resolution after the rebuilt index is in place.
 */
export async function rebuildSessionHeaderIndex(registry) {
	const persistence = registry.ctx.get("sessionPersistence");
	if (persistence === undefined) return;
	const snapshots = await persistence.list();
	if (typeof registry.replaceHeaderIndex !== "function") {
		throw unsupported("WorkspaceRegistry", "replaceHeaderIndex", "private method");
	}
	await registry.replaceHeaderIndex(snapshots.map((snapshot) => snapshot.header));
}

/**
 * Flush and detach one live session from the session store.
 *
 * Public alternative: none. `SessionStore.enter(session)` returns the detach
 * disposer, but the store never hands that disposer to a third party, and the
 * public `SessionStore` interface (dsh-session/src/store.ts) has no
 * detach-by-session call. `Session` (dsh-session/src/session.ts) has no
 * dispose/close member either. The private pair below is the store's own
 * detach path: `liveEntryFor()` returns the exact live entry, and
 * `detachEntered(entry)` removes it and emits `session/disposed`, which the
 * shipped session-controller relays to the browser as `api-session/removed`.
 * @param ctx - the registry context.
 * @param session - the live session to detach.
 * @returns resolution after the detached entry emitted its disposal.
 */
export async function detachLiveSession(ctx, session) {
	const sessions = ctx.get("sessions");
	if (sessions === undefined) throw unsupported("SessionStore", "sessions", "service");
	await sessions.flush(session);
	if (typeof sessions.liveEntryFor !== "function") {
		throw unsupported("SessionStore", "liveEntryFor", "private method");
	}
	if (typeof sessions.detachEntered !== "function") {
		throw unsupported("SessionStore", "detachEntered", "private method");
	}
	sessions.detachEntered(sessions.liveEntryFor(session));
}

/**
 * Resolve the mounted SQLite persistence store, or undefined for any other
 * backend.
 *
 * Public alternative: none. `SessionPersistence` has no backend-identity
 * member; `stat()` deliberately reports no location for SQLite, and there is
 * no public delete. The backend keeps its `SqliteStore` in a private field
 * `sqlite` whose public `path` names the database file, so the probe is that
 * shape rather than a class name.
 * @param persistence - the mounted session persistence service.
 * @returns the SQLite store object (only `path` is read by this plugin).
 */
export function sqliteStoreOf(persistence) {
	const store = persistence?.sqlite;
	if (store === undefined || store === null || typeof store.path !== "string") return undefined;
	return store;
}
