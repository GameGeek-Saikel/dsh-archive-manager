<h1 align="center">DSH Archive Manager</h1>
<p align="center"><img src="docs/assets/banner-archive-manager.svg" alt="DSH Archive Manager banner" width="100%"/></p>

<p align="center">
  <strong>English</strong>
  &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
</p>

**DSH Archive Manager** adds **permanent session deletion** to the DeepSeek Harness (DSH) Web GUI: the stored transcript, workspace accounting, archive/pin markers, projection-cache row, derived subagent sessions, and spill data all go, and the sidebar updates live.

DSH itself owns archived sessions — `WorkspaceRegistry.archiveSession` / `unarchiveSession`, the archived-row filter (hide / show / only), archived row styling, pinning, and the session activity gate. This plugin therefore **does not fork or replace any browser surface**: it leaves the official `ui-workspace` row exactly where the composition put it and contributes one row-menu action plus its confirmation dialog into the official sidebar.

- Host half (internal `dsh-archive-manager-workspace` / `dsh-archive-manager-projcache`): `WorkspaceRegistry` and `SessionProjectionCache` subclasses that add `deleteSession` and `delete(id)` / `whenIdle()`, exposed as a Typert Remote endpoint.
- Client half (internal `dsh-archive-manager-client`): a small browser bundle contributing one structured `contextMenus` action (the destructive "Delete session" entry, rendered below Archive) with its keyed trash icon and `Delete session` command, plus a frame-wide `shell.overlay` confirmation dialog, in Simplified Chinese and English.

The plugin ships as a **single npm package** (`@gamegeek-saikel/dsh-archive-manager`) containing the three implementations as internal submodules. Its `cordis.patch.yml` substitutes the two host rows it extends and inserts its own rows. **Official package files are never modified.**

---

## Installation

### Published package (recommended)

```bash
npx @deepseek-ai/dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager
```

That installs the npm `latest` tag. The plugin publishes on the same three npm channels (`latest`, `next`, `alpha`) DSH itself uses, and a build only runs on the DSH line it was built for, so install the channel that matches your runtime:

| npm dist-tag | Tracks | Install command |
| --- | --- | --- |
| `latest` | the current DSH release line | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager` |
| `next` | the upcoming DSH release line | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager@next` |
| `alpha` | alpha builds | `dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager@alpha` |

`npm dist-tag ls @deepseek-ai/dsh` shows which DSH version serves each line, and `npm view @gamegeek-saikel/dsh-archive-manager dist-tags` shows which plugin version serves it. A DSH runtime refuses to load a bundle whose peer ranges reject it, so picking the wrong channel fails the install outright rather than half-loading the plugin.

Then start DSH Web:

```bash
npx @deepseek-ai/dsh web
```

> If you have the DSH CLI installed globally, you can use `dsh` instead of `npx @deepseek-ai/dsh`.

This installs the single npm package through the DSH CLI, which applies the package's root `cordis.patch.yml` (disables the stock `workspace` and `session-projection-cache` rows; inserts `workspace-archive-manager`, `session-projection-cache-archive-manager`, and `ui-workspace-archive-manager`). The stock `ui-workspace` row is left enabled.

The plugin declares and is verified against DSH `^0.4.1-alpha.1` in `engines.dsh`, which alone decides compatibility: the harness refuses the bundle when the running runtime falls outside that range, so a version built for one line is never loaded into another. Its `@deepseek-ai/dsh*` peer ranges still name the release line it is built and tested against.

## Overview

DSH 0.4.1-alpha.1 ships permanent deletion in `WorkspaceRegistry` for backends that support it, but its Web UI still offers no delete action and the shipped deletion leaves the projection cache and session-scoped spill data behind. A live session must be flushed and detached first (or the browser keeps a composer bound to a session that no longer exists), and the projection cache writes one final checkpoint on disposal, which would resurrect a row deleted too early.

**Archive Manager** solves this with one small, disciplined layer:

