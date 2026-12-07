# Import a Google task’s scheduled time

Google Tasks REST returns the scheduled day but not the time. This optional command reads the time through [Google Tasks MCP](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/list_tasks). Normal import and push still use REST; the command never creates, updates, or deletes a Google item.

## Setup

Enable Google Tasks MCP and obtain a short-lived access token for the same Google account you use for the plugin. Follow [Google’s OAuth client setup](https://developers.google.com/workspace/tasks/guides/configure-mcp-server) and request only the scope `https://www.googleapis.com/auth/tasks.readonly`. The client must be enabled for agentic OAuth. The token from the plugin’s normal connection is not reused. The command sends the pasted token only to Google’s Tasks MCP endpoint, clears the input after the request, and does not save the token.

## Import

1. Open a task note already imported from Google.
2. Run **Import scheduled time for current Google task**.
3. Paste the read-only token and select **Read schedule**. Choose the corresponding Google task from that day. If you already know the MCP task ID, enter it to fetch that item directly. The note’s REST `googleId` does not work here.
4. Check the title, date and time in the preview, then select **Apply to this note**. Do not apply if you cannot distinguish the right task. A mismatched date is rejected; re-import from Google first if the date moved.

The command refines a date-only `due` with Google’s local time of day and records the source time zone and separate deadline in `googleTaskSchedule`. It leaves an independently entered `due` time intact. If Google no longer supplies a time, running the command again removes only the previously imported time. If a later ordinary import moves the task to another day, it discards the old Google-sourced time rather than carrying it forward. The command saves the selection as a separate `googleTaskMcpId` note property, so you can refresh it without choosing again. Clear the ID in the command to select another task. Google’s MCP IDs are not interchangeable with REST task and list IDs; the plugin never guesses a match.

## Check with a disposable task

Create one disposable task in Google with a scheduled time and a different deadline, and one date-only task. Import both normally into a test vault. Apply the MCP schedule and confirm the timed note gains the scheduled time, the deadline is separate, and the date-only note remains date-only. A push preview should show no update caused by importing these times. Repeat after clearing the first task’s time in Google.
