# Import a Google task’s scheduled time

Google Tasks REST returns the scheduled day but not the time. This optional command reads the time through [Google Tasks MCP](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/list_tasks). Normal import and push still use REST; the command never creates, updates, or deletes a Google item.

## Setup

Enable Google Tasks MCP and obtain a short-lived access token for the same Google account you use for the plugin. Follow [Google’s OAuth client setup](https://developers.google.com/workspace/tasks/guides/configure-mcp-server) and request only the scope `https://www.googleapis.com/auth/tasks.readonly`. The client must be enabled for agentic OAuth. The token from the plugin’s normal connection is not reused. The command sends the pasted token only to Google’s Tasks MCP endpoint, clears the input after the request, and does not save the token.

## Import

1. Open a task note already imported from Google. This also works on notes in the overdue folder; importing the time does not move the note or turn automatic sync back on for that folder.
2. Run **Import scheduled time for current Google task**.
3. Paste the read-only token and select **Read schedule**. Choose the corresponding Google task from that day. If you already know the MCP task ID, enter it to fetch that item directly. The note’s REST `googleId` does not work here.
4. Check the title, date and time in the preview, then select **Apply to this note**. Do not apply if you cannot distinguish the right task. A different or missing date on a dated note is rejected. Re-import from Google first if the date moved.

The command refines a date-only `due` using Google’s time zone and stores the UTC offset for that day. The due time represents the same instant even if your vault uses a different time zone. If Google gives no time zone, or the time falls in a skipped or repeated daylight-saving hour, the command saves the details without setting a due time. It leaves a time you entered yourself intact.

Google’s time zone and separate deadline are recorded in `googleTaskSchedule`. If Google removes the time but keeps the same date, refreshing removes only the previously imported time. An ordinary import does not carry a Google-sourced time onto a new day.

After you confirm a match, the command records the MCP ID together with the note’s REST task and list IDs in `googleTaskMcpLink`. It only suggests a saved MCP ID while the note points to that same task and list. If either ID changes, choose the matching task again. A bare `googleTaskMcpId` from an earlier build also requires reselection. To choose another task manually, clear the ID in the command before reading. MCP IDs and REST IDs are not interchangeable. An older note may need one fresh match when its saved `@default` list alias is replaced with the list’s actual ID on import.

## Test the Obsidian command locally

Build with `npm run build`, then run `npm run test:e2e -- --spec test/specs/task-schedule.e2e.ts` on a machine that can launch Obsidian. This uses a fixture vault and simulated Google responses, so it needs no Google credentials. Set `E2E_MOBILE=0` in your shell if you only want the desktop case.

## Check live Google with a disposable task

Create one disposable task in Google with a scheduled time and a different deadline, and one date-only task. Import both normally into a test vault. Apply the MCP schedule and confirm the timed note gains the scheduled time, the deadline is separate, and the date-only note remains date-only. A push preview should show no update caused by importing these times. Repeat after clearing the first task’s time in Google.
