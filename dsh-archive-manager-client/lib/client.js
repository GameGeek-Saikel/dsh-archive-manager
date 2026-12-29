window.__ModuleLoader__.load({
	id: "@gamegeek-saikel/dsh-archive-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		//#region dsh-archive-manager: locale + Remote contribution
		/** Dictionary namespace owned by this bundle. */
		const NS = "archiveManager";
		const zh = {
			"menu.deleteSession": "删除会话",
			"shortcut.noSession": "请先选择一个会话",
			"dialog.title": "删除会话",
			"dialog.desc": "此操作不可撤销：会话记录、工作区记账、归档标记与投影缓存都会被永久删除；该会话派生的子代理会话与侧边会话一并删除。",
			"dialog.warning": "分叉出的会话是独立会话，不会被一并删除。",
			"dialog.confirm": "永久删除",
			"dialog.cancel": "取消",
			"dialog.close": "关闭",
			"dialog.pending": "删除中…",
			"dialog.failed": "删除失败：{error}"
		};
		const en = {
			"menu.deleteSession": "Delete session",
			"shortcut.noSession": "Select a session first",
			"dialog.title": "Delete session",
			"dialog.desc": "This cannot be undone: the session log, its workspace accounting, its archive marker, and its projection-cache row are permanently removed. Subagent sessions and side conversations derived from it are deleted too.",
			"dialog.warning": "Forked sessions are independent and are never deleted with it.",
			"dialog.confirm": "Delete permanently",
			"dialog.cancel": "Cancel",
			"dialog.close": "Close",
			"dialog.pending": "Deleting…",
			"dialog.failed": "Delete failed: {error}"
		};
		/**
		* Strict codec shims for the Remote descriptor. The generated
		* contract is `{ mode: "strict", typeSymbol, create() }`, where `create`
		* is the lazy schema factory the Host reflects from; the Client only
		* validates that shape (the Host owns wire validation), so a tiny
		* hand-written schema keeps a second zod copy out of this bundle.
		*/
		const sessionIdSchema = {
			parse(value) {
				if (typeof value !== "string" || value.length === 0) throw new TypeError(`sessionId must be a non-empty string, got ${String(value)}`);
				return value;
			}
		};
		const deletedSchema = {
			parse(value) {
				if (typeof value !== "object" || value === null || Array.isArray(value) || value.deleted !== true) throw new TypeError("deleted must be true");
				return value;
			}
		};
		/**
		* Client contribution for the host `workspaceRegistry.deleteSession`
		* Remote method added by `dsh-archive-manager-workspace`. Mounted through
		* `ctx.remote.$mount`; calls ride the typert gateway and reach the
		* official host service, so the legacy `/api/workspace.*` gateway stays
		* untouched. DSH ships archive/unarchive itself, so this
		* contribution declares nothing else.
		*/
		const ARCHIVE_MANAGER_REMOTE = {
			package: "@gamegeek-saikel/dsh-archive-manager",
			descriptors: [
				{
					id: "@gamegeek-saikel/dsh-archive-manager#workspaceRegistry/deleteSession",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "deleteSession",
					invocation: { kind: "direct" },
					parameters: [{
						name: "sessionId",
						wire: "sessionId",
						source: "json",
						codec: { mode: "strict", typeSymbol: "@deepseek-ai/dsh-session/types#SessionId", create: () => sessionIdSchema }
					}],
					result: {
						mode: "strict",
						typeSymbol: "@gamegeek-saikel/dsh-archive-manager/types#Deleted",
						create: () => deletedSchema
					},
					sourceLocation: { file: "@gamegeek-saikel/dsh-archive-manager/dsh-archive-manager-workspace/lib/index.js", line: 1, column: 1 }
				}
			]
		};
		//#endregion
		//#region dsh-archive-manager: pending-deletion store
		/**
		* The one piece of state the two contributions share: a row's menu closes
		* with the click that starts the flow, so the confirmation lives in a
		* frame-wide overlay entry and reads the request from here instead of from
		* a parent that is already unmounting.
		*/
		let pending = null;
		const listeners = /* @__PURE__ */ new Set();
		function getPending() {
			return pending;
		}
		function setPending(sessionId) {
			if (pending === sessionId) return;
			pending = sessionId;
			for (const listener of [...listeners]) listener();
		}
		function subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}
		/** Subscribe one component to the pending request. */
		function usePending() {
			// The server snapshot is the same synchronous read, so the surfaces
			// stay renderable outside a browser (tests, SSR shells).
			return react.useSyncExternalStore(subscribe, getPending, getPending);
		}
		//#endregion
		//#region dsh-archive-manager: surfaces
		/** Keyed icon the Session menu entry renders through `contextMenu.icon`. */
		const DELETE_ICON_KEY = "archive-manager.deleteSession";
		/** Command id the entry displays and the shortcut service dispatches. */
		const DELETE_COMMAND_ID = "archiveManager.deleteSession";
		/**
		* The Session the shortcuts act on: the one a main Conversation retains,
		* the same row the shipped Session commands resolve.
		* @param ctx - client root context carrying the Session list.
		* @returns the retained row, or undefined when no Session is open.
		*/
		function currentSession(ctx) {
			const rows = ctx.sessions.list.getSnapshot().byId;
			return Object.values(rows).find((row) => ((row.retainedBy ?? {}).mainView ?? 0) > 0);
		}
		/**
		* The frame-wide confirmation. `Modal` portals itself to the body, so the
		* dialog outlives the menu row that raised it; a failed deletion keeps the
		* dialog open with the Host's message.
		*/
		function DeleteSessionDialog({ deleteSession, t }) {
			const sessionId = usePending();
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState(null);
			if (sessionId === null) return null;
			const dismiss = () => {
				if (busy) return;
				setError(null);
				setPending(null);
			};
			const confirm = () => {
				setBusy(true);
				setError(null);
				void Promise.resolve().then(() => deleteSession(sessionId)).then(() => {
					setBusy(false);
					setPending(null);
				}, (cause) => {
					setBusy(false);
					setError(cause instanceof Error ? cause.message : String(cause));
				});
			};
			const footer = [
				react.createElement(_deepseek_ai_dsh_client_ui_primitives.Button, {
					key: "cancel",
					variant: "outline",
					disabled: busy,
					onClick: dismiss
				}, t("dialog.cancel")),
				react.createElement(_deepseek_ai_dsh_client_ui_primitives.Button, {
					key: "confirm",
					variant: "primary",
					disabled: busy,
					onClick: confirm
				}, busy ? t("dialog.pending") : t("dialog.confirm"))
			];
			return react.createElement(_deepseek_ai_dsh_client_ui_primitives.Modal, {
				open: true,
				onClose: dismiss,
				closeLabel: t("dialog.close"),
				title: t("dialog.title"),
				description: t("dialog.desc"),
				footer
			}, react.createElement("div", null, react.createElement("p", null, t("dialog.warning")), error === null ? null : react.createElement("p", { role: "alert" }, t("dialog.failed", { error }))));
		}
		//#endregion
		//#region dsh-archive-manager: plugin body
		/** Services required for the locale, the Remote mount, the menu, and its shortcut. */
		const inject = ["contextMenus", "shortcuts", "sessions", "slots", "locale", "remote"];
		/** One Remote call through the namespace this plugin mounted. */
		async function callDelete(ctx, sessionId) {
			// `ctx.get` rather than a property chain: this fiber performs the
			// `$mount` itself, so declaring `remote:workspaceRegistry` in inject
			// would make the fiber wait for what it is about to install.
			const registry = ctx.get("remote:workspaceRegistry");
			if (registry === void 0) throw new Error("archive-manager: the workspaceRegistry Remote namespace is not mounted");
			const result = await registry.deleteSession(sessionId);
			if (result.ok !== true) throw result.error;
			return result.value;
		}
		/**
		* Register the dictionaries, mount the deletion Remote, and contribute the
		* row action plus its frame-wide confirmation. DSH's own workspace
		* UI owns archived rows and unarchiving, so nothing here duplicates it.
		* @param ctx - client root context.
		* @returns disposer that withdraws the Remote contribution.
		*/
		async function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "archive-manager: dictionaries");
			const t = ctx.locale.bind(NS);
			const unmount = await ctx.remote.$mount(ARCHIVE_MANAGER_REMOTE);
			// The entry is a structured contribution, not a `sidebar.workspaces.
			// session.menu.item` component: that legacy Slot always renders BEFORE
			// the shipped Archive action, so only `afterContent` with a later order
			// seats permanent deletion below Archive at the menu's bottom.
			ctx.effect(() => ctx.contextMenus.register({
				id: DELETE_COMMAND_ID,
				target: "session",
				order: 700,
				observe: () => [ctx.locale],
				resolve: (session) => [{
					id: "delete",
					label: t("menu.deleteSession"),
					icon: { key: DELETE_ICON_KEY },
					danger: true,
					separatorBefore: true,
					afterContent: true,
					commandId: DELETE_COMMAND_ID,
					run: () => {
						setPending(session.sessionId);
					}
				}]
			}), "archive-manager: delete menu action");
			// The keyed icon the entry above renders (`contextMenu.icon`), shared
			// with the shipped workspace delete so both read as the same action.
			ctx.slots.inject("contextMenu.icon", function* () {
				const Icon = _deepseek_ai_dsh_client_ui_primitives.IconTrashOutlineRegular;
				if (typeof Icon === "function") yield ctx.slots.register({ name: "contextMenu.icon", key: DELETE_ICON_KEY }, Icon);
			});
			// The same command the menu displays beside its label. Deleting always
			// goes through the confirmation dialog, so the binding never destroys
			// anything on its own.
			ctx.effect(() => ctx.shortcuts.register({
				id: DELETE_COMMAND_ID,
				label: () => t("menu.deleteSession"),
				aliases: ["delete session", "remove session", "删除会话"],
				defaults: {
					// macOS keeps Cmd+Option+D free for the Dock; Windows/Linux and the
					// Web build match the row's other commands on Ctrl+Alt.
					"desktop:macos": { code: "KeyD", modifiers: ["primary", "shift"] },
					"desktop:windows": { code: "KeyD", modifiers: ["primary", "alt"] },
					"desktop:linux": { code: "KeyD", modifiers: ["primary", "alt"] },
					"web:macos": { code: "KeyD", modifiers: ["primary", "shift"] },
					"web:windows": { code: "KeyD", modifiers: ["primary", "alt"] }
				},
				regions: ["page", "editable"],
				modals: ["sidebar"],
				resolve: () => {
					const session = currentSession(ctx);
					return session === undefined
						? { status: "blocked", reason: t("shortcut.noSession") }
						: { status: "handled", run: () => { setPending(session.id); } };
				}
			}), "archive-manager: delete shortcut");
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "@gamegeek-saikel/dsh-archive-manager/delete-dialog",
				locale: NS,
				inject: () => ({ deleteSession: (sessionId) => callDelete(ctx, sessionId) })
			}, DeleteSessionDialog));
			return () => {
				setPending(null);
				unmount();
			};
		}
		//#endregion
		module.exports = {
			NS,
			inject,
			apply,
			__test: {
				zh,
				en,
				ARCHIVE_MANAGER_REMOTE,
				getPending,
				setPending,
				subscribe,
				usePending,
				callDelete,
				currentSession,
				DELETE_ICON_KEY,
				DELETE_COMMAND_ID,
				DeleteSessionDialog
			}
		};
		return module.exports;
	}
});
