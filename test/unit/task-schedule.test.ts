import { strict as assert } from "node:assert";
import { DateTime } from "luxon";
import { HttpFn, HttpResponse } from "../../src/google/http";
import { fetchTaskSchedule, listSchedulesForDay } from "../../src/google/task-schedule";
import { mergeManagedFrontmatter, taskToGoogle } from "../../src/sync/mapper";
import { linkedTaskMcpId, withRemoteTaskSchedule } from "../../src/sync/task-schedule";
import { planLifecycle } from "../../src/sync/lifecycle-plan";
import { canReadTaskScheduleAtPath, isManagedSubpath } from "../../src/sync/frontmatter";

const day = "2026-12-07";
const due = `${day}T09:35:00+13:00`;
const task = {
    id: "mcp-task",
    title: "Task",
    taskListId: "mcp-list",
    scheduledDate: day,
    scheduledTime: "09:35:00",
    timeZone: "Pacific/Auckland",
    deadlineDate: "2026-12-09",
};
const note = {
    googleId: "rest-task",
    tasklist: "rest-list",
    title: "Task",
    due: day,
    tags: ["keep"],
};

function envelope(value: unknown): unknown {
    return { jsonrpc: "2.0", id: 1, result: { structuredContent: value } };
}

function response(json: unknown): HttpResponse {
    return { json, status: 200, headers: {}, text: "" };
}

describe("Google Tasks MCP schedule", () => {
    it("uses only the fixed Google endpoint and read method with an explicit MCP ID", async () => {
        const http: HttpFn = async (request) => {
            assert.equal(request.url, "https://tasksmcp.googleapis.com/mcp/v1");
            assert.equal(request.headers?.Authorization, "Bearer disposable");
            assert.deepEqual(JSON.parse(request.body!), {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "get_task", arguments: { taskId: task.id } },
            });
            return response(envelope(task));
        };
        assert.deepEqual(await fetchTaskSchedule(http, "disposable", task.id), task);
    });

    it("supports the streamable HTTP SSE reply and a JSON text result", async () => {
        const http: HttpFn = async () => ({
            ...response(undefined),
            text: `event: ping\r\ndata: {}\r\n\r\nevent: message\r\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: { content: [{ type: "text", text: JSON.stringify(task) }] },
            })}\r\n\r\n`,
        });
        assert.deepEqual(await fetchTaskSchedule(http, "disposable", task.id), task);
    });

    it("reads only one scheduled day, follows pagination, and leaves candidates unlinked", async () => {
        const calls: unknown[] = [];
        const http: HttpFn = async (request) => {
            const { params } = JSON.parse(request.body!) as {
                params: { name: string; arguments: { filter: unknown; pageToken?: string } };
            };
            const args = params.arguments;
            assert.equal(params.name, "list_tasks");
            assert.deepEqual(args.filter, {
                state: "ALL",
                timeFilter: { property: "SCHEDULED_TIME", startDate: day, endDate: day },
            });
            calls.push(args.pageToken);
            return response(
                envelope(
                    args.pageToken
                        ? { tasks: [task, { ...task, id: "a second MCP ID" }] }
                        : {
                              tasks: [
                                  task,
                                  { ...task, id: "wrong date", scheduledDate: "2026-12-08" },
                              ],
                              nextPageToken: "page-2",
                          },
                ),
            );
        };
        assert.deepEqual(calls, []);
        const found = await listSchedulesForDay(http, "disposable", day);
        assert.deepEqual(
            found.map(({ id }) => id),
            [task.id, "a second MCP ID"],
        );
        assert.deepEqual(calls, [undefined, "page-2"]);
    });

    it("rejects wrong identities, deleted items and invalid dates/times", async () => {
        for (const candidate of [
            { ...task, id: "another" },
            { ...task, deleted: true },
            { ...task, scheduledDate: "2026-02-30" },
            { ...task, scheduledTime: "25:00:00" },
            { ...task, scheduledDate: undefined },
        ]) {
            await assert.rejects(
                fetchTaskSchedule(async () => response(envelope(candidate)), "token", task.id),
            );
        }
    });

    it("does not expose credential-bearing transport errors", async () => {
        await assert.rejects(
            fetchTaskSchedule(
                async () => {
                    throw new Error("secret");
                },
                "secret",
                task.id,
            ),
            { message: "Could not reach Google Tasks." },
        );
    });
});

