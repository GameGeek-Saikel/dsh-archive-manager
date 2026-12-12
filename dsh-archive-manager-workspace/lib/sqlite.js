/**
 * Permanent deletion of one Session's data from the SQLite Segment store.
 *
 * The shipped `@deepseek-ai/dsh-session-persistence-sqlite` backend (schema 3)
 * exposes no delete on `SessionPersistence`, so this module removes the rows
 * over an ordinary WAL connection while the Host keeps writing other
 * Sessions: one `BEGIN IMMEDIATE` transaction, the same busy timeout the
 * provider uses, no exclusive lock, and no removal of the shared database
 * file.
 *
 * Ordering is forced by the schema's foreign keys: the `sessions` row goes
 * first, then every row that references the now-unreferenced Segments
 * (`events`, `segment_paths`, `cold_segments`, derived tables), then the
 * Segments themselves. A Segment still used by a surviving Session (a fork
 * child shares its parent's prefix) is never touched; the same pass reclaims
 * Segments left behind by an earlier cascade.
 *
 * The schema guards event and path rows with DELETE-blocking triggers. The
 * transaction captures every trigger's SQL, drops the guards, deletes, and
 * recreates them before COMMIT; a rollback restores them with the rest of the
 * transaction. The database identity (`application_id`, `user_version`) and
 * the core tables are verified first, so a future schema is refused with the
 * database unchanged rather than half-deleted.
 *
 * A schema change in a later DSH release needs this module updated for the new
 * version before `deleteSession` works again; the refusal is intentional (see
 * README "SQLite schema risk").
 */
import { createHash } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteStoreOf } from "./adapters.js";

/** Schema version this module's deletes understand (@deepseek-ai/dsh-session-persistence-sqlite/src/schema.ts). */
const SCHEMA_VERSION = 3;
/** `application_id` of a Segment store (same source). */
const APPLICATION_ID = 0x44535043;
/** Tables every current Segment store holds (same source). */
const CORE_TABLES = ["events", "segment_paths", "segments", "sessions", "cold_segments"];
/** Provider busy timeout, shared so a concurrent Host writer is waited for, not locked out. */
const BUSY_TIMEOUT_MS = 5000;
/** Derivations registry table and derived table names are lowercase snake case. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

/** Whether `path` names an existing regular file. */
async function isFile(path) {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

/** Open the store over its own connection; never create a missing database. */
function openDatabase(path, sessionId) {
	try {
		return new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
	} catch (error) {
		throw new Error(
			`cannot delete session "${sessionId}": cannot open the SQLite Session database "${path}": ${String(error)}`,
			{ cause: error }
		);
	}
}

/** Refuse an unrelated, newer, or incomplete database before touching a row. */
function assertCurrentSchema(db, path, sessionId) {
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	const application = db.prepare("PRAGMA application_id").get()?.application_id;
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
	const missing = CORE_TABLES.filter((name) => !tables.has(name));
	if (version === SCHEMA_VERSION && application === APPLICATION_ID && missing.length === 0) return;
	throw new Error(
		`cannot delete session "${sessionId}": SQLite Session database "${path}" is not the schema this plugin `
		+ `supports (application_id ${application}, user_version ${version}, missing tables: ${missing.join(", ") || "none"}); `
		+ `this plugin supports application_id 0x${APPLICATION_ID.toString(16)} and user_version ${SCHEMA_VERSION} `
		+ "and leaves the database unchanged"
	);
}

/** Derived tables that carry a `segment_id` column, which is every table events are folded into. */
function derivedTableNames(db) {
	let rows;
	try {
		rows = db.prepare("SELECT name FROM derivations").all();
	} catch {
		// A database opened before the derived registry exists has no derived rows.
		return [];
	}
	return rows.map((row) => row.name).filter((name) => typeof name === "string" && IDENTIFIER.test(name) && db
		.prepare(`PRAGMA table_info("${name}")`).all().some((column) => column.name === "segment_id"));
}

/**
 * Delete one Session's rows inside the caller's transaction.
 * @param db - open connection.
 * @param sessionId - the Session to remove.
 * @returns whether a sessions row existed, plus the cold archive names of the removed Segments.
 */
function removeSessionRows(db, sessionId) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const session = db.prepare("SELECT session_key FROM sessions WHERE session_id = ?").get(sessionId);
		if (session === undefined) {
			db.exec("ROLLBACK");
			return { deleted: false, archives: [] };
		}
		const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
			.all().filter((trigger) => typeof trigger.sql === "string");
		for (const trigger of triggers) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
		db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
		// Orphans are Segments that no surviving Session reaches, either as its head or as an ancestor on its path.
		db.exec("CREATE TEMP TABLE IF NOT EXISTS archive_manager_orphans (segment_id INTEGER PRIMARY KEY)");
		db.exec("DELETE FROM archive_manager_orphans");
		db.exec(
			"INSERT INTO archive_manager_orphans (segment_id) "
			+ "SELECT s.segment_id FROM segments AS s "
			+ "WHERE s.segment_id NOT IN (SELECT head_segment_id FROM sessions) "
			+ "AND s.segment_id NOT IN (SELECT p.member_id FROM segment_paths AS p "
			+ "WHERE p.segment_id IN (SELECT head_segment_id FROM sessions))"
		);
		const archives = db.prepare("SELECT archive FROM cold_segments "
			+ "WHERE segment_id IN (SELECT segment_id FROM archive_manager_orphans)").all().map((row) => row.archive);
		const orphaned = "segment_id IN (SELECT segment_id FROM archive_manager_orphans)";
		for (const name of derivedTableNames(db)) db.exec(`DELETE FROM "${name}" WHERE ${orphaned}`);
		db.exec(`DELETE FROM events WHERE ${orphaned}`);
		db.exec(`DELETE FROM segment_paths WHERE ${orphaned}`);
		db.exec(`DELETE FROM cold_segments WHERE ${orphaned}`);
		db.exec(`DELETE FROM segments WHERE ${orphaned}`);
		db.exec("DROP TABLE archive_manager_orphans");
		for (const trigger of triggers) db.exec(trigger.sql);
		db.exec("COMMIT");
		return { deleted: true, archives };
	} catch (error) {
		try {
			if (db.isTransaction) db.exec("ROLLBACK");
		} catch {
			// The ROLLBACK failure must not hide the delete failure.
		}
		throw error;
	}
}