- **One serialized deletion flow** — `deleteSession` runs inside the registry's operation queue. On JSONL it flushes and detaches the deletion set's live sessions, delegates the durable removal to DSH's `WorkspaceRegistry.deleteSession` (session-stop dispatch, write reservations, subagent and side-conversation cascade, `workspace/session-deleted` announcement), then waits for the projection cache's dispose write-behind (`whenIdle`), deletes the cache rows and spill data, and relays removal frames for cold sessions. On SQLite, where DSH refuses deletion, the plugin's own fallback removes the rows and routing records, clears archive and pin markers, removes workspace accounting, deletes cache rows, and cascades descendants. Every failing step is idempotent and re-runnable, so a retry heals a half-delete; a retry of an already completed delete reports the session as unknown, the shipped error contract the browser already handles.
- **No duplicated UI** — archived sessions, their filter, their styling, and unarchiving stay entirely with the official `ui-workspace` surface; this plugin adds only the action DSH does not have.

## Key Properties

| Property | Value |
|---|---|
| Scope | Permanent session deletion (action + confirmation + host flow) |
| Delivery | Single npm package; official packages untouched; web-profile patch layer (`cordis.patch.yml`) |
| Install / rollback | `npx @deepseek-ai/dsh plugin --profile web add @gamegeek-saikel/dsh-archive-manager` / `... remove ...` |
| Remote API | Typert endpoint `workspaceRegistry/deleteSession`; legacy `/api/workspace.*` untouched |
| Inheritance | Archive / unarchive / pin / activity gate are the shipped `WorkspaceRegistry` methods, unmodified |
| Delete semantics | Permanent; live session flush → detach → `session/disposed`; cache write-behind awaited before row delete; subagent children cascade (origin `subagent` only — fork branches never) |
| Persistence backends | JSONL transcript directories; SQLite Segment store (`dsh-session-persistence-sqlite`, schema 3) |
| UI surfaces | One structured `contextMenus` action (icon + command) + one `shell.overlay` dialog |
| Locale | Simplified Chinese (source) + English |
| Tests | 29 cases across 3 `node:test` suites (host + SQLite, client bundle, client remote) |

## Usage

Once installed and restarted:

| Surface | Description |
|---|---|
| Session row menu | A destructive "Delete session" entry at the menu's bottom, below Archive (`afterContent`, order 700), with a trash icon and its own shortcut |
| Delete dialog | Body-portaled confirmation: what is removed, the fork-branch carve-out, a pending state, and a failure that keeps the dialog open with the Host's message |
| Live session delete | Composer greys out, row disappears, UI does not crash |
| Archived sessions | Unchanged: the official filter (hide / show / only), styling, guarding, and unarchive still own them |

### Restart verification checklist

