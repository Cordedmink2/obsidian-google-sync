# Obsidian ↔ Google Sync

Keeps an Obsidian vault in step with Google Calendar and Google Tasks. Notes are the
editable surface; Google is a peer that may be read from and written to, but never
created in or deleted from by this plugin.

## Language

### Notes and properties

**Task note**:
A vault note representing one Google Tasks item, identified by its `googleId`.
_Avoid_: todo, to-do note, task file

**Event note**:
A vault note representing one Google Calendar event, identified by its `googleId`.
_Avoid_: appointment, meeting note, calendar note

**Managed property**:
A frontmatter property Google owns. On import its value is taken from Google, including
removal; the vault's copy is not consulted. Every other property in the note belongs to
the user and survives a re-import untouched.
_Avoid_: synced field, owned key, controlled property

**Overdue**:
A task note whose `due` has passed. A date-only `due` passes at local midnight; one
carrying a Refinement passes at the stated time.
_Avoid_: late, past due, expired

**Orphan**:
A note whose Google counterpart no longer exists. Filed aside rather than deleted,
because this plugin never deletes.
_Avoid_: dangling note, stale note, deleted note

### Google's two notions of "when"

Google Tasks distinguishes a scheduled start from a deadline. Regular sync uses the
[Tasks REST API](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks).
The optional schedule command reads extended data through the
[Tasks MCP API](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/get_task).

**Deadline**:
The day a task is expected to be completed. Date-only. The optional read-only command
records it separately as `googleTaskSchedule.deadlineDate`.
_Avoid_: due date, due time, due

**Scheduled start**:
The day and optional time when a task is planned. The REST API exposes only the day
as `due`. Tasks MCP exposes the day, time, and source time zone separately.
_Avoid_: deadline

**`due` (frontmatter property)**:
The scheduled day from REST, optionally refined with a time of day in the vault.
Only the calendar day is sent back to REST. The Google deadline does not replace it.

**Refinement**:
A time of day on `due`. A time entered in the vault survives ordinary imports,
including a change to the scheduled day. A time read from Tasks MCP is tied to the
confirmed task, list, and day, and cleared rather than carried forward if they change.
An independent time entered in the vault takes precedence.

**Schedule link**:
The manually confirmed association between a Google Tasks MCP ID and the note’s REST
task and list IDs, stored as `googleTaskMcpLink`. They come from different APIs and
must not be treated as interchangeable.
