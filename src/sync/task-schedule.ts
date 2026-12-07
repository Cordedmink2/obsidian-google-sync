import { RemoteTaskSchedule } from "../google/task-schedule";

const KEY = "googleTaskSchedule";

function previousImport(frontmatter: Record<string, unknown>): string | undefined {
    const value = frontmatter[KEY];
    if (!value || typeof value !== "object") return undefined;
    const { importedDue } = value as { importedDue?: unknown };
    return typeof importedDue === "string" ? importedDue : undefined;
}

/** General REST imports must not carry a remotely sourced time onto a different day. */
export function removeStaleTaskSchedule(
    before: Record<string, unknown>,
    merged: Record<string, unknown>,
): Record<string, unknown> {
    const metadata = before[KEY];
    if (!metadata || typeof metadata !== "object") return merged;
    const date = (metadata as { scheduledDate?: unknown }).scheduledDate;
    if (typeof date !== "string" || date === datePart(merged.due)) return merged;
    const result = { ...merged };
    delete result[KEY];
    if (before.due === previousImport(before) && typeof result.due === "string") {
        result.due = result.due.slice(0, 10);
    }
    return result;
}

function datePart(due: unknown): string | undefined {
    return typeof due === "string" ? due.slice(0, 10) : undefined;
}

/** Enrich one existing note. Never change the REST-owned date or identifiers. */
export function withRemoteTaskSchedule(
    frontmatter: Record<string, unknown>,
    remote: RemoteTaskSchedule,
): Record<string, unknown> {
    if (typeof frontmatter.googleId !== "string" || !frontmatter.googleId.trim()) {
        throw new Error("Open a task note already imported from Google.");
    }
    const day = datePart(frontmatter.due);
    if (remote.scheduledDate && remote.scheduledDate !== day) {
        throw new Error(
            "The scheduled date differs from this note. Re-import from Google or check your selected task.",
        );
    }
    const next: Record<string, unknown> = { ...frontmatter, googleTaskMcpId: remote.id };
    const previous = previousImport(frontmatter);
    const wasImported = previous !== undefined && frontmatter.due === previous;
    const isDateOnly = typeof frontmatter.due === "string" && frontmatter.due.length === 10;
    let importedDue: string | undefined;
    if (day && remote.scheduledTime && (wasImported || isDateOnly)) {
        importedDue = `${day}T${remote.scheduledTime}`;
        next.due = importedDue;
    } else if (wasImported && day && !remote.scheduledTime) {
        next.due = day;
    }
    const schedule = Object.fromEntries(
        Object.entries({
            scheduledDate: remote.scheduledDate,
            scheduledTime: remote.scheduledTime,
            timeZone: remote.timeZone,
            deadlineDate: remote.deadlineDate,
            importedDue,
        }).filter(([, value]) => value !== undefined),
    );
    if (Object.keys(schedule).length) next[KEY] = schedule;
    else delete next[KEY];
    return next;
}
