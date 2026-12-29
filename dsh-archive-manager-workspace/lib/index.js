import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
	WorkspaceRegistry,
	WorkspaceUnknownSessionError
} from "@deepseek-ai/dsh-workspace";
import { bindTypertRemote, Remote } from "@deepseek-ai/dsh-typert-protocol";
import { sessionDir } from "@deepseek-ai/dsh-spill-local";
import {
	detachLiveSession,
	enqueueRegistryOperation,
	rebuildSessionHeaderIndex,
	setWorkspaceState,
	workspaceState
} from "./adapters.js";
import { deleteSqliteSession } from "./sqlite.js";
//#region lib/types/index.js
/**
 * dsh-archive-manager host half: permanent session deletion.
 *
 * `ArchiveWorkspaceRegistry` extends the shipped `WorkspaceRegistry` (service
 * name `workspaceRegistry`, one domain open, every accounting invariant
 * inherited unchanged) and adds ONE durable operation:
 *
 * - `deleteSession(sessionId)`: PERMANENT deletion, no trace left on disk.
 *   When the persistence backend reports `capabilities().delete` (JSONL),
 *   this class flushes and detaches the deletion set's live Sessions and then
 *   delegates the durable removal to the shipped `WorkspaceRegistry.deleteSession`.
 *   DSH owns session-stop dispatch, write reservations, descendant collection,
 *   workspace accounting, and the `workspace/session-deleted` announcement; this
 *   class adds the projection-cache row deletion, spill cleanup, and the cold
 *   Session removal relay. The steps below are the SQLite fallback path, used
 *   when DSH refuses deletion for that backend:
 *   1. accept the id as known (live, stored, or still named by accounting);
 *   2. if live: flush buffered events to disk, then detach the session from
 *      the sessions store (`session/disposed` is emitted, so the browser
 *      receives `host/session-removed` and greys the composer);
 *   3. wait for the projection cache's dispose write-behind (`whenIdle`) so
 *      the final cache row is durable BEFORE it is deleted;
 *   4. remove the persisted session data: the transcript directory for the
 *      JSONL backend, or the session's rows, routing record, cold archives,
 *      and per-session directories for the SQLite backend;
 *   5. rebuild the header index from storage, so the deleted identity stops
 *      being "known" to the inherited archive/pin/attach paths — before any
 *      accounting write, so a storage fault here is still retryable;
 *   6. remove the id from the registry-global archive and pin sets (durable
 *      state write);
 *   7. remove the id from every workspace record through the workspace's own
 *      public `detachSession`, so the entity snapshot is refreshed too;
 *   8. delete the projection-cache row (`sessionProjectionCache.delete`);
 *   9. best-effort (failures only warn): cascade-delete SUBAGENT child
 *      sessions of the deleted session (`header.origin === "subagent"` ONLY;
 *      a fork branch carries `parentSession` too but is an independent user
 *      session and is never cascade-deleted) and clear its spill data.
 *
 * Core steps throw on failure and every step is idempotent and re-runnable, so
 * a retry heals: pending persistence data is gone, and only the accounting
 * write remains. A retry of a fully deleted session is still reported as an
 * unknown session, matching the shipped `WorkspaceUnknownSessionError`
 * contract the browser already handles; the SQLite row removal itself, which
 * is what a crash can interrupt between commit and accounting, is a no-op on
 * the second call. Cascade and spill cleanup are best-effort by design.
 *
 * DSH ships archive/unarchive, the archived-row filter, pinning, and the
 * workspace activity gate itself, so this fork deliberately adds none of them:
 * `archiveSession` / `unarchiveSession` / `pinSession` / `unpinSession` are
 * inherited from the shipped class and behave exactly as the official rows
 * expect. Permanent deletion is the one capability the shipped registry still
 * lacks.
 *
 * Only `./adapters.js` reaches a private member of the shipped services; every
 * step above otherwise uses public API (`sessions.flush`,
 * `workspace.detachSession`, `storageDomain.get`, `sessionPersistence.stat`).
 *
 * The method is also exported as a Typert Remote endpoint
 * (`workspaceRegistry/deleteSession`) through the service's `typertRemote`
 * binding plus a `Remote` marker: the browser reaches it through the standard
 * typert gateway path, keeping the legacy `/api/workspace.*` gateway untouched.
 *
 * The default export is a Service subclass (same shape as the shipped
 * `@deepseek-ai/dsh-workspace` package), so the profile patch can substitute
 * this package for the `workspace` row with no other wiring change.
 */
