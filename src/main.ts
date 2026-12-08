import { Notice, Plugin, TFile } from "obsidian";
import { DEFAULT_SETTINGS, GoogleSyncSettings, GoogleSyncSettingTab } from "./settings";
import { HttpFn } from "./google/http";
import { obsidianHttp } from "./google/transport";
import { DEFAULT_SCOPES, GoogleAuth, OAuthConfig, TokenSet, TokenStore } from "./google/auth";
import { CalendarListEntry, GoogleCalendarClient } from "./google/calendar";
import { GoogleTasksClient, TaskListEntry } from "./google/tasks";
import { SyncRouter } from "./sync/router";
import { Lifecycle } from "./sync/lifecycle";
import { GoogleImporter } from "./sync/importer";
import { SyncSuppressor } from "./sync/suppression";
import { BaselineStore, GoogleBody } from "./sync/baseline";
import { registerCommands } from "./commands";
import { TaskScheduleModal } from "./task-schedule-modal";
import { linkedTaskMcpId, taskScheduleDay, withRemoteTaskSchedule } from "./sync/task-schedule";
import { ObsidianVaultPort } from "./vault/obsidian-port";
import { canReadTaskScheduleAtPath } from "./sync/frontmatter";
import { friendlyAuthError } from "./google/auth-errors";
import { checkCredentialFields, checkBridgeResponse, formatCheck } from "./setup-checks";

interface PersistedData {
    settings: GoogleSyncSettings;
    tokens: TokenSet | null;
    lastLifecycleRun?: number;
    /** Per-note last-pushed/imported Google bodies (the diff-patching baselines). */
    baselines?: Record<string, GoogleBody>;
}

const DEBOUNCE_MS = 750;
const SETTINGS_SAVE_DEBOUNCE_MS = 500;
// How long to ignore vault events for a note the plugin just wrote. Must comfortably outlast
// the debounce plus any same-tick rewrite by another plugin (e.g. Templater's "trigger on file
// creation"), so an import can't echo back into sync and overwrite the real Google item.
const SYNC_SUPPRESS_MS = 15_000;
const LIFECYCLE_CHECK_MS = 60 * 60 * 1000; // hourly tick
const LIFECYCLE_MIN_INTERVAL_MS = 23 * 60 * 60 * 1000; // ~daily

/**
 * Google Calendar/Tasks sync, desktop + iOS. Google is the source of truth for existence:
 * imports pull events/tasks into the vault, edits to linked notes patch back, and nothing
 * here ever creates or deletes a Google object. main.ts only wires lifecycle + services;
 * logic lives in src/google and src/sync.
 */
export default class GoogleSyncPlugin extends Plugin {
    settings: GoogleSyncSettings = { ...DEFAULT_SETTINGS };
    private tokens: TokenSet | null = null;
    private auth!: GoogleAuth;
    private calendar!: GoogleCalendarClient;
    private tasks!: GoogleTasksClient;
    private port!: ObsidianVaultPort;
    private router!: SyncRouter;
    private lifecycle!: Lifecycle;
    private importer!: GoogleImporter;
    private lastLifecycleRun = 0;
    private baselines: Record<string, GoogleBody> = {};
    private suppressor = new SyncSuppressor(SYNC_SUPPRESS_MS);
    private timers = new Map<string, number>();
    private settingsSaveTimer: number | null = null;
    private settingsSavePending: Promise<void> | null = null;
    private importInFlight: Promise<void> | null = null;
    /** Late-bound HTTP transport, used by bridge-URL verification. */
    private http!: HttpFn;

