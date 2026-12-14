import { SessionProjectionCache } from "@deepseek-ai/dsh-session-projection-cache";
//#region lib/types/index.js
/**
 * dsh-archive-manager projcache half.
 *
 * `ArchiveProjectionCache` extends the shipped `SessionProjectionCache`
 * (service name `sessionProjectionCache`, same `session_projcache` domain,
 * same fail-soft write path) and adds the two public methods the archive
 * manager's `deleteSession` needs:
 *
 * - `delete(id)`: permanently remove one session's cached projection row.
 * - `whenIdle()`: resolve once every in-flight checkpoint write has settled.
 *   Session disposal triggers one final write-behind; the deletion flow must
 *   wait for that write to land BEFORE deleting the row, otherwise the row is
 *   written back after deletion and resurrects the cache entry.
 *
 * The shipped class funnels every write point (creation, `turn/end`, count and
 * interval throttles, disposal, and direct callers) through its public
 * `write(session)`, so tracking that one override covers them all; it exposes
 * neither a write barrier nor row removal. The default export is a Service
 * subclass (same shape as the shipped
 * `@deepseek-ai/dsh-session-projection-cache` package), so the profile patch
 * can substitute this package for the `session-projection-cache` row with no
 * other wiring change.
 */
var ArchiveProjectionCache = class extends SessionProjectionCache {
	/** Tail of in-flight checkpoint writes (settled promises only). */
	writeTail = Promise.resolve();
	constructor(ctx, config) {
		super(ctx, config);
	}
	/** Durable checkpoint, tracked so {@link whenIdle} can observe it. */
	write(session) {
		const task = super.write(session);
		this.writeTail = Promise.allSettled([this.writeTail, task]).then(() => void 0);
		return task;
	}
	/**
	* Resolve once every tracked in-flight write has settled (failures
	* included). Fresh calls during an idle cache resolve immediately.
	* @returns resolution after the tracked writes settle.
	*/
	whenIdle() {
		return this.writeTail;
	}
	/**
	* Permanently remove one session's cached projection row.
	*
	* The shipped cache keeps its `sessions` table in a private field (and reads
	* it through a private `requireTable()`), but the table is owned by the open
	* `session_projcache` domain, which the storage facility exposes publicly:
	* `storageDomain.get(name)` is its documented lookup and `table(name)` is the
	* public handle. Deleting through that handle goes through the same
	* in-memory map and the same domain write chain as every checkpoint write.
	* @param id - the session whose cache row to delete.
	* @returns resolution after the row is gone.
	*/
	async delete(id) {
		const domain = this.ctx.storageDomain.get("session_projcache");
		if (domain === void 0) throw new Error("archive-manager: the session_projcache domain is not open; cannot delete its row");
		await domain.table("sessions").delete(id);
	}
};
//#endregion
export { ArchiveProjectionCache, ArchiveProjectionCache as default };
