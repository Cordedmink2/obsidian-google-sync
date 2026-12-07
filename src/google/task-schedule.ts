import { DateTime, IANAZone } from "luxon";
import { HttpFn, parseJson } from "./http";

const ENDPOINT = "https://tasksmcp.googleapis.com/mcp/v1";

export interface RemoteTaskSchedule {
    id: string;
    title: string;
    taskListId?: string;
    scheduledDate?: string;
    scheduledTime?: string;
    timeZone?: string;
    deadlineDate?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function validDate(value: unknown): value is string {
    return (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        DateTime.fromISO(value, { zone: "utc" }).isValid
    );
}

function readResult(value: unknown): unknown {
    const envelope = record(value);
    if (envelope?.jsonrpc !== "2.0" || envelope.id !== 1 || envelope.error) return undefined;
    const result = record(envelope.result);
    if (!result || result.isError) return undefined;
    if (result.structuredContent !== undefined) return result.structuredContent;
    const blocks: unknown[] = Array.isArray(result.content) ? result.content : [];
    const block = blocks.length === 1 ? record(blocks[0]) : undefined;
    return block?.type === "text" && typeof block.text === "string"
        ? parseJson(block.text)
        : undefined;
}

function readEventStream(text: string): unknown {
    for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
        const value = record(parseJson(data));
        if (value?.id === 1) return value;
    }
    return undefined;
}

function optional<T>(value: unknown, guard: (v: unknown) => v is T): T | undefined {
    if (value === undefined) return undefined;
    if (!guard(value)) throw new Error("Google returned an invalid task schedule.");
    return value;
}

type ReadTool = "get_task" | "list_tasks";

async function callReadTool(
    http: HttpFn,
    accessToken: string,
    name: ReadTool,
    args: Record<string, unknown>,
): Promise<unknown> {
    if (!accessToken) throw new Error("Enter a read-only access token.");
    const response = await http({
        url: ENDPOINT,
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json, text/event-stream",
        },
        contentType: "application/json",
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
        }),
    }).catch(() => {
        throw new Error("Could not reach Google Tasks.");
    });
    if (response.status === 401 || response.status === 403) {
        throw new Error("Google rejected the token. Check its expiry and Tasks read-only access.");
    }
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`Google Tasks could not read the schedule (HTTP ${response.status}).`);
    }
    const value = readResult(response.json ?? readEventStream(response.text));
    if (value === undefined) throw new Error("Google Tasks did not return schedule data.");
    return value;
}

function parseTask(task: Record<string, unknown>): RemoteTaskSchedule {
    if (
        typeof task.id !== "string" ||
        !task.id ||
        typeof task.title !== "string" ||
        task.deleted === true
    ) {
        throw new Error("Google did not return an active task.");
    }
    const scheduledDate = optional(task.scheduledDate, validDate);
    const scheduledTime = optional(
        task.scheduledTime,
        (v): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v),
    );
    const timeZone = optional(
        task.timeZone,
        (v): v is string => typeof v === "string" && IANAZone.isValidZone(v),
    );
    const deadlineDate = optional(task.deadlineDate, validDate);
    if (scheduledTime && !scheduledDate)
        throw new Error("Google returned a time without a scheduled date.");
    const taskListId = typeof task.taskListId === "string" ? task.taskListId : undefined;
    return {
        id: task.id,
        title: task.title,
        taskListId,
        scheduledDate,
        scheduledTime,
        timeZone,
        deadlineDate,
    };
}

/** Reads one explicitly selected MCP task. Never use a REST googleId here. */
export async function fetchTaskSchedule(
    http: HttpFn,
    accessToken: string,
    taskId: string,
): Promise<RemoteTaskSchedule> {
    const task = record(await callReadTool(http, accessToken, "get_task", { taskId }));
    if (!task || task.id !== taskId) {
        throw new Error(
            "Google did not return the requested task. Use its MCP ID, not its REST ID.",
        );
    }
    return parseTask(task);
}

/** Read only the note's scheduled day; the user must choose a candidate. */
export async function listSchedulesForDay(
    http: HttpFn,
    accessToken: string,
    day: string,
): Promise<RemoteTaskSchedule[]> {
    if (!validDate(day))
        throw new Error("This note has no scheduled day. Enter an MCP task ID instead.");
    const filter = {
        state: "ALL",
        timeFilter: { property: "SCHEDULED_TIME", startDate: day, endDate: day },
    };
    const schedules: RemoteTaskSchedule[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
        const response = record(
            await callReadTool(http, accessToken, "list_tasks", {
                filter,
                pageSize: 100,
                pageToken,
            }),
        );
        if (!response || (response.tasks !== undefined && !Array.isArray(response.tasks))) {
            throw new Error("Google returned an invalid task list.");
        }
        const tasks: unknown[] = Array.isArray(response.tasks) ? response.tasks : [];
        for (const item of tasks) {
            const task = record(item);
            if (!task || task.deleted === true || task.scheduledDate !== day) continue;
            const schedule = parseTask(task);
            if (!seen.has(schedule.id)) schedules.push(schedule);
            seen.add(schedule.id);
        }
        if (!response.nextPageToken) return schedules;
        if (typeof response.nextPageToken !== "string" || response.nextPageToken === pageToken)
            break;
        pageToken = response.nextPageToken;
    }
    throw new Error("Too many task results for that day. Enter an MCP task ID instead.");
}