describe("Apply Google task schedule to an existing note", () => {
    it("imports the wall time and separate deadline without changing REST IDs or outgoing payload", () => {
        const updated = withRemoteTaskSchedule(note, task);
        assert.deepEqual(updated, {
            ...note,
            due,
            googleTaskMcpLink: { googleId: note.googleId, tasklist: note.tasklist, mcpId: task.id },
            googleTaskSchedule: {
                scheduledDate: day,
                scheduledTime: task.scheduledTime,
                timeZone: task.timeZone,
                deadlineDate: task.deadlineDate,
                importedDue: due,
            },
        });
        const before = taskToGoogle(note, "UTC");
        const after = taskToGoogle(updated, "UTC");
        assert.deepEqual(after, before);
    });

    it("does not replace an independently entered local time", () => {
        const manual = `${day}T11:00:00`;
        const updated = withRemoteTaskSchedule({ ...note, due: manual }, task);
        assert.equal(updated.due, manual);
        assert.equal(
            (updated.googleTaskSchedule as { scheduledTime: string }).scheduledTime,
            task.scheduledTime,
        );
    });

    it("clears a previously imported time if Google is now date-only", () => {
        const original = withRemoteTaskSchedule(note, task);
        const dateOnly = { ...task, scheduledTime: undefined };
        assert.equal(withRemoteTaskSchedule(original, dateOnly).due, day);
        assert.equal(
            withRemoteTaskSchedule({ ...original, due: `${day}T10:00:00` }, dateOnly).due,
            `${day}T10:00:00`,
        );
    });

    it("rejects notes without REST linkage or a matching REST date", () => {
        assert.throws(() => withRemoteTaskSchedule({ ...note, googleId: undefined }, task));
        assert.throws(() => withRemoteTaskSchedule({ ...note, due: "2026-12-08" }, task));
        const updated = withRemoteTaskSchedule(note, task);
        const unscheduled = { id: "another", title: "Unscheduled" };
        assert.throws(() => withRemoteTaskSchedule(updated, unscheduled), /scheduled date differs/);
        assert.equal(linkedTaskMcpId(updated), task.id);
        assert.equal(updated.due, due);
        assert.throws(() => withRemoteTaskSchedule({ ...note, due: undefined }, task));
        assert.equal(
            withRemoteTaskSchedule({ ...note, due: undefined }, unscheduled).due,
            undefined,
        );
    });

    it("uses the source instant to mark Auckland tasks overdue in a UTC vault", () => {
        const fm = withRemoteTaskSchedule(note, task);
        const now = DateTime.fromISO("2026-12-06T20:35:00Z");
        const cfg = {
            eventsFolder: "events",
            tasksFolder: "tasks",
            defaultTimezone: "UTC",
            autoArchiveEnabled: false,
            autoArchiveDaysPast: 0,
            autoCloseTasksOnArchive: false,
        };
        const plan = (fm: Record<string, unknown>, at: DateTime) =>
            planLifecycle([{ path: "tasks/Task.md", basename: "Task", kind: "task", fm }], cfg, at);
        assert.deepEqual(plan(fm, now.minus({ seconds: 1 })), []);
        assert.deepEqual(plan(fm, now), []);
        assert.equal(plan(fm, now.plus({ seconds: 1 }))[0]?.type, "overdue");
        assert.deepEqual(plan({ ...fm, googleId: "edited" }, now.plus({ seconds: 1 })), []);
    });

    it("keeps metadata only when there is no unique valid instant", () => {
        for (const [scheduledDate, scheduledTime, timeZone] of [
            [day, "09:35:00", undefined],
            [day, "09:35:00", "not/a-zone"],
            ["2026-03-08", "02:30:00", "America/New_York"],
            ["2026-11-01", "01:30:00", "America/New_York"],
        ] as const) {
            const result = withRemoteTaskSchedule(
                { ...note, due: scheduledDate },
                {
                    ...task,
                    scheduledDate,
                    scheduledTime,
                    timeZone,
                },
            );
            assert.equal(result.due, scheduledDate);
            const schedule = result.googleTaskSchedule as Record<string, unknown>;
            assert.equal(schedule.scheduledTime, scheduledTime);
            assert.equal(schedule.timeZone, timeZone);
            assert.ok(!("importedDue" in schedule));
        }
        const original = withRemoteTaskSchedule(note, task);
        assert.equal(withRemoteTaskSchedule(original, { ...task, timeZone: undefined }).due, day);
    });

    it("requires fresh selection when the REST task or list identity changes", () => {
        const fm = withRemoteTaskSchedule(note, task);
        assert.equal(linkedTaskMcpId(fm), task.id);
        for (const changed of [{ googleId: "rest-other" }, { tasklist: "another-list" }]) {
            const incoming = { ...note, ...changed };
            assert.equal(linkedTaskMcpId({ ...fm, ...changed }), undefined);
            for (const existing of [fm, { ...fm, ...changed }]) {
                const merged = mergeManagedFrontmatter(existing, incoming, "task");
                assert.equal(merged.due, day);
                assert.ok(!("googleTaskMcpLink" in merged));
                assert.ok(!("googleTaskSchedule" in merged));
            }
            const manualTime = `${day}T10:15:00`;
            const merged = mergeManagedFrontmatter({ ...fm, due: manualTime }, incoming, "task");
            assert.equal(merged.due, manualTime);
        }
        const linkedByDefault = withRemoteTaskSchedule(
            { ...note, tasklist: undefined },
            task,
            "L1",
        );
        assert.equal(linkedTaskMcpId(linkedByDefault, "L1"), task.id);
        assert.equal(linkedTaskMcpId(linkedByDefault, "L2"), undefined);
        assert.equal(
            linkedTaskMcpId(
                mergeManagedFrontmatter(linkedByDefault, { ...note, tasklist: "L1" }, "task", "L1"),
            ),
            task.id,
        );
    });

    it("ignores a legacy bare ID and upgrades only after an explicit selection", () => {
        const oldDue = `${day}T09:35:00`;
        const legacy = {
            ...note,
            due: oldDue,
            googleTaskMcpId: "old",
            googleTaskSchedule: { scheduledDate: day, importedDue: oldDue },
        };
        assert.equal(linkedTaskMcpId(legacy), undefined);
        const cleaned = mergeManagedFrontmatter(legacy, note, "task");
        assert.equal(cleaned.due, day);
        assert.ok(!("googleTaskMcpId" in cleaned));
        assert.ok(!("googleTaskSchedule" in cleaned));
        const relinked = withRemoteTaskSchedule(legacy, task);
        assert.equal(relinked.due, due);
        assert.equal(linkedTaskMcpId(relinked), task.id);
        assert.ok(!("googleTaskMcpId" in relinked));
    });

    it("does not carry the MCP time or metadata onto a different REST date", () => {
        const original = withRemoteTaskSchedule(note, task);
        const moved = { ...note, due: "2026-12-08" };
        assert.equal(mergeManagedFrontmatter(original, note, "task").due, due);
        const updated = mergeManagedFrontmatter(original, moved, "task");
        assert.equal(updated.due, moved.due);
        assert.ok(!("googleTaskSchedule" in updated));
        assert.equal(linkedTaskMcpId(updated), task.id);
        const manual = mergeManagedFrontmatter(
            { ...original, due: `${day}T11:00:00` },
            moved,
            "task",
        );
        assert.equal(manual.due, "2026-12-08T11:00:00");
    });
});

describe("Schedule command scope", () => {
    it("permits eligible overdue notes without changing automatic sync exclusions", () => {
        const events = "events";
        const tasks = "my/tasks/";
        assert.ok(canReadTaskScheduleAtPath("my/tasks/active.md", events, tasks));
        assert.ok(canReadTaskScheduleAtPath("my/tasks/overdue/task.md", events, tasks));
        assert.ok(isManagedSubpath("my/tasks/overdue/task.md", events, tasks));
        assert.ok(!canReadTaskScheduleAtPath("my/tasks/completed/task.md", events, tasks));
        assert.ok(!canReadTaskScheduleAtPath("my/tasks/orphaned/task.md", events, tasks));
        assert.ok(!canReadTaskScheduleAtPath("events/task.md", events, tasks));
    });
});