1. A session row's "..." menu shows "Delete session" **below** the shipped Archive row, separated by a hairline, with a trash icon and its shortcut label.
2. Confirming permanently removes the session with no disk residue:
   - JSONL backend: `~/.dsh\sessions\…\session-<id>\` no longer exists;
   - SQLite backend: `~/.dsh\sessions\.segments\sessions.sqlite` holds no row for the id (its `sessions`, `segments`, `segment_paths`, `events`, `cold_segments`, and derived rows are gone), and the routing record `.segments\<sha256(id)>.json` no longer exists;
   - `~/.dsh\storages\workspace.json` — `global.archivedSessionIds`, `global.pinnedSessionIds`, and every workspace's `sessionIds` no longer contain the id;
   - `~/.dsh\storages\session_projcache.json` — `tables.sessions` no longer contains the id.
3. Cancelling leaves everything untouched.
4. Deleting the currently open session greys the composer and removes the row without crashing.
5. A session with subagent children deletes its children with it; a **fork branch** of the same session survives.
6. The official archive flow still works: hide / show / only-archived filter, archived row styling, archived click guard, unarchive, pin / unpin.
7. Both locales render correctly (switch the browser language and reload).

## How It Works

### Host half — workspace (`dsh-archive-manager-workspace`)

`ArchiveWorkspaceRegistry extends WorkspaceRegistry` (same service name `workspaceRegistry`, same accounting invariants, every shipped method inherited) and adds exactly one method:

- `deleteSession(sessionId)` — the serialized permanent deletion described in the overview: validate → flush → detach/`session/disposed` → `whenIdle` → remove the persisted session (JSONL transcript dir, or SQLite rows and routing record) → clear archive/pin markers → remove workspace accounting → delete cache row → rebuild the header index → best-effort cascade/spill. Private access used by the flow is listed under [Private-member adapters](#private-member-adapters).

`unarchiveSession`, `archiveSession`, `pinSession`, `unpinSession`, and `stopSessionActivity` are the shipped implementations and are deliberately **not** overridden.

The method is exported as a Typert Remote endpoint through the service's `typertRemote` binding plus a `Remote` marker. The browser reaches it through the standard typert gateway path, keeping the legacy `/api/workspace.*` gateway untouched.

### Host half — projection cache (`dsh-archive-manager-projcache`)

`ArchiveProjectionCache extends SessionProjectionCache` (same service name `sessionProjectionCache`, same `session_projcache` domain, same fail-soft write path) and adds:

- `delete(id)` — permanently removes one session's cached projection row through the public `session_projcache` domain handle (`storageDomain.get('session_projcache').table('sessions').delete`).
- `whenIdle()` — resolves once every in-flight checkpoint write has settled. Session disposal triggers one final write-behind; the deletion flow must wait for it to land *before* deleting the row, otherwise the row is written back after deletion and resurrects the cache entry.

### Private-member adapters

All private access to shipped services lives in `dsh-archive-manager-workspace/lib/adapters.js`; each adapter names the member, the DSH 0.4.1-alpha.1 source location, and the public alternative that was checked first. The shipped JSONL deletion path uses only public API; these adapters serve the SQLite fallback:

| Adapter | Private member | Why no public path exists |
|---|---|---|
| `enqueueRegistryOperation` | `WorkspaceRegistry.enqueueOperation` | No generic queue hook; the deletion must serialize with archive/pin/create/delete. |
| `workspaceState` / `setWorkspaceState` | `requireState` / `setState` | The archive and pin sets are written in one durable state write; the public mutators enqueue and would deadlock inside the queue. |
| `rebuildSessionHeaderIndex` | `replaceHeaderIndex` | No public write path into the header index; the listing it is rebuilt from is public. |
| `detachLiveSession` | `SessionStore.liveEntryFor` + `detachEntered` | `enter()` returns a detach disposer the store never hands out, and the `SessionStore` / `Session` interfaces have no detach or dispose call. |
| `sqliteStoreOf` | `SqliteSessionPersistence.sqlite` | The persistence seam has no backend-identity member and no public delete. |

Everything else uses public API: `sessions.flush`, `workspace.detachSession`, `storageDomain.get(name).table(...)`, and `sessionPersistence.stat`/`list`. Each adapter throws a named error when its member disappears, so an incompatible upgrade fails the delete instead of silently skipping a step.

### SQLite support and schema risk

DSH 0.3 and later can persist sessions in the SQLite Segment store instead of JSONL. That backend exposes no public delete — `SessionPersistence` has `create`/`open`/`flush`/`stat`/`list` only, and the Segment rows are guarded by append-only triggers. With the user-approved internal connection, `dsh-archive-manager-workspace/lib/sqlite.js` deletes one session in a single `BEGIN IMMEDIATE` transaction on the database file:

- it waits on the provider's 5 s busy timeout and takes no exclusive lock, so a running Host keeps writing other sessions under WAL;
- it deletes the `sessions` row, then every row that references the segments no surviving session reaches (`events`, `segment_paths`, `cold_segments`, derived tables), then those segments — a fork child's shared prefix is kept until its last referencing session is gone, and the same pass reclaims what an earlier cascade left behind;
- it temporarily drops the schema's DELETE-blocking triggers inside that transaction and recreates them verbatim before `COMMIT`; a rollback or crash restores them with the rest of the transaction, and the write lock keeps every other writer out of the window;
- after the commit it removes the session's routing record (`.segments/<sha256(id)>.json`), its cold archive files, and its write-lock directories. A leftover routing record would make the backend refuse every `list()`, so that removal is not best-effort.

**Risk boundary.** This depends on the backend's internal schema, which is not a public contract. The plugin verifies `application_id` (`0x44535043`) and `user_version` (`3`) and refuses with the database unchanged on any other value, so a DSH upgrade that changes the schema disables deletion (fail-closed) instead of corrupting storage. On a schema change, update `SCHEMA_VERSION` and the table/trigger expectations in `lib/sqlite.js` plus the pinned schema in `test/host.test.mjs`, then re-run the suite. The private field that reaches the store (`persistence.sqlite.path`) is isolated in `lib/adapters.js`.

### Client half (`dsh-archive-manager-client`)

A hand-written, self-registering bundle (`window.__ModuleLoader__.load({ id, factory })`) that requires only the shell's platform seed table (`react` 19, `@deepseek-ai/dsh-client-ui-primitives`). It contributes:

- `ctx.contextMenus.register` — one `session`-target action (`danger`, `separatorBefore`, `afterContent`, order 700, `commandId: archiveManager.deleteSession`) that raises the request, its icon through the keyed `contextMenu.icon` slot, and the `archiveManager.deleteSession` command registered through `ctx.shortcuts`;
- `sidebar.workspaces.session.menu.item` — no longer used: that legacy slot always renders before Archive;
- `shell.overlay` — the frame-wide `Modal` confirmation, so the dialog outlives the menu row that opened it;
- `ARCHIVE_MANAGER_REMOTE` — the `workspaceRegistry/deleteSession` descriptor, whose strict codecs follow the generated `{ mode: 'strict', typeSymbol, create() }` contract with dependency-free shims (no second zod copy in the bundle).

The `apply` fiber is async: it `$mount`s the Remote contribution before registering slots, then reads `ctx.get("remote:workspaceRegistry")` explicitly (declaring `remote:workspaceRegistry` in inject would deadlock with the same fiber performing the mount).

## Project Structure

```
dsh-archive-manager/
  package.json                    # Single npm package @gamegeek-saikel/dsh-archive-manager
  lib/index.js                    # Root host entry (empty apply; client via dsh.client)
  cordis.patch.yml                # DSH bundle patch (substitutes the two extended host rows)
  scripts/check-package.mjs       # Publish preflight (pnpm build)
  README.md / README.zh-CN.md     # Bilingual docs
  test/                           # node:test suites (29 cases)
    host.test.mjs                 # Registry + projcache behavior, typert gateway E2E
    client.test.mjs               # Client bundle surfaces + Remote descriptor + store
    client-remote.test.mjs        # Client Remote $mount / ctx.get integration
  dsh-archive-manager-workspace/  # Internal: WorkspaceRegistry subclass + Remote method
    lib/index.js                  #   Deletion flow (public APIs + adapters)
    lib/adapters.js               #   The only private-member access
    lib/sqlite.js                 #   SQLite Segment-store row deletion
  dsh-archive-manager-projcache/  # Internal: SessionProjectionCache subclass (delete/whenIdle)
    lib/index.js
  dsh-archive-manager-client/     # Internal: deletion UI bundle
    lib/index.js                  #   Host plugin body (empty apply)
    lib/client.js                 #   Browser bundle
    PATCHES.md                    #   Fork/extension notes