/** Remove the routing record beside the database; a leftover record makes `list()` refuse every call. */
async function removeRoutingRecord(database, sessionId) {
	const path = join(dirname(database), `${createHash("sha256").update(sessionId).digest("hex")}.json`);
	await rm(path, { force: true });
}

/** Remove the cold archive files of the removed Segments. */
async function removeColdArchives(database, archives) {
	for (const archive of archives) {
		await rm(join(`${database}.cold`, `${archive}.jsonl.zst`), { force: true });
	}
}

/**
 * Encode one Session id as a single safe path segment.
 * Mirrors `encodeSegment` in the backend's `src/paths.ts`; session directories
 * under the persistence root are named after it.
 */
function encodeSegment(raw) {
	if (raw.length === 0) throw new Error("cannot encode an empty path segment");
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	let out = "";
	for (let index = 0; index < raw.length; index += 1) {
		const code = raw.charCodeAt(index);
		const character = String.fromCharCode(code);
		if (character !== "~" && /^[A-Za-z0-9._-]$/.test(character)) out += character;
		else out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
	}
	return out;
}

/**
 * Remove the Session's own directories: the artifact directory under the
 * persistence root (it holds the write lock) and the database-wide write-lock
 * directory beside the database. Both are recreated on demand.
 */
async function removeSessionDirectories(database, sessionId) {
	const root = dirname(dirname(database));
	const name = encodeSegment(sessionId);
	let entries = [];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
	for (const entry of entries) {
		// Project directories never start with a dot; skipping hidden entries keeps
		// the `.segments` directory itself out of reach.
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		await rm(join(root, entry.name, name), { recursive: true, force: true });
	}
	const locks = join(`${database}.session-locks`, createHash("sha256").update(sessionId).digest("hex"));
	await rm(locks, { recursive: true, force: true });
}

/**
 * Permanently delete one Session from the mounted persistence backend.
 * @param persistence - the mounted session persistence service.
 * @param sessionId - the Session to delete.
 * @returns `undefined` when the backend is not SQLite, otherwise what was removed;
 *   a second call for the same id is a no-op.
 */
export async function deleteSqliteSession(persistence, sessionId) {
	const store = sqliteStoreOf(persistence);
	if (store === undefined) return undefined;
	const database = store.path;
	if (!await isFile(database)) {
		throw new Error(
			`cannot delete session "${sessionId}": the SQLite Session database "${database}" is missing; `
			+ "restore it before deleting Sessions"
		);
	}
	const db = openDatabase(database, sessionId);
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;`);
		assertCurrentSchema(db, database, sessionId);
		const { deleted, archives } = removeSessionRows(db, sessionId);
		await removeRoutingRecord(database, sessionId);
		await removeColdArchives(database, archives);
		await removeSessionDirectories(database, sessionId);
		return { deleted, removedArchives: archives.length };
	} finally {
		db.close();
	}
}