    async onload(): Promise<void> {
        await this.loadAll();

        // Late-bound transport so e2e can inject a mock after load.
        this.http = (req) => {
            const injected = (window as unknown as { __gsyncHttp?: HttpFn }).__gsyncHttp;
            return (typeof injected === "function" ? injected : obsidianHttp)(req);
        };

        this.auth = new GoogleAuth(this.http, () => this.oauthConfig(), this.tokenStore());
        const tokenProvider = () => this.auth.getAccessToken();
        this.calendar = new GoogleCalendarClient(this.http, tokenProvider);
        this.tasks = new GoogleTasksClient(this.http, tokenProvider);
        const suppress = (path: string) => this.suppressor.suppress(path, Date.now());
        const notice = (m: string) => {
            new Notice(m);
        };
        this.port = new ObsidianVaultPort(this.app);
        const baselines = this.baselineStore();
        this.router = new SyncRouter(
            this.port,
            this.calendar,
            this.tasks,
            () => this.settings,
            baselines,
            notice,
            suppress,
        );
        this.lifecycle = new Lifecycle(this.port, this.tasks, () => this.settings, notice);
        this.importer = new GoogleImporter(
            this.port,
            this.calendar,
            this.tasks,
            () => this.settings,
            suppress,
            baselines,
        );

        this.addSettingTab(new GoogleSyncSettingTab(this.app, this));
        registerCommands(this);
        this.registerObsidianProtocolHandler(
            "google-sync",
            (params) => void this.onOAuthCallback(params),
        );
        this.registerVaultEvents();
        this.registerInterval(
            window.setInterval(() => void this.maybeRunLifecycle(), LIFECYCLE_CHECK_MS),
        );
        this.app.workspace.onLayoutReady(() => {
            // Run the startup import first, THEN the standalone lifecycle. Firing both
            // concurrently let the lifecycle scan before the import had written any notes —
            // it would archive nothing and still consume the ~daily interval, so nothing
            // got archived until the next day.
            void this.importOnStartup().finally(() => void this.maybeRunLifecycle());
        });

        // Pre-build the OAuth consent URL so Connect (including from the command
        // palette, which never opens settings) can open the browser synchronously
        // inside the tap — iOS blocks a post-await window.open.
        this.prepareConnect();
    }

    onunload(): void {
        for (const id of this.timers.values()) window.clearTimeout(id);
        this.timers.clear();
        if (this.settingsSaveTimer !== null) {
            window.clearTimeout(this.settingsSaveTimer);
            this.settingsSaveTimer = null;
            void this.saveAll();
        }
    }

    // ---- persistence (settings + tokens together in data.json) ----

    private async loadAll(): Promise<void> {
        const data = (await this.loadData()) as Partial<PersistedData> | null;
        this.settings = { ...DEFAULT_SETTINGS, ...(data?.settings ?? {}) };
        this.tokens = data?.tokens ?? null;
        this.lastLifecycleRun = data?.lastLifecycleRun ?? 0;
        this.baselines = data?.baselines ?? {};
    }

    private async saveAll(): Promise<void> {
        const data: PersistedData = {
            settings: this.settings,
            tokens: this.tokens,
            lastLifecycleRun: this.lastLifecycleRun,
            baselines: this.baselines,
        };
        await this.saveData(data);
    }

    /** Baselines live in data.json; writes are debounced through the settings-save timer. */
    private baselineStore(): BaselineStore {
        return {
            get: async (path) => this.baselines[path],
            set: async (path, body) => {
                this.baselines[path] = body;
                this.scheduleSaveSettings();
            },
        };
    }

    async saveSettings(): Promise<void> {
        await this.saveAll();
    }

    /**
     * Debounced settings save. Coalesces rapid changes (e.g. each keystroke in a text input)
     * into a single disk write — without this Obsidian Sync would upload data.json on every
     * character and hang the renderer.
     */
    scheduleSaveSettings(): void {
        if (this.settingsSaveTimer !== null) window.clearTimeout(this.settingsSaveTimer);
        this.settingsSaveTimer = window.setTimeout(() => {
            this.settingsSaveTimer = null;
            this.settingsSavePending = this.saveAll().finally(() => {
                this.settingsSavePending = null;
            });
        }, SETTINGS_SAVE_DEBOUNCE_MS);
    }

    /** Flush any pending debounced settings save. Call when leaving the settings tab. */
    async flushPendingSettingsSave(): Promise<void> {
        if (this.settingsSaveTimer !== null) {
            window.clearTimeout(this.settingsSaveTimer);
            this.settingsSaveTimer = null;
            this.settingsSavePending = this.saveAll().finally(() => {
                this.settingsSavePending = null;
            });
        }
        if (this.settingsSavePending) await this.settingsSavePending;
    }

