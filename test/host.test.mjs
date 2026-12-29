// dsh-archive-manager host self-tests (node:test).
//
// Resolution: the suite imports the @deepseek-ai packages pinned as this
// branch's devDependencies for its declared DSH line, so the assertions run
// against the same package versions the plugin declares. Run: `pnpm test` (or
// `node --test test/*.test.mjs`) from the dsh-archive-manager directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, existsSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Context, Service } from "@deepseek-ai/cordis";
import { WorkspaceUnknownSessionError } from "@deepseek-ai/dsh-workspace";
import { TypertRegistry } from "@deepseek-ai/dsh-typert-registry";
import { TypertGatewayService } from "@deepseek-ai/dsh-api-gateway";
import { ArchiveWorkspaceRegistry } from "../dsh-archive-manager-workspace/lib/index.js";
import { ArchiveProjectionCache } from "../dsh-archive-manager-projcache/lib/index.js";
import { deleteSqliteSession } from "../dsh-archive-manager-workspace/lib/sqlite.js";

const SID = (n) => `session-${String(n).padStart(5, "0")}-0000-0000-0000-000000000000`;

/** Map-backed domain table facade matching the storage-domain table contract. */
class FakeTable {
	constructor(initial = {}) {
		this.map = new Map(Object.entries(initial));
	}
	get size() { return this.map.size; }
	get(key) { return this.map.get(key); }
	has(key) { return this.map.has(key); }
	keys() { return this.map.keys(); }
	values() { return this.map.values(); }
	entries() { return this.map.entries(); }
	async put(key, value) { this.map.set(key, value); }
	async delete(key) { this.map.delete(key); }
	async update(key, fn) {
		const next = fn(this.map.get(key));
		this.map.set(key, next);
		return next;
	}
}