function markRemoteMethod(instance, method) {
	// Simulate the TS decorator pipeline `@Remote(method)` for one method:
	// `Remote` returns a standard method decorator; we hand it a decorator
	// context whose addInitializer runs immediately with `this` = instance.
	const context = {
		private: false,
		static: false,
		name: method,
		addInitializer(fn) {
			fn.call(instance);
		}
	};
	Remote(method)(void 0, context);
}
/**
 * Whether a persistence failure reports an absent session. Matched by name so
 * a second installed copy of the persistence package still classifies
 * correctly.
 * @param error - rejected value from the persistence service.
 * @returns whether the session does not exist.
 */
function isMissingSessionError(error) {
	return error !== null && typeof error === "object" && error.name === "SessionPersistenceNotFoundError";
}
var ArchiveWorkspaceRegistry = class extends WorkspaceRegistry {
	/** The shipped requirements plus the cache whose row deletion must be durable. */
	static inject = [
		"storageDomain",
		"sessionPersistence",
		"sessionProjectionCache"
	];
	constructor(ctx, config) {
		super(ctx, config);
		this.typertRemote = bindTypertRemote(this, this.name);
		markRemoteMethod(this, "deleteSession");
	}
	/**
	* Permanently delete one session and every trace of it (persisted log,
	* workspace accounting, archive and pin markers, projection-cache row).
	* @param sessionId - the session to delete.
	* @returns `{ deleted: true }` after durability.
	* @throws {@link WorkspaceUnknownSessionError} when no live session, stored
	* session, or accounting trace names it.
	*/
	async deleteSession(sessionId) {
		// DSH 0.4.1-alpha.1 ships permanent deletion in WorkspaceRegistry. Use it
		// whenever the persistence backend supports deletion (JSONL), so stop
		// notifications, write reservations, descendant collection, and the
		// `workspace/session-deleted` announcement stay owned by DSH. The
		// archive manager only adds the cleanups DSH does not perform: the
		// projection-cache row, session-scoped spill data, and the browser
		// removal frame for cold sessions.
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence?.capabilities?.().delete === true) return this.deleteWithShippedRegistry(sessionId);
		return this.deleteWithLegacyPath(sessionId);
	}
	/**
	* Delete through the shipped registry, then clean up plugin-owned state.
	* Live Sessions in the deletion set are flushed and detached first: their
	* write handles would otherwise block the shipped delete's write
	* reservations. The temporary disposal listener filters the removal relay
	* so a live disposal and its relay appear exactly once.
	* @param sessionId - the root Session to delete.
	* @returns `{ deleted: true }` after cleanup.
	*/
	async deleteWithShippedRegistry(sessionId) {
		const disposed = new Set();
		const off = this.ctx.on("session/disposed", (session) => {
			disposed.add(session.id);
		});
		let deletedIds;
		try {
			const ids = await this.collectDeletionIds(sessionId);
			const sessions = this.ctx.get("sessions");
			for (const id of ids) {
				const live = sessions?.get(id);
				if (live !== void 0) await detachLiveSession(this.ctx, live);
			}
			deletedIds = await super.deleteSession(sessionId);
		} finally {
			off();
		}
		await this.afterDelete(deletedIds, disposed);
		return { deleted: true };
	}
	/**
	* Delete through the plugin's own SQLite path, which DSH's shipped
	* registry refuses because that backend reports `capabilities().delete`
	* false. Stop notifications are dispatched first so live work is stopped
	* before the plugin force-detaches and removes stored sessions.
	* @param sessionId - the root Session to delete.
	* @returns `{ deleted: true }` after cleanup.
	*/
	async deleteWithLegacyPath(sessionId) {
		return enqueueRegistryOperation(this, async () => {
			try {
				const ids = await this.collectDeletionIds(sessionId);
				await this.ctx.parallel("workspace/session-stop", { sessionIds: ids });
			} catch (error) {
				this.ctx.logger.warn(`archive-manager: stopping the deletion set for session "${sessionId}" failed: ${String(error)}`);
			}
			return this.deleteSessionCore(sessionId);
		});
	}
	/**
	* Collect the root and its subagent and side-conversation descendants,
	* matching the shipped registry's deletion set.
	* @param rootId - the root Session id.
	* @returns the deletion set, root first.
	*/
	async collectDeletionIds(rootId) {
		const headers = new Map();
		const sessions = this.ctx.get("sessions");
		for (const session of sessions?.list() ?? []) headers.set(session.header.id, session.header);
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence !== void 0) for (const record of await persistence.list()) {
			const header = record?.header ?? record;
			if (header?.id !== void 0) headers.set(header.id, header);
		}
		const children = new Map();
		for (const header of headers.values()) {
			if (header.parentSession === void 0) continue;
			if (header.origin !== "subagent" && header.origin !== "side") continue;
			const siblings = children.get(header.parentSession);
			if (siblings === void 0) children.set(header.parentSession, [header.id]);
			else if (!siblings.includes(header.id)) siblings.push(header.id);
		}
		const collected = [rootId];
		const seen = new Set(collected);
		for (let index = 0; index < collected.length; index += 1) {
			for (const child of children.get(collected[index]) ?? []) {
				if (seen.has(child)) continue;
				seen.add(child);
				collected.push(child);
			}
		}
		return collected;
	}
	/**
	* Clean up state the shipped deletion does not own and relay removal for
	* the deleted Sessions that had no live disposal.
	* @param ids - the ids the shipped registry deleted, root first.
	* @param disposed - ids whose live disposal already relayed their removal.
	* @returns resolution after cache and spill cleanup.
	*/
	async afterDelete(ids, disposed) {
		const projCache = this.ctx.get("sessionProjectionCache");
		await projCache?.whenIdle?.();
		for (const id of ids) {
			if (projCache !== void 0 && typeof projCache.delete === "function") {
				try {
					await projCache.delete(id);
				} catch (error) {
					this.ctx.logger.warn(`archive-manager: deleting the projection-cache row for session "${id}" failed: ${String(error)}`);
				}
			}
			await this.cleanSpill(id);
			if (!disposed.has(id)) this.ctx.emit("api-session/removed", id);
		}
	}
	/** The serialized core deletion body (also used by the cascade path, which
	* already holds the operation chain: it must never re-enqueue). */
	async deleteSessionCore(sessionId) {
		if (!await this.sessionExists(sessionId) && !await this.hasSessionTraces(sessionId)) {
			// The class's type union lists "archive" and "pin" only; "delete" is
			// accepted at runtime so the message names the operation that failed.
			throw new WorkspaceUnknownSessionError(sessionId, "delete");
		}
		const sessions = this.ctx.get("sessions");
		const live = sessions?.get(sessionId);
		const wasLive = live !== void 0;
		// Durability barrier first: no pending transcript writes may race the
		// removal below, and the store's own detach path is what emits
		// `session/disposed` (`api-session/removed` on the browser side).
		if (live !== void 0) await detachLiveSession(this.ctx, live);
		const projCache = this.ctx.get("sessionProjectionCache");
		// The dispose write-behind must land BEFORE the cache row is deleted,
		// otherwise the row is written back after deletion (resurrected).
		await projCache?.whenIdle?.();
		await this.removePersistedSession(sessionId);
		// Rebuild the header index from storage now that the stored log is gone:
		// the deleted identity must stop being "known" (it would otherwise be
		// re-indexed by a later bootstrap and reappear as an empty workspace
		// group, and the inherited archive/pin paths would accept it again). It
		// runs before the accounting writes so a storage fault here stays
		// retryable instead of failing after the accounting already changed.
		await rebuildSessionHeaderIndex(this);
		const state = workspaceState(this);
		const archived = state.archivedSessionIds.includes(sessionId);
		const pinned = state.pinnedSessionIds.includes(sessionId);
		if (archived || pinned) {
			await setWorkspaceState(this, {
				...state,
				archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
				pinnedSessionIds: state.pinnedSessionIds.filter((id) => id !== sessionId)
			});
		}
		await this.removeFromWorkspaceAccounts(sessionId);
		if (projCache !== void 0 && typeof projCache.delete === "function") await projCache.delete(sessionId);
		// A COLD session never fires `session/disposed`, so the shipped relay
		// (`ctx.on('session/disposed') -> ctx.emit('api-session/removed')`) never
		// runs and the browser would keep the row. Relay the same frame the
		// shipped relay sends, so the client records the `remove` mutation and
		// drops the identity.
		if (!wasLive) this.ctx.emit("api-session/removed", sessionId);
		await this.deleteDescendants(sessionId);
		await this.cleanSpill(sessionId);
		return { deleted: true };
	}
	/**
	* Whether the session is live or stored. Public replacement for the shipped
	* private `sessionKnown`: `stat` answers for every backend, and a live
	* session is answered by the store itself.
	* @param sessionId - the session to look up.
	* @returns whether a live or stored session has that id.
	*/
	async sessionExists(sessionId) {
		if (this.ctx.get("sessions")?.get(sessionId) !== undefined) return true;
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === undefined) return false;
		try {
			return await persistence.stat(sessionId) !== void 0;
		} catch (error) {
			// A leftover routing record makes the SQLite backend report a missing
			// stored session instead of returning undefined; that is the retry case.
			if (isMissingSessionError(error)) return false;
			throw error;
		}
	}
	/**
	* Whether any durable trace still names the session: an archive marker, a
	* pin marker, workspace accounting, or a projection-cache row. Read through
	* public surfaces (registry getters and open domain handles), so it keeps
	* working after the stored log is already gone.
	* @param sessionId - the session to look up.
	* @returns whether a trace remains.
	*/
	async hasSessionTraces(sessionId) {
		if (this.archivedSessionIds.includes(sessionId) || this.pinnedSessionIds.includes(sessionId)) return true;
		const workspaces = this.ctx.storageDomain.get("workspace")?.table("workspaces");
		if (workspaces !== void 0) {
			for (const [, record] of workspaces.entries()) {
				if (record.sessionIds.includes(sessionId)) return true;
			}
		}
		return this.ctx.storageDomain.get("session_projcache")?.table("sessions").get(sessionId) !== void 0;
	}
	/** Remove the session's persisted data; the irreversible step runs before
	* any accounting mutation. Throw on failure so nothing is accounted away
	* while its log survives. */
	async removePersistedSession(sessionId) {
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === void 0) throw new Error(`cannot delete session "${sessionId}": no session persistence backend is mounted`);
		// SQLite has no per-session artifact path: remove the rows, the routing
		// record, the cold archives, and the session directories instead.
		if (await deleteSqliteSession(persistence, sessionId) !== void 0) return;
		let snapshot;
		try {
			snapshot = await persistence.stat(sessionId);
		} catch (error) {
			if (isMissingSessionError(error)) return;
			throw error;
		}
		// Nothing stored any more: a retry after a crash only repairs accounting.
		if (snapshot === void 0) return;
		const path = snapshot.location?.path;
		if (typeof path !== "string") {
			throw new Error(`cannot delete session "${sessionId}": the session persistence backend reports no stored artifact path to remove`);
		}
		await rm(dirname(path), { recursive: true, force: true });
	}
	/** Drop the id from every workspace record through each workspace's own
	* public `detachSession`, which also refreshes the entity's snapshot. */
	async removeFromWorkspaceAccounts(sessionId) {
		for (const workspace of this.list()) {
			await workspace.detachSession(sessionId);
		}
	}
	/** Best-effort cascade: delete SUBAGENT child sessions of `sessionId`.
	* Only sessions whose header marks `origin: "subagent"` qualify: `parentSession`
	* alone is ambiguous (fork branches also carry it), and a fork branch is an
	* independent user session that must never be cascade-deleted. */
	async deleteDescendants(sessionId) {
		try {
			const descendants = [];
			const sessions = this.ctx.get("sessions");
			if (sessions !== void 0) for (const session of sessions.list()) {
				if (session.header.parentSession === sessionId && (session.header.origin === "subagent" || session.header.origin === "side")) descendants.push(session.id);
			}
			// `sessionPersistence.list()` answers snapshot records
			// (`{ header, ... }`); normalize so a cascade never silently misses
			// a stored child.
			const persistence = this.ctx.get("sessionPersistence");
			if (persistence !== void 0) for (const record of await persistence.list()) {
				const header = record?.header ?? record;
				if (header?.parentSession === sessionId && (header.origin === "subagent" || header.origin === "side") && !descendants.includes(header.id)) descendants.push(header.id);
			}
			for (const childId of descendants) {
				try {
					await this.deleteSessionCore(childId);
				} catch (error) {
					this.ctx.logger.warn(`archive-manager: cascade delete of subagent session "${childId}" (child of "${sessionId}") failed: ${String(error)}`);
				}
			}
		} catch (error) {
			this.ctx.logger.warn(`archive-manager: descendant enumeration for deleted session "${sessionId}" failed: ${String(error)}`);
		}
	}
	/** Best-effort spill cleanup: remove the session-scoped spill directory. */
	async cleanSpill(sessionId) {
		try {
			const spill = this.ctx.get("spillStore");
			if (spill === void 0 || typeof spill.root !== "string") return;
			await rm(sessionDir(spill.root, sessionId), { recursive: true, force: true });
		} catch (error) {
			this.ctx.logger.warn(`archive-manager: spill cleanup for deleted session "${sessionId}" failed: ${String(error)}`);
		}
	}
};
//#endregion
export { ArchiveWorkspaceRegistry, ArchiveWorkspaceRegistry as default };