    private tokenStore(): TokenStore {
        return {
            load: async () => this.tokens,
            save: async (t) => {
                this.tokens = t;
                await this.saveAll();
            },
        };
    }

    private oauthConfig(): OAuthConfig {
        return {
            clientId: this.settings.clientId,
            clientSecret: this.settings.clientSecret,
            redirectUri: this.settings.redirectUri,
            scopes: DEFAULT_SCOPES,
        };
    }

    // ---- public API used by settings tab + commands ----

    /**
     * Pre-build the PKCE material so {@link connect} can open the browser
     * synchronously inside the click. iOS (Obsidian mobile) only honours
     * window.open during the user-gesture call stack, so we can't await here.
     * Called from the settings render; only touches in-memory auth state.
     */
    prepareConnect(): void {
        if (!this.settings.clientId || !this.settings.redirectUri) return;
        this.auth.prepare().catch((e: unknown) => {
            console.error("[google-sync] auth prepare failed", e);
        });
    }

    async connect(): Promise<void> {
        if (!this.settings.clientId || !this.settings.redirectUri) {
            new Notice("Set the OAuth client ID and redirect URL in settings first.");
            return;
        }
        // Open the consent page synchronously when settings pre-built the PKCE
        // material — iOS blocks window.open once we await. The await branch is the
        // desktop / not-yet-prepared fallback (Electron has no gesture rule).
        const { url } = this.auth.isPrepared()
            ? this.auth.authUrlFromPrepared()
            : await this.auth.beginAuth();
        window.open(url, "_blank");
        new Notice("Continue in your browser, then return to Obsidian.");
    }

    async disconnect(): Promise<void> {
        await this.auth.signOut();
        // signOut clears the prepared PKCE material — rebuild it so the next
        // Connect still opens synchronously on iOS.
        this.prepareConnect();
        new Notice("Disconnected from Google.");
    }

    isConnected(): Promise<boolean> {
        return this.auth.isConnected();
    }

    /**
     * Sync variant of isConnected() — reads the in-memory token without awaiting. Use
     * from the settings tab render so we don't have to mutate a Setting from a microtask
     * (which deadlocks Obsidian's renderer in 1.12.x when the Setting has child controls).
     */
    isConnectedSync(): boolean {
        return !!this.tokens?.refreshToken || (!!this.tokens && this.tokens.expiresAt > Date.now());
    }

    listCalendars(): Promise<CalendarListEntry[]> {
        return this.calendar.listCalendars();
    }

    listTaskLists(): Promise<TaskListEntry[]> {
        return this.tasks.listTaskLists();
    }

    /** Full preflight the user can run to verify real-account wiring end to end. */
    async validateSetup(): Promise<string> {
        const s = this.settings;
        const lines: string[] = checkCredentialFields(s).map(formatCheck);
        const mark = (ok: boolean, label: string) => lines.push(`${ok ? "[ok]" : "[--]"} ${label}`);

        const connected = await this.auth.isConnected();
        mark(
            connected,
            connected ? "connected to Google" : "not connected (run Connect to Google)",
        );

        if (connected) {
            try {
                const cals = await this.calendar.listCalendars();
                const found =
                    s.defaultCalendarId === "primary" ||
                    cals.some((c) => c.id === s.defaultCalendarId);
                mark(found, `calendar "${s.defaultCalendarId}" among ${cals.length} found`);
            } catch (e) {
                mark(false, `calendar check failed: ${(e as Error).message}`);
            }
            try {
                const lists = await this.tasks.listTaskLists();
                const found =
                    s.taskListId === "@default" || lists.some((l) => l.id === s.taskListId);
                mark(found, `task list "${s.taskListId}" among ${lists.length} found`);
            } catch (e) {
                mark(false, `task list check failed: ${(e as Error).message}`);
            }
        }
        return lines.join("\n");
    }

