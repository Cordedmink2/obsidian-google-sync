import { App, Modal, Notice, Setting, TFile } from "obsidian";
import { HttpFn } from "./google/http";
import { fetchTaskSchedule, listSchedulesForDay, RemoteTaskSchedule } from "./google/task-schedule";
import { remoteScheduledDue } from "./sync/task-schedule";

export class TaskScheduleModal extends Modal {
    private request = 0;

    constructor(
        app: App,
        private readonly file: TFile,
        private readonly http: HttpFn,
        private readonly day: string | undefined,
        private readonly linkedId: string,
        private readonly apply: (schedule: RemoteTaskSchedule) => Promise<void>,
    ) {
        super(app);
    }

    onOpen(): void {
        const { contentEl } = this;
        contentEl.createEl("h2", { text: "Import Google task schedule" });
        contentEl.createEl("p", { text: `Obsidian note: ${this.file.basename}` });
        contentEl.createEl("p", {
            text: "This reads the Google task you select. It only changes this note.",
        });
        let mcpId = this.linkedId;
        let accessToken = "";
        let tokenEl: HTMLInputElement | undefined;
        const preview = contentEl.createDiv();
        const taskInput = new Setting(contentEl)
            .setName("Task identifier")
            .setDesc("Optional. Leave blank to show tasks scheduled on this note’s date.")
            .addText((field) =>
                field.setValue(mcpId).onChange((value) => {
                    const next = value.trim();
                    if (next === mcpId) return;
                    mcpId = next;
                    this.request++;
                    preview.empty();
                }),
            );
        const tokenInput = new Setting(contentEl)
            .setName("Access token")
            .setDesc("Use a short-lived read-only token. The plugin does not save it.")
            .addText((field) => {
                tokenEl = field.inputEl;
                field.inputEl.type = "password";
                field.inputEl.autocomplete = "off";
                field.onChange((value) => {
                    accessToken = value.trim();
                });
            });
        new Setting(contentEl).addButton((button) =>
            button.setButtonText("Read schedule").onClick(async () => {
                const request = ++this.request;
                preview.empty();
                button.setDisabled(true);
                taskInput.setDisabled(true);
                tokenInput.setDisabled(true);
                try {
                    const direct = mcpId
                        ? await fetchTaskSchedule(this.http, accessToken, mcpId)
                        : undefined;
                    const schedules = direct
                        ? [direct]
                        : await listSchedulesForDay(this.http, accessToken, this.day ?? "");
                    if (this.request !== request) return;
                    if (!schedules.length) {
                        preview.createEl("p", { text: "No tasks found on this date." });
                        return;
                    }
                    const details = preview.createDiv();
                    const showSelection = (schedule: RemoteTaskSchedule) => {
                        details.empty();
                        this.showSchedule(details, schedule, request);
                    };
                    if (direct) {
                        showSelection(direct);
                    } else {
                        new Setting(preview)
                            .setName("Choose the matching task")
                            .addDropdown((dropdown) => {
                                dropdown.addOption("", "Select a task");
                                for (const [index, schedule] of schedules.entries()) {
                                    const label = [
                                        schedule.title || "(untitled)",
                                        schedule.scheduledTime,
                                        schedule.taskListId,
                                        schedule.id,
                                    ]
                                        .filter(Boolean)
                                        .join(" · ");
                                    dropdown.addOption(String(index), label);
                                }
                                dropdown.onChange((selection) => {
                                    details.empty();
                                    if (selection !== "")
                                        showSelection(schedules[Number(selection)]!);
                                });
                            });
                        preview.appendChild(details);
                    }
                } catch (error) {
                    if (this.request !== request) return;
                    new Notice(
                        error instanceof Error ? error.message : "Could not read the schedule.",
                    );
                } finally {
                    accessToken = "";
                    if (this.request === request) {
                        if (tokenEl) tokenEl.value = "";
                        button.setDisabled(false);
                        taskInput.setDisabled(false);
                        tokenInput.setDisabled(false);
                    }
                }
            }),
        );
        contentEl.appendChild(preview);
    }

    private showSchedule(
        preview: HTMLElement,
        schedule: RemoteTaskSchedule,
        request: number,
    ): void {
        preview.createEl("p", { text: `Google task: ${schedule.title || "(untitled)"}` });
        preview.createEl("p", {
            text: schedule.scheduledDate
                ? `Scheduled: ${schedule.scheduledDate}${schedule.scheduledTime ? ` ${schedule.scheduledTime}` : ""}${schedule.timeZone ? ` (${schedule.timeZone})` : ""}`
                : "This task has no scheduled date.",
        });
        if (schedule.deadlineDate)
            preview.createEl("p", { text: `Deadline: ${schedule.deadlineDate}` });
        if (schedule.scheduledDate !== this.day) {
            preview.createEl("p", {
                text: "The scheduled date differs from this note. Select another task or re-import the note from Google.",
            });
            return;
        }
        if (schedule.scheduledTime && !remoteScheduledDue(schedule)) {
            preview.createEl("p", {
                text: "Google’s time will be saved as a detail only. It cannot be tied to one instant.",
            });
        }
        new Setting(preview).addButton((save) =>
            save
                .setButtonText("Apply to this note")
                .setCta()
                .onClick(async () => {
                    if (this.request !== request) return;
                    save.setDisabled(true);
                    try {
                        await this.apply(schedule);
                        this.close();
                        new Notice("Google task schedule saved to this note.");
                    } catch (error) {
                        new Notice(
                            error instanceof Error ? error.message : "Could not update the note.",
                        );
                        save.setDisabled(false);
                    }
                }),
        );
    }

    onClose(): void {
        this.request++;
        this.contentEl.empty();
    }
}