```

## Development

There is no compile step — the package is plain ESM. `pnpm build` runs a lightweight publish preflight (`scripts/check-package.mjs`) that verifies the single-package structure.

The self-tests resolve the same `@deepseek-ai` packages the runtime mounts, installed from the branch's declared DSH line:

```powershell
pnpm install  # the branch's DSH line
pnpm build    # publish preflight
pnpm test     # node:test suites
```

The suites cover: the inherited shipped archive/unarchive/pin behavior, unknown-id errors and retry-safe persistence removal, accounting + archive/pin marker cleanup, transcript-directory removal, live-session flush → detach → `session/disposed`, `whenIdle`-before-row-delete ordering, subagent cascade (origin `subagent` only — fork branches with `parentSession` are never cascade-deleted), the intact legacy API surface, projcache delete/whenIdle timing, the typert gateway claim + dispatch end to end, the client bundle's Remote descriptor and store, and a real `$mount` + `connection.rpc.call` integration against the shipped registry/gateway bundles. `.github/workflows/compat.yml` runs on every push to `main`, `next`, or `alpha` (only the pushed channel), and manual dispatch sweeps all three channels. There is no schedule. SQLite deletion runs against a temporary database built from the backend's schema 3 (pinned in the test): it asserts the target session's rows are gone, a shared fork prefix and other sessions survive, the routing record is removed, a repeated delete is a no-op, and a schema mismatch leaves both the rows and the accounting untouched.

## Documentation

- [`dsh-archive-manager-client/PATCHES.md`](dsh-archive-manager-client/PATCHES.md) — what the client bundle contributes and why the Typert Remote path is used instead of extending `/api/workspace.*`
- [`README.zh-CN.md`](README.zh-CN.md) — 简体中文版本

## License

This repository (source, tests, README, and the DSH plugin bundle shape) is licensed under the **MIT License** — see [`LICENSE`](LICENSE).

Copyright (c) 2026 Saikel-Orado-Liu aka GameGeek-Saikel