    async testConnection(): Promise<string> {
        try {
            await this.auth.getAccessToken();
            const cals = await this.calendar.listCalendars();
            return `Connection OK — ${cals.length} calendar(s) visible.`;
        } catch (e) {
            return `Connection failed: ${(e as Error).message}`;
        }
    }

    /** Fetch the redirect bridge URL and confirm it returns the expected HTML. */
    async verifyBridgeUrl(): Promise<string> {
        const url = this.settings.redirectUri.trim();
        if (!url) return "No redirect bridge URL set — paste one first.";

        try {
            const res = await this.http({
                url,
                method: "GET",
                headers: {},
            });
            const { message } = checkBridgeResponse(res.status, (res.text ?? "").toString());
            return message;
        } catch (e) {
            return `Could not reach the bridge URL: ${(e as Error).message}. Check that the URL is correct and the page is publicly accessible.`;
        }
    }

    async syncNow(confirmed = false): Promise<void> {
        if (!(await this.auth.isConnected())) {
            new Notice("Connect to Google first.");
            return;
        }
        try {
            const { synced, failed, blocked } = await this.router.syncAll({ confirmed });
            if (blocked.length) return; // the router already explained the guard
            new Notice(
                failed > 0
                    ? `Google sync: pushed ${synced} update(s), ${failed} failed (see console).`
                    : `Google sync: pushed ${synced} update(s).`,
            );
        } catch (e) {
            new Notice(`Google sync error: ${(e as Error).message}`);
        }
    }

    /** Dry run: list what a push would change, without sending anything to Google. */
    async previewPending(): Promise<void> {
        if (!(await this.auth.isConnected())) {
            new Notice("Connect to Google first.");
            return;
        }
        try {
            const pending = await this.router.previewAll();
            if (!pending.length) {
                new Notice("Google sync: everything is up to date — nothing to push.");
                return;
            }
            const lines = pending.map(
                (p) =>
                    `${p.path}: ${p.veto ? `BLOCKED (${p.veto})` : p.changedKeys.join(", ") || "(meet link request)"}`,
            );
            console.debug("[google-sync] pending updates:\n" + lines.join("\n"));
            new Notice(
                `Google sync: ${pending.length} note(s) have pending updates (details in console).`,
                8000,
            );
        } catch (e) {
            new Notice(`Google sync error: ${(e as Error).message}`);
        }
    }

    canImportTaskSchedule(file: TFile): boolean {
        const { eventsFolder, tasksFolder } = this.settings;
        return canReadTaskScheduleAtPath(file.path, eventsFolder, tasksFolder);
    }

    async openTaskSchedule(file: TFile): Promise<void> {
        const path = file.path;
        try {
            const original = await this.port.readFrontmatter(path);
            if (typeof original.googleId !== "string" || !original.googleId.trim()) {
                new Notice("Open a task note already imported from Google.");
                return;
            }
            const defaultList = this.settings.taskListId;
            const day = taskScheduleDay(original.due);
            const linkedId = linkedTaskMcpId(original, defaultList) ?? "";
            new TaskScheduleModal(this.app, file, this.http, day, linkedId, async (schedule) => {
                if (file.path !== path || !this.canImportTaskSchedule(file)) {
                    throw new Error("The note moved. Reopen it before importing its schedule.");
                }
                await this.app.fileManager.processFrontMatter(
                    file,
                    (current: Record<string, unknown>) => {
                        if (
                            current.googleId !== original.googleId ||
                            current.tasklist !== original.tasklist ||
                            (!current.tasklist && this.settings.taskListId !== defaultList) ||
                            current.due !== original.due ||
                            current.title !== original.title ||
                            current.googleTaskMcpId !== original.googleTaskMcpId ||
                            JSON.stringify(current.googleTaskMcpLink) !==
                                JSON.stringify(original.googleTaskMcpLink) ||
                            JSON.stringify(current.googleTaskSchedule) !==
                                JSON.stringify(original.googleTaskSchedule)
                        ) {
                            throw new Error("The note changed. Reopen the command before applying.");
                        }
                        const next = withRemoteTaskSchedule(current, schedule, defaultList);
                        this.suppressor.suppress(path, Date.now());
                        if (!("googleTaskSchedule" in next)) delete current.googleTaskSchedule;
                        delete current.googleTaskMcpId;
                        Object.assign(current, next);
                    },
                );
            }).open();
        } catch {
            new Notice("Could not open this Google task note.");
        }
    }