/** One fake storage domain: table registry + global state (set mutates in place). */
class FakeDomain {
	constructor(tables, global) {
		this.tables = tables;
		this.globalState = global;
	}
	table(name) { return this.tables[name]; }
	get global() {
		return {
			get: () => this.globalState,
			set: async (next) => { Object.assign(this.globalState, next); }
		};
	}
	close() {}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
* Build a test root context with the fakes the workspace registry needs.
* Header cwds and workspace paths are translated to REAL canonical
* directories under a temp root (the registry's header index realpaths cwds
* and the entity getter filters membership by canonical-cwd equality).
* Returns the context plus handles used by the assertions.
*/
function buildRoot({ headers = [], workspaces = {}, archived = [], live = [] } = {}) {
	const ctx = new Context();
	const root = mkdtempSync(join(tmpdir(), "dsh-am-test-"));
	const canonicalOf = new Map();
	for (const header of headers) {
		if (header.cwd === void 0 || canonicalOf.has(header.cwd)) continue;
		const dir = join(root, `proj-${canonicalOf.size}`);
		mkdirSync(dir, { recursive: true });
		canonicalOf.set(header.cwd, realpathSync(dir));
	}
	const canonicalHeaders = headers.map((h) => h.cwd === void 0 ? h : { ...h, cwd: canonicalOf.get(h.cwd) });
	const located = new Map();
	for (const header of canonicalHeaders) {
		const dir = join(root, `sessions-${header.id}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "session.jsonl.zstd"), "stub");
		located.set(header.id, join(dir, "session.jsonl.zstd"));
	}
	const workspacesCanonical = Object.fromEntries(Object.entries(workspaces).map(([id, record]) => [
		id,
		{ ...record, path: canonicalOf.get(record.path) ?? record.path }
	]));
	const table = new FakeTable(Object.fromEntries(Object.entries(workspacesCanonical).map(([id, record]) => [id, {
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...record
	}])));
	const global = { initialized: true, workspaceIds: Object.keys(workspacesCanonical), archivedSessionIds: [...archived], pinnedSessionIds: [] };
	const environments = new FakeTable();
	const domain = new FakeDomain({ workspaces: table, environments }, global);
	const persistence = {
		headers: [...canonicalHeaders],
		// The current DSH persistence contract answers listing SNAPSHOT records
		// (`{ header, ... }`); the archive manager normalizes both shapes, so the
		// fake serves the current one — that is what a real deployment mounts.
		// The listing is derived from what is actually on disk, exactly like the
		// JSONL backend: a deleted transcript stops being listed.
		list: async () => persistence.headers.filter((h) => existsSync(located.get(h.id))).map((h) => ({ header: h })),
		// The public snapshot carries the backend-resolved artifact location;
		// the plugin resolves a JSONL transcript from it and nothing else.
		stat: async (id) => {
			const idHeader = canonicalHeaders.find((h) => h.id === id);
			if (idHeader === void 0 || !existsSync(located.get(id))) return void 0;
			return { header: idHeader, revision: `rev:${id}`, location: { kind: "jsonl", path: located.get(id) } };
		}
	};
	const cacheCalls = { deleted: [], idleAwaited: 0 };
	const projCache = {
		async whenIdle() { cacheCalls.idleAwaited += 1; },
		async delete(id) { cacheCalls.deleted.push(id); }
	};
	const sessions = {
		live,
		get: (id) => sessions.live.find((s) => s.id === id),
		list: () => [...sessions.live],
		async flush(session) { sessions.flushed.push(session.id); },
		liveEntryFor(session) { return { session, id: session.id }; },
		detachEntered(entry) {
			sessions.live = sessions.live.filter((s) => s.id !== entry.id);
			sessions.detached.push(entry.id);
			ctx.emit("session/disposed", entry.session);
		},
		flushed: [],
		detached: []
	};
	// The facility's public `get(name)` lookup is what the projection-cache row
	// deletion and the accounting-trace probe use; `open` remains for init.
	ctx.provide("storageDomain", {
		open: async () => domain,
		get: (name) => name === "workspace" ? domain : void 0
	});
	ctx.provide("sessionPersistence", persistence);
	ctx.provide("sessionProjectionCache", projCache);
	ctx.provide("sessions", sessions);
	ctx.provide("spillStore", { root: join(root, "spill") });
	return { ctx, root, table, environments, domain, global, persistence, projCache, cacheCalls, sessions, located };
}

/** Let the fake persistence take the shipped JSONL deletion path. */
function enableShippedDeletion(env) {
	env.persistence.capabilities = () => ({ delete: true });
	env.persistence.reserveDeletion = async (id) => {
		let closed = false;
		return {
			async delete() {
				if (closed) throw new Error(`reservation for ${id} is already closed`);
				closed = true;
				env.persistence.headers = env.persistence.headers.filter((header) => header.id !== id);
				const located = env.located.get(id);
				if (located !== void 0) rmSync(join(located, ".."), { recursive: true, force: true });
			},
			async release() { closed = true; },
			async [Symbol.asyncDispose]() { this.release(); }
		};
	};
}

async function mountWorkspaceRegistry(env) {
	const registry = new ArchiveWorkspaceRegistry(env.ctx);
	await registry[Service.init]();
	return registry;
}

function header(id, cwd, extra = {}) {
	return { id, cwd, createdAt: 1700000000000, ...extra };
}

function workspace(path, sessionIds) {
	return { path, title: path, sessionIds };
}

const A = "ws-a", B = "ws-b";
const s1 = SID(1), s2 = SID(2), s3 = SID(3), s4 = SID(4), s5 = SID(5), s6 = SID(6), sLive = SID(7), sUnknown = SID(99);
const cwdA = "D:\\proj-a", cwdB = "D:\\proj-b";

test("workspace registry init with the fakes", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]), [B]: workspace("D:\\proj-b", [s3]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	assert.ok(env.ctx.get("workspaceRegistry") !== void 0, "registry service is provided");
	assert.deepEqual(registry.list().map((w) => w.id), [A, B]);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("shipped archive/unarchive/pin behavior is inherited unchanged", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	// The shipped registry owns the archive set; the fork must not shadow it.
	await registry.archiveSession(s1);
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	await registry.archiveSession(s1); // idempotent
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	// The shipped unarchive answers void and runs no existence check.
	assert.equal(await registry.unarchiveSession(s1), void 0);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.equal(await registry.unarchiveSession(s1), void 0); // idempotent no-op
	assert.equal(await registry.unarchiveSession(sUnknown), void 0); // unknown ids stay a no-op
	// Pinning is part of the same shipped registry.
	await registry.pinSession(s2);
	assert.deepEqual(registry.pinnedSessionIds, [s2]);
	await registry.unpinSession(s2);
	assert.deepEqual(registry.pinnedSessionIds, []);
});

test("deleteSession rejects unknown sessions", async () => {
	const env = buildRoot({ headers: [header(s1, cwdA)], workspaces: { [A]: workspace("D:\\proj-a", [s1]) } });
	const registry = await mountWorkspaceRegistry(env);
	await assert.rejects(() => registry.deleteSession(sUnknown), WorkspaceUnknownSessionError);
});

test("deleteSession refuses when the stored snapshot carries no artifact path", async () => {
	const env = buildRoot({ headers: [header(s1, cwdA)], workspaces: { [A]: workspace("D:\\proj-a", [s1]) } });
	// A snapshot without `location` is a backend that cannot name its artifact;
	// accounting must not change while the log may survive.
	env.persistence.stat = async (id) => id === s1
		? { header: header(s1, cwdA), revision: `rev:${id}` }
		: void 0;
	const registry = await mountWorkspaceRegistry(env);
	await assert.rejects(() => registry.deleteSession(s1), /reports no stored artifact path/);
	assert.equal(existsSync(env.located.get(s1)), true, "a failed resolution leaves the transcript intact");
	assert.deepEqual(env.cacheCalls.deleted, [], "no accounting is touched before the transcript is gone");
});

test("deleteSession removes transcript, archive marker, accounts, and cache row (stray + accounted)", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s4, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2]
	});
	const registry = await mountWorkspaceRegistry(env);
	// stray session s4: not accounted anywhere
	await registry.deleteSession(s4);
	assert.equal(existsSync(env.located.get(s4)), false, "stray transcript dir removed");
	assert.deepEqual(env.cacheCalls.deleted, [s4]);
	assert.deepEqual(env.global.archivedSessionIds, [s2]);
	// accounted + archived session s2
	await registry.deleteSession(s2);
	assert.deepEqual(env.cacheCalls.deleted, [s4, s2]);
	assert.deepEqual(env.global.archivedSessionIds, []);
	const wsA = registry.get(A);
	assert.deepEqual(wsA.sessionIds, [s1]);
	// entity snapshot was refreshed (not just the table)
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(existsSync(env.located.get(s2)), false, "archived session transcript dir removed");
});

test("deleteSession on a live session flushes, detaches, emits session/disposed, and waits for the cache write-behind before deleting the row", async () => {
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	const env = buildRoot({
		headers: [header(s1, cwdA), header(sLive, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
		live: [liveSession]
	});
	// Make the fake cache order-sensitive: whenIdle must be awaited before delete.
	const order = [];
	env.projCache.whenIdle = async () => { order.push("whenIdle"); };
	env.projCache.delete = async (id) => { order.push(`delete:${id}`); };
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(sLive);
	assert.deepEqual(env.sessions.flushed, [sLive]);
	assert.deepEqual(env.sessions.detached, [sLive]);
	assert.deepEqual(order, ["whenIdle", `delete:${sLive}`]);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(registry.get(A).sessionIds.length, 1);
	assert.equal(existsSync(env.located.get(sLive)), false, "live session transcript dir removed");
});

test("deleteSession on a COLD session relays api-session/removed and forgets the identity", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	// The shipped session-controller emits this frame for a live disposal; a cold
	// delete has no disposal, so the row would never leave the browser list.
	const frames = [];
	env.ctx.on("api-session/removed", (id) => frames.push(id));
	await registry.deleteSession(s2);
	assert.deepEqual(frames, [s2], "the cold delete relays exactly one removal frame");
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	// The header index is rebuilt from storage, so the deleted identity is no
	// longer "known" and a later bootstrap cannot re-index it into 「未分组」.
	assert.equal(await registry.sessionExists(s2), false, "the stored session is no longer known");
	assert.equal(registry.list().length, 1);
});

test("deleteSession on a LIVE session does not double-relay the removal frame", async () => {
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	const env = buildRoot({
		headers: [header(s1, cwdA), header(sLive, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
		live: [liveSession]
	});
	// Emulate the shipped relay, which forwards the disposal to the browser.
	env.ctx.on("session/disposed", (session) => env.ctx.emit("api-session/removed", session.id));
	const frames = [];
	env.ctx.on("api-session/removed", (id) => frames.push(id));
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(sLive);
	assert.deepEqual(frames, [sLive], "the disposal relay is the only frame sent");
});

test("deleteSession cascades to SUBAGENT children (origin = subagent) but never to fork branches", async () => {
	// s5: subagent child of s4 (cascade-deleted); s2: fork branch of s4
	// (parentSession set, no subagent origin — an independent user session)
	const env = buildRoot({
		headers: [
			header(s4, cwdA),
			header(s5, cwdA, { parentSession: s4, origin: "subagent" }),
			header(s2, cwdA, { parentSession: s4 })
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s4, s5, s2]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(s4);
	assert.deepEqual(env.cacheCalls.deleted.sort(), [s4, s5].sort(), "only the subagent child is cascade-deleted");
	assert.deepEqual(env.table.get(A).sessionIds, [s2], "the fork branch survives");
	assert.equal(existsSync(env.located.get(s5)), false, "cascade child transcript dir removed");
	assert.equal(existsSync(env.located.get(s2)), true, "fork branch transcript dir kept");
});

test("shipped deletion owns the cascade and the archive manager keeps its cleanup", async () => {
	const env = buildRoot({
		headers: [
			header(s1, cwdA),
			header(s5, cwdA, { parentSession: s1, origin: "subagent" }),
			header(s6, cwdA, { parentSession: s1, origin: "side" }),
			header(s2, cwdA, { parentSession: s1 })
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s5, s6, s2]) },
		archived: [s1]
	});
	enableShippedDeletion(env);
	const frames = [];
	env.ctx.on("api-session/removed", (id) => frames.push(id));
	const registry = await mountWorkspaceRegistry(env);
	assert.deepEqual(await registry.deleteSession(s1), { deleted: true });
	assert.deepEqual(env.cacheCalls.deleted.sort(), [s1, s5, s6].sort());
	assert.deepEqual(env.table.get(A).sessionIds, [s2], "the ordinary fork branch survives");
	assert.equal(existsSync(env.located.get(s1)), false, "root transcript removed");
	assert.equal(existsSync(env.located.get(s5)), false, "subagent transcript removed");
	assert.equal(existsSync(env.located.get(s6)), false, "side conversation transcript removed");
	assert.equal(existsSync(env.located.get(s2)), true, "fork transcript kept");
	assert.deepEqual(env.global.archivedSessionIds, [], "archive marker cleared by the shipped delete");
	assert.deepEqual(frames.sort(), [s1, s5, s6].sort(), "each cold deletion relays one removal frame");
});

test("shipped deletion detaches a live root before reserving and relays its removal once", async () => {
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	const env = buildRoot({
		headers: [header(s1, cwdA), header(sLive, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
		live: [liveSession]
	});
	enableShippedDeletion(env);
	env.ctx.on("session/disposed", (session) => env.ctx.emit("api-session/removed", session.id));
	const frames = [];
	env.ctx.on("api-session/removed", (id) => frames.push(id));
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(sLive);
	assert.deepEqual(env.sessions.flushed, [sLive]);
	assert.deepEqual(env.sessions.detached, [sLive]);
	assert.deepEqual(env.cacheCalls.deleted, [sLive]);
	assert.deepEqual(frames, [sLive], "the disposal relay is the only frame sent");
	assert.deepEqual(registry.get(A).sessionIds, [s1]);
});

test("ArchiveProjectionCache delete(id) + whenIdle ordering", async () => {
	const ctx = new Context();
	const table = new FakeTable({});
	const domain = new FakeDomain({ sessions: table }, null);
	ctx.provide("storageDomain", {
		open: async () => domain,
		get: (name) => name === "session_projcache" ? domain : void 0
	});
	// The cache reads the state cut through the Session view and flushes only
	// sessions this store owns; a detached fixture drives neither path.
	ctx.provide("sessions", { get: () => void 0, flush: async () => false });
	const cache = new ArchiveProjectionCache(ctx, { writeEveryEvents: 200, writeIntervalMs: 5000 });
	await cache[Service.init]();
	const session = {
		id: s3,
		header: header(s3, cwdB, { version: 1, isSeeded: false }),
		inheritedEventCount: 0,
		readonlyView: () => ({ getStates: () => ({ meta: { title: { stateVersion: 1, seq: 9 } }, states: { title: "t" } }) })
	};
	await cache.write(session);
	assert.ok(table.has(s3));
	await cache.delete(s3);
	assert.ok(!table.has(s3));
	// disposal triggers the write-behind; whenIdle must observe it
	ctx.emit("session/disposed", session);
	await cache.whenIdle();
	assert.ok(table.has(s3), "dispose write-behind must land before whenIdle resolves");
	await cache.delete(s3);
	assert.ok(!table.has(s3));
});

test("typert gateway SRC: claim + dispatch for deleteSession end to end", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]), [B]: workspace("D:\\proj-b", [s3]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	new TypertRegistry(env.ctx);
	let captured;
	env.ctx.provide("connection", {
		rpc: {
			intercept(channel, matches, handler, options) {
				captured = { channel, matches, handler, options };
				return () => {};
			}
		}
	});
	new TypertGatewayService(env.ctx);
	await tick(); // ctx.inject registers the interceptor asynchronously
	assert.ok(captured, "gateway must register a /api interceptor");
	assert.equal(captured.channel, "/api");
	// The gateway passes the admitted Peer as the interceptor handler's fourth
	// argument; the plugin-visible dispatch only needs a live owner identity.
	const peer = { signal: new AbortController().signal, principal: { kind: "owner" }, interactions: "answer", ctx: env.ctx };
	// The one added endpoint is claimed; everything else stays where it was.
	assert.equal(captured.matches("workspaceRegistry/deleteSession"), true);
	assert.equal(captured.matches("workspace.archiveSession"), false);
	assert.equal(captured.matches("workspace.list"), false);
	// dispatch: deleteSession
	const del = await captured.handler("workspaceRegistry/deleteSession", { args: { sessionId: s3 } }, void 0, peer);
	assert.equal(del.ok, true);
	assert.deepEqual(del.value, { deleted: true });
	assert.deepEqual(env.table.get(B).sessionIds, []);
	assert.equal(existsSync(env.located.get(s3)), false, "transcript dir removed via gateway dispatch");
	// dispatch: unknown session surfaces as a failed rpc
	const unknown = await captured.handler("workspaceRegistry/deleteSession", { args: { sessionId: sUnknown } }, void 0, peer);
	assert.equal(unknown.ok, false);
	assert.match(unknown.error.message, /no such session/);
	// dispatch: missing args is rejected
	const bad = await captured.handler("workspaceRegistry/deleteSession", { args: {} }, void 0, peer);
	assert.equal(bad.ok, false);
});

test("legacy workspaceRegistry API surface is intact", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]), [B]: workspace("D:\\proj-b", [s3]) }
	});
	const registry = await mountWorkspaceRegistry(env);
	const wsA = registry.get(A);
	await wsA.insertSessionBefore(s2, s1);
	assert.deepEqual(registry.get(A).sessionIds, [s2, s1]);
	assert.equal(await registry.delete(A), true);
	assert.deepEqual(registry.list().map((w) => w.id), [B]);
	await registry.archiveSession(s3);
	assert.deepEqual(env.global.archivedSessionIds, [s3]);
});

/** Pinned copy of @deepseek-ai/dsh-session-persistence-sqlite resources/sql/schema/v3.sql. */
const SQLITE_SCHEMA = `
CREATE TABLE segments (
  segment_id INTEGER PRIMARY KEY,
  segment_uuid TEXT NOT NULL UNIQUE,
  parent_id INTEGER REFERENCES segments(segment_id),
  base_seq INTEGER NOT NULL CHECK(base_seq >= 0),
  CHECK((parent_id IS NULL AND base_seq = 0) OR (parent_id IS NOT NULL AND parent_id != segment_id))
) STRICT;
CREATE INDEX segments_by_parent ON segments(parent_id);
CREATE TABLE segment_paths (
  segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
  member_id INTEGER NOT NULL REFERENCES segments(segment_id),
  end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
  PRIMARY KEY(segment_id, member_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER segments_index_paths AFTER INSERT ON segments BEGIN
  INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
  INSERT INTO segment_paths SELECT NEW.segment_id, NEW.parent_id, NEW.base_seq WHERE NEW.parent_id IS NOT NULL;
  INSERT INTO segment_paths SELECT NEW.segment_id, member_id, end_seq
    FROM segment_paths WHERE segment_id = NEW.parent_id AND member_id != NEW.parent_id;
END;
CREATE TRIGGER segments_no_reparent BEFORE UPDATE ON segments
  BEGIN SELECT RAISE(ABORT, 'segment ancestry is immutable'); END;
CREATE TRIGGER paths_no_update BEFORE UPDATE ON segment_paths
  BEGIN SELECT RAISE(ABORT, 'segment ancestry is immutable'); END;
CREATE TRIGGER paths_no_delete BEFORE DELETE ON segment_paths
  BEGIN SELECT RAISE(ABORT, 'segment ancestry is immutable'); END;
CREATE TABLE sessions (
  session_key INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  header TEXT NOT NULL,
  head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
  inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
  created_at INTEGER GENERATED ALWAYS AS
    (CASE WHEN json_valid(header) AND json_type(header, '$.createdAt') = 'integer' THEN header ->> '$.createdAt' END) VIRTUAL,
  cwd TEXT GENERATED ALWAYS AS
    (CASE WHEN json_valid(header) AND json_type(header, '$.cwd') = 'text' THEN header ->> '$.cwd' END) VIRTUAL,
  parent_session TEXT GENERATED ALWAYS AS
    (CASE WHEN json_valid(header) AND json_type(header, '$.parentSession') = 'text' THEN header ->> '$.parentSession' END) VIRTUAL,
  origin TEXT GENERATED ALWAYS AS
    (CASE WHEN json_valid(header) AND json_type(header, '$.origin') = 'text' THEN header ->> '$.origin' END) VIRTUAL,
  agent_preset TEXT GENERATED ALWAYS AS
    (CASE WHEN json_valid(header) AND json_type(header, '$.agentPreset') = 'text' THEN header ->> '$.agentPreset' END) VIRTUAL,
  last_opened_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE cold_segments (
  segment_id INTEGER PRIMARY KEY REFERENCES segments(segment_id),
  archive TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0)
) STRICT;
CREATE TABLE events (
  event_no INTEGER PRIMARY KEY,
  segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
  seq INTEGER NOT NULL CHECK(seq >= 0),
  type TEXT NOT NULL,
  time INTEGER NOT NULL,
  surface_op TEXT,
  source_seqs TEXT,
  ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
  codec INTEGER NOT NULL CHECK(codec >= 0),
  data ANY NOT NULL,
  UNIQUE(segment_id, seq),
  CHECK((codec = 0 AND typeof(data) = 'text') OR (codec > 0 AND typeof(data) = 'blob'))
) STRICT;
CREATE INDEX events_by_type ON events(segment_id, type, seq);
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE VIEW segment_extents AS
  SELECT s.segment_id, s.segment_uuid, s.parent_id, s.base_seq,
    COALESCE((SELECT seq + 1 FROM events WHERE segment_id = s.segment_id ORDER BY seq DESC LIMIT 1) - s.base_seq, 0)
      AS event_count
  FROM segments s;
CREATE VIEW session_heads AS
  SELECT n.session_id, n.header, s.segment_id AS head_segment_id, s.segment_uuid AS head_segment_uuid,
    n.inherited_count, s.base_seq, s.base_seq + s.event_count AS event_count
  FROM sessions n LEFT JOIN segment_extents s ON s.segment_id = n.head_segment_id;
CREATE VIEW session_segments AS
  SELECT s.session_id, m.member_id AS segment_id, m.end_seq
  FROM sessions s JOIN segment_paths m ON m.segment_id = s.head_segment_id;
CREATE VIEW session_events AS
  SELECT p.session_id, e.seq, e.type, e.time, e.surface_op, e.source_seqs, e.ignorable, e.codec, e.data,
    e.segment_id, e.event_no
  FROM session_segments p JOIN events e ON e.segment_id = p.segment_id AND e.seq < p.end_seq;
CREATE VIEW session_summary AS
  SELECT s.session_id, s.created_at, s.cwd, s.parent_session, s.origin, s.agent_preset, s.inherited_count,
    COALESCE(t.seq + 1, g.base_seq) AS event_count, t.time AS last_event_time
  FROM sessions s JOIN segments g ON g.segment_id = s.head_segment_id
  LEFT JOIN events t ON t.segment_id = s.head_segment_id
    AND t.seq = (SELECT max(seq) FROM events WHERE segment_id = s.head_segment_id);
`;
/** `application_id` of a Segment store, from the backend's src/schema.ts. */
const SQLITE_APPLICATION_ID = 0x44535043;
/** Schema version this plugin supports. */
const SQLITE_SCHEMA_VERSION = 3;

/** Create a Segment database with the pinned schema and the provider's identity stamps. */
function createSqliteDatabase(root) {
	mkdirSync(join(root, ".segments"), { recursive: true });
	const database = join(root, ".segments", "sessions.sqlite");
	const db = new DatabaseSync(database);
	try {
		db.exec(SQLITE_SCHEMA);
		// The provider installs derived tables at open; the delete path must clean them too.
		db.exec("CREATE TABLE derivations (name TEXT PRIMARY KEY, version INTEGER NOT NULL, cursor INTEGER) STRICT, WITHOUT ROWID;"
			+ "CREATE TABLE llm_calls (segment_id INTEGER NOT NULL, seq INTEGER NOT NULL, provider TEXT, "
			+ "PRIMARY KEY(segment_id, seq)) STRICT, WITHOUT ROWID;"
			+ "INSERT INTO derivations (name, version, cursor) VALUES ('llm_calls', 1, NULL);");
		db.exec(`PRAGMA application_id = ${SQLITE_APPLICATION_ID}; PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
	} finally {
		db.close();
	}
	return database;
}

/** Write one Session row plus its Segment and events; returns the Segment uuid. */
function addSqliteSession(database, { id, header, parentUuid, inherited = 0, events = [] }) {
	const db = new DatabaseSync(database);
	try {
		db.exec("PRAGMA foreign_keys = ON");
		let parentId = null;
		let base = 0;
		if (parentUuid !== void 0) {
			const parent = db.prepare("SELECT base_seq, event_count FROM segment_extents WHERE segment_uuid = ?").get(parentUuid);
			parentId = db.prepare("SELECT segment_id FROM segments WHERE segment_uuid = ?").get(parentUuid).segment_id;
			base = parent.base_seq + parent.event_count;
		}
		const uuid = randomUUID();
		const segment = Number(db.prepare("INSERT INTO segments (segment_uuid, parent_id, base_seq) VALUES (?, ?, ?)")
			.run(uuid, parentId, base).lastInsertRowid);
		db.prepare("INSERT INTO sessions (session_id, header, head_segment_id, inherited_count, last_opened_at) VALUES (?, ?, ?, ?, 0)")
			.run(id, JSON.stringify(header), segment, inherited);
		let seq = base;
		for (const type of events) {
			db.prepare("INSERT INTO events (segment_id, seq, type, time, codec, data) VALUES (?, ?, ?, ?, 0, ?)")
				.run(segment, seq, type, Date.now(), "{}");
			seq += 1;
		}
		return uuid;
	} finally {
		db.close();
	}
}

/** Read the Session headers still stored, in identity order. */
function sqliteHeaders(database) {
	const db = new DatabaseSync(database);
	try {
		return db.prepare("SELECT header FROM sessions ORDER BY session_id").all().map((row) => JSON.parse(row.header));
	} finally {
		db.close();
	}
}

/** Read every Segment id, ordered. */
function sqliteSegments(database) {
	const db = new DatabaseSync(database);
	try {
		return db.prepare("SELECT segment_id FROM segments ORDER BY segment_id").all().map((row) => row.segment_id);
	} finally {
		db.close();
	}
}

/** Count rows of one table (optionally for one Segment). */
function sqliteCount(database, table, segment) {
	const db = new DatabaseSync(database);
	try {
		return segment === void 0
			? db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
			: db.prepare(`SELECT count(*) AS n FROM ${table} WHERE segment_id = ?`).get(segment).n;
	} finally {
		db.close();
	}
}

/** Route record path for one Session (see the backend's src/persistence.ts). */
function routePath(root, id) {
	return join(root, ".segments", `${createHash("sha256").update(id).digest("hex")}.json`);
}

/**
* Build a root context over a real SQLite Segment database: the persistence
* fake answers only what the public contract promises (snapshot listing and
* `stat`, no artifact location, and the private store probe the plugin uses).
*/
function buildSqliteRoot({ root, database, headers, workspaces = {}, archived = [] }) {
	const ctx = new Context();
	const table = new FakeTable(Object.fromEntries(Object.entries(workspaces).map(([id, record]) => [id, {
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...record
	}])));
	const global = {
		initialized: true,
		workspaceIds: Object.keys(workspaces),
		archivedSessionIds: [...archived],
		pinnedSessionIds: []
	};
	const environments = new FakeTable();
	const domain = new FakeDomain({ workspaces: table, environments }, global);
	const persistence = {
		sqlite: { path: database },
		list: async () => sqliteHeaders(database).map((header) => ({ header })),
		stat: async (id) => {
			const found = sqliteHeaders(database).find((header) => header.id === id);
			return found === void 0 ? void 0 : { header: found, revision: `rev:${id}` };
		}
	};
	const cacheCalls = { deleted: [] };
	const projCache = {
		async whenIdle() {},
		async delete(id) { cacheCalls.deleted.push(id); }
	};
	ctx.provide("storageDomain", {
		open: async () => domain,
		get: (name) => name === "workspace" ? domain : void 0
	});
	ctx.provide("sessionPersistence", persistence);
	ctx.provide("sessionProjectionCache", projCache);
	return { ctx, root, database, table, environments, global, persistence, projCache, cacheCalls, headers };
}

/** Write the routing records the SQLite backend publishes after its first commit. */
function publishRoutes(root, headers) {
	for (const header of headers) {
		writeFileSync(routePath(root, header.id), JSON.stringify({ id: header.id, database: join(root, ".segments", "sessions.sqlite") }));
	}
}

test("deleteSession on SQLite removes the session row and routing record, keeping a shared fork prefix and other sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-am-sqlite-"));
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const database = createSqliteDatabase(root);
	const parentHeader = header(s1, realpathSync(project));
	const forkHeader = header(s2, realpathSync(project), { parentSession: s1 });
	const otherHeader = header(s3, realpathSync(project));
	const parentSegment = addSqliteSession(database, { id: s1, header: parentHeader, events: ["turn/start", "user/message", "turn/end"] });
	addSqliteSession(database, { id: s2, header: forkHeader, parentUuid: parentSegment, inherited: 3, events: ["turn/start", "turn/end"] });
	addSqliteSession(database, { id: s3, header: otherHeader, events: ["turn/start"] });
	publishRoutes(root, [parentHeader, forkHeader, otherHeader]);
	// One derived row for the shared Segment: it must survive while the fork uses it.
	const db = new DatabaseSync(database);
	db.prepare("INSERT INTO llm_calls (segment_id, seq, provider) VALUES (?, 1, 'p')")
		.run(db.prepare("SELECT segment_id FROM segments WHERE segment_uuid = ?").get(parentSegment).segment_id);
	db.close();
	const env = buildSqliteRoot({
		root,
		database,
		headers: [parentHeader, forkHeader, otherHeader],
		workspaces: { [A]: { path: realpathSync(project), title: "proj", sessionIds: [s1, s2, s3] } },
		archived: [s1]
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(s1);
	assert.deepEqual(sqliteHeaders(database).map((h) => h.id), [s2, s3], "only the target session row is gone");
	assert.equal(existsSync(routePath(root, s1)), false, "target routing record removed");
	assert.equal(existsSync(routePath(root, s2)), true, "fork routing record kept");
	assert.equal(existsSync(routePath(root, s3)), true, "other routing record kept");
	assert.equal(sqliteSegments(database).length, 3, "the shared prefix and both surviving heads stay");
	assert.equal(sqliteCount(database, "events") > 0, true, "the fork still reads its inherited events");
	assert.deepEqual(env.table.get(A).sessionIds, [s2, s3]);
	assert.deepEqual(registry.get(A).sessionIds, [s2, s3]);
	assert.deepEqual(env.global.archivedSessionIds, [], "archive marker cleared");
	assert.deepEqual(env.cacheCalls.deleted, [s1]);
});

test("deleteSession on SQLite reclaims the shared prefix after its last referencing fork is deleted", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-am-sqlite-"));
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const database = createSqliteDatabase(root);
	const canonical = realpathSync(project);
	const parentHeader = header(s1, canonical);
	const forkHeader = header(s2, canonical, { parentSession: s1 });
	const otherHeader = header(s3, canonical);
	const parentSegment = addSqliteSession(database, { id: s1, header: parentHeader, events: ["turn/start", "user/message"] });
	addSqliteSession(database, { id: s2, header: forkHeader, parentUuid: parentSegment, inherited: 2, events: ["turn/start"] });
	addSqliteSession(database, { id: s3, header: otherHeader, events: ["turn/start"] });
	publishRoutes(root, [parentHeader, forkHeader, otherHeader]);
	const db = new DatabaseSync(database);
	db.prepare("INSERT INTO llm_calls (segment_id, seq, provider) VALUES (?, 1, 'p')")
		.run(db.prepare("SELECT segment_id FROM segments WHERE segment_uuid = ?").get(parentSegment).segment_id);
	db.close();
	const env = buildSqliteRoot({
		root,
		database,
		headers: [parentHeader, forkHeader, otherHeader],
		workspaces: { [A]: { path: canonical, title: "proj", sessionIds: [s1, s2] } }
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(s2);
	assert.deepEqual(sqliteHeaders(database).map((h) => h.id), [s1, s3], "deleting the fork keeps its parent");
	assert.equal(sqliteSegments(database).length, 2, "only the fork's own head went; the shared prefix stays");
	await registry.deleteSession(s1);
	assert.deepEqual(sqliteHeaders(database).map((h) => h.id), [s3]);
	assert.equal(sqliteSegments(database).length, 1, "the last reference released the shared prefix");
	assert.equal(sqliteCount(database, "events"), 1, "only the surviving session's event remains");
	assert.equal(sqliteCount(database, "llm_calls"), 0, "derived rows of reclaimed Segments are gone");
	const check = new DatabaseSync(database);
	try {
		assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), [], "no dangling references");
	} finally {
		check.close();
	}
});

test("deleteSqliteSession is idempotent and refuses a missing database", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-am-sqlite-"));
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const database = createSqliteDatabase(root);
	const canonical = realpathSync(project);
	const sessionHeader = header(s3, canonical);
	addSqliteSession(database, { id: s3, header: sessionHeader, events: ["turn/start"] });
	const env = buildSqliteRoot({ root, database, headers: [sessionHeader] });
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteSession(s3);
	const second = await deleteSqliteSession(env.persistence, s3);
	assert.deepEqual(second, { deleted: false, removedArchives: 0 }, "a repeated delete is a no-op");
	const unknown = await deleteSqliteSession(env.persistence, sUnknown);
	assert.equal(unknown.deleted, false);
	await assert.rejects(
		() => deleteSqliteSession({ sqlite: { path: join(root, "missing.sqlite") } }, s3),
		/missing; restore it/
	);
});

test("a schema-version mismatch fails the SQLite delete without touching rows or accounting", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-am-sqlite-"));
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const database = createSqliteDatabase(root);
	const canonical = realpathSync(project);
	const sessionHeader = header(s1, canonical);
	addSqliteSession(database, { id: s1, header: sessionHeader, events: ["turn/start"] });
	publishRoutes(root, [sessionHeader]);
	const env = buildSqliteRoot({
		root,
		database,
		headers: [sessionHeader],
		workspaces: { [A]: { path: canonical, title: "proj", sessionIds: [s1] } },
		archived: [s1]
	});
	const registry = await mountWorkspaceRegistry(env);
	const db = new DatabaseSync(database);
	db.exec("PRAGMA user_version = 99");
	db.close();
	await assert.rejects(() => registry.deleteSession(s1), /not the schema this plugin supports/);
	assert.deepEqual(sqliteHeaders(database).map((h) => h.id), [s1], "the Session row survives the refused delete");
	assert.equal(existsSync(routePath(root, s1)), true, "the routing record survives the refused delete");
	assert.deepEqual(env.table.get(A).sessionIds, [s1], "accounting is untouched");
	assert.deepEqual(env.global.archivedSessionIds, [s1], "the archive marker is untouched");
});
