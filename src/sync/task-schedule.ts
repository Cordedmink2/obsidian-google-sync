import { DateTime, IANAZone } from "luxon";
import { RemoteTaskSchedule } from "../google/task-schedule";

type Frontmatter = Record<string, unknown>;
type RestIdentity = { googleId: string; tasklist: string };

function asRecord(value: unknown): Frontmatter | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Frontmatter)
        : undefined;
}

function restIdentity(fm: Frontmatter, defaultList: string): RestIdentity | undefined {
    const { googleId, tasklist } = fm;
    const list = (typeof tasklist === "string" && tasklist) || defaultList;
    return typeof googleId === "string" && googleId.trim() && list.trim()
        ? { googleId, tasklist: list }
        : undefined;
}

/** Bare MCP IDs written by earlier builds are not safe to prefill. */
export function linkedTaskMcpId(fm: Frontmatter, defaultList = ""): string | undefined {
    const link = asRecord(fm.googleTaskMcpLink);
    const rest = restIdentity(fm, defaultList);
    return link &&
        rest &&
        link.googleId === rest.googleId &&
        link.tasklist === rest.tasklist &&
        typeof link.mcpId === "string" &&
        link.mcpId.trim()
        ? link.mcpId
        : undefined;
}

function previousImport(fm: Frontmatter): string | undefined {
    const importedDue = asRecord(fm.googleTaskSchedule)?.importedDue;
    return typeof importedDue === "string" ? importedDue : undefined;
}

export function taskScheduleDay(due: unknown): string | undefined {
    return typeof due === "string" ? due.slice(0, 10) : undefined;
}

/** Do not invent an instant for a missing zone, skipped hour, or repeated hour. */
export function remoteScheduledDue(remote: RemoteTaskSchedule): string | undefined {
    if (
        !remote.scheduledDate ||
        !remote.scheduledTime ||
        !remote.timeZone ||
        !IANAZone.isValidZone(remote.timeZone)
    )
        return undefined;
    const local = `${remote.scheduledDate}T${remote.scheduledTime}`;
    const dt = DateTime.fromISO(local, { zone: remote.timeZone });
    if (
        !dt.isValid ||
        dt.toISO({ includeOffset: false, suppressMilliseconds: true }) !== local ||
        dt.getPossibleOffsets().length !== 1
    )
        return undefined;
    return dt.toISO({ suppressMilliseconds: true }) ?? undefined;
}

/** Ignore a stale sourced time for lifecycle even before another import cleans up the note. */
export function currentTaskDue(fm: Frontmatter, defaultList = ""): string | undefined {
    if (typeof fm.due !== "string") return undefined;
    const day = taskScheduleDay(fm.due);
    const schedule = asRecord(fm.googleTaskSchedule);
    if (
        fm.due === previousImport(fm) &&
        (!linkedTaskMcpId(fm, defaultList) || schedule?.scheduledDate !== day)
    )
        return day;
    return fm.due;
}

/** Drop stale schedule data after a date change, and the link after an identity change. */
export function removeStaleTaskSchedule(
    before: Frontmatter,
    merged: Frontmatter,
    defaultList = "",
): Frontmatter {
    if (
        !(
            "googleTaskMcpLink" in merged ||
            "googleTaskMcpId" in merged ||
            "googleTaskSchedule" in merged
        )
    ) {
        return merged;
    }
    const linkId = linkedTaskMcpId(merged, defaultList);
    const beforeLinkId = linkedTaskMcpId(before, defaultList);
    const validLink = linkId !== undefined && linkId === beforeLinkId;
    const schedule = asRecord(before.googleTaskSchedule);
    const keepSchedule = validLink && schedule?.scheduledDate === taskScheduleDay(merged.due);
    if (keepSchedule && !("googleTaskMcpId" in merged)) return merged;
    const next = { ...merged };
    delete next.googleTaskMcpId;
    if (!validLink) delete next.googleTaskMcpLink;
    if (!keepSchedule) {
        delete next.googleTaskSchedule;
        if (before.due === previousImport(before) && typeof next.due === "string") {
            next.due = taskScheduleDay(next.due);
        }
    }
    return next;
}

/** Enrich one existing note. Never change the REST-owned date or identifiers. */
export function withRemoteTaskSchedule(
    frontmatter: Frontmatter,
    remote: RemoteTaskSchedule,
    defaultList = "",
): Frontmatter {
    const rest = restIdentity(frontmatter, defaultList);
    if (!rest) throw new Error("Open a task note already imported from Google.");
    const day = taskScheduleDay(frontmatter.due);
    if (remote.scheduledDate !== day) {
        throw new Error(
            "The scheduled date differs from this note. Re-import from Google or check your selected task.",
        );
    }
    const next: Frontmatter = {
        ...frontmatter,
        googleTaskMcpLink: { ...rest, mcpId: remote.id },
    };
    delete next.googleTaskMcpId;
    const previous = previousImport(frontmatter);
    const wasImported = previous !== undefined && frontmatter.due === previous;
    const isDateOnly = typeof frontmatter.due === "string" && frontmatter.due.length === 10;
    let importedDue: string | undefined;
    if (day && (wasImported || isDateOnly)) {
        importedDue = remoteScheduledDue(remote);
        next.due = importedDue ?? day;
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
    if (Object.keys(schedule).length) next.googleTaskSchedule = schedule;
    else delete next.googleTaskSchedule;
    return next;
}