    async importFromGoogle(): Promise<void> {
        if (!(await this.auth.isConnected())) {
            new Notice("Connect to Google first.");
            return;
        }
        try {
            const { events, tasks, failed, orphaned, lifecycleCounts } =
                await this.runImportPipeline();
            const moved =
                lifecycleCounts.archived + lifecycleCounts.overdue + lifecycleCounts.completed;
            const lifecycleSuffix =
                moved > 0
                    ? ` Lifecycle moved ${lifecycleCounts.archived} archived, ${lifecycleCounts.overdue} overdue, ${lifecycleCounts.completed} completed.`
                    : "";
            const orphanSuffix =
                orphaned > 0 ? ` ${orphaned} note(s) filed to orphaned/ (deleted in Google).` : "";
            new Notice(
                failed > 0
                    ? `Google sync: imported ${events} event(s), ${tasks} task(s), ${failed} failed.${orphanSuffix}${lifecycleSuffix}`
                    : `Google sync: imported ${events} event(s) and ${tasks} task(s).${orphanSuffix}${lifecycleSuffix}`,
            );
        } catch (e) {
            new Notice(`Google sync import error: ${(e as Error).message}`);
        }
    }

    private async importOnStartup(): Promise<void> {
        if (!this.settings.importOnStartup) return;
        if (!(await this.auth.isConnected())) return;
        try {
            await this.runImportPipeline({ createOnly: true, lifecycleOnlyWhenAdded: true });
        } catch (e) {
            console.error("[google-sync] startup import failed", e);
        }
    }

    private async runImportPipeline(
        options: {
            createOnly?: boolean;
            lifecycleOnlyWhenAdded?: boolean;
        } = {},
    ): Promise<{
        events: number;
        tasks: number;
        failed: number;
        orphaned: number;
        lifecycleCounts: Awaited<ReturnType<Lifecycle["runOnce"]>>;
    }> {
        if (this.importInFlight) {
            await this.importInFlight;
            return {
                events: 0,
                tasks: 0,
                failed: 0,
                orphaned: 0,
                lifecycleCounts: { archived: 0, overdue: 0, completed: 0 },
            };
        }
        let result!: {
            events: number;
            tasks: number;
            failed: number;
            orphaned: number;
            lifecycleCounts: Awaited<ReturnType<Lifecycle["runOnce"]>>;
        };
        this.importInFlight = (async () => {
            const { events, tasks, failed, orphaned } = await this.importer.importAll({
                createOnly: options.createOnly,
            });
            const addedOrUpdated = events + tasks;
            const lifecycleCounts =
                options.lifecycleOnlyWhenAdded && addedOrUpdated === 0
                    ? { archived: 0, overdue: 0, completed: 0 }
                    : await this.lifecycle.runOnce();
            if (!options.lifecycleOnlyWhenAdded || addedOrUpdated > 0) {
                this.lastLifecycleRun = Date.now();
                await this.saveAll();
            }
            result = { events, tasks, failed, orphaned, lifecycleCounts };
        })();
        try {
            await this.importInFlight;
            return result;
        } finally {
            this.importInFlight = null;
        }
    }

    /** Run the archive/overdue/completed scan. Notifies always when manual; else only if it did something. */
    async runLifecycle(manual = false): Promise<void> {
        try {
            const c = await this.lifecycle.runOnce();
            this.lastLifecycleRun = Date.now();
            await this.saveAll();
            const total = c.archived + c.overdue + c.completed;
            if (manual || total > 0) {
                new Notice(
                    `Google sync lifecycle: ${c.archived} archived, ${c.overdue} overdue, ${c.completed} completed.`,
                );
            }
        } catch (e) {
            new Notice(`Google sync lifecycle error: ${(e as Error).message}`);
        }
    }

    private async maybeRunLifecycle(): Promise<void> {
        if (!this.settings.autoArchiveEnabled) return;
        if (Date.now() - this.lastLifecycleRun < LIFECYCLE_MIN_INTERVAL_MS) return;
        await this.runLifecycle(false);
    }

    /** Guarded e2e hook: seed a fake token so sync runs against the mock transport. */
    async e2eSeedToken(): Promise<void> {
        if (!(window as unknown as { __gsyncE2E?: boolean }).__gsyncE2E) return;
        this.tokens = {
            accessToken: "e2e-token",
            refreshToken: "e2e-refresh",
            expiresAt: Date.now() + 3600_000,
        };
        await this.saveAll();
    }

    // ---- internals ----

    private async onOAuthCallback(params: Record<string, string>): Promise<void> {
        if (params.error) {
            new Notice(`Google auth failed: ${friendlyAuthError(params.error)}`, 12000);
            return;
        }
        if (!params.code || !params.state) return;
        try {
            await this.auth.completeAuth(params.code, params.state);
            new Notice("Connected to Google.");
        } catch (e) {
            new Notice(`Google auth failed: ${friendlyAuthError(e)}`, 12000);
        } finally {
            // completeAuth consumed the prepared material — rebuild for a future reconnect.
            this.prepareConnect();
        }
    }

    private registerVaultEvents(): void {
        // Creation and deletion never touch Google: a created note with a googleId (e.g.
        // arriving via git/Obsidian Sync) is patched like an edit, one without is a no-op
        // in the router, and deleting a note leaves the Google item alone.
        this.registerEvent(
            this.app.vault.on("create", (f) => {
                if (f instanceof TFile && this.settings.syncOnModify && !this.isSuppressed(f.path))
                    this.debounceSync(f);
            }),
        );
        this.registerEvent(
            this.app.vault.on("modify", (f) => {
                if (f instanceof TFile && this.settings.syncOnModify && !this.isSuppressed(f.path))
                    this.debounceSync(f);
            }),
        );
        this.registerEvent(
            this.app.vault.on("rename", (f) => {
                // Same gates as create/modify: the master push toggle and the
                // echo-suppression window both apply to renames too.
                if (f instanceof TFile && this.settings.syncOnModify && !this.isSuppressed(f.path))
                    void this.safeRename(f);
            }),
        );
    }

    /** True while a note the plugin just wrote is in its echo-suppression window. */
    private isSuppressed(path: string): boolean {
        return this.suppressor.isSuppressed(path, Date.now());
    }

    private debounceSync(file: TFile): void {
        if (!this.router.syncKind(file.path)) return;
        const prev = this.timers.get(file.path);
        if (prev) window.clearTimeout(prev);
        const id = window.setTimeout(() => {
            this.timers.delete(file.path);
            void this.safeSync(file);
        }, DEBOUNCE_MS);
        this.timers.set(file.path, id);
    }

    private async safeSync(file: TFile): Promise<void> {
        if (!this.router.syncKind(file.path)) return;
        if (!(await this.auth.isConnected())) return;
        try {
            await this.router.syncPath(file.path);
            await this.maybeFileCompletedTask(file);
        } catch (e) {
            new Notice(`Google sync: ${(e as Error).message}`);
        }
    }

    /**
     * File a task into tasks/completed the moment it's marked done, rather than waiting for the
     * ~daily lifecycle timer. Runs after a successful task sync (so Google is updated first).
     * Gated on autoArchiveEnabled — the master auto-file switch — and skips notes already in a
     * managed subfolder (syncKind returns null for those), so it never re-triggers on the move.
     */
    private async maybeFileCompletedTask(file: TFile): Promise<void> {
        if (!this.settings.autoArchiveEnabled) return;
        if (this.router.syncKind(file.path) !== "task") return;
        const fm = await this.port.readFrontmatter(file.path);
        if (fm.completed !== true && fm.status !== "completed") return;
        await this.runLifecycle(false);
    }

    private async safeRename(file: TFile): Promise<void> {
        if (!(await this.auth.isConnected())) return;
        try {
            await this.router.syncPath(file.path);
        } catch (e) {
            new Notice(`Google sync: ${(e as Error).message}`);
        }
    }
}
