import { browser } from "@wdio/globals";
import { expect } from "chai";
import { describe, it } from "mocha";

describe("import a task’s schedule from the command palette", () => {
    it("updates the existing note only after selecting the Google task", async () => {
        const path = "tasks/overdue/scheduled-task-mcp.md";
        await browser.executeObsidian(async ({ app }, path) => {
            if (!app.vault.getAbstractFileByPath("tasks")) await app.vault.createFolder("tasks");
            if (!app.vault.getAbstractFileByPath("tasks/overdue"))
                await app.vault.createFolder("tasks/overdue");
            Object.assign(window, {
                __gsyncHttp: async () => ({
                    status: 200,
                    headers: {},
                    text: "",
                    json: {
                        jsonrpc: "2.0",
                        id: 1,
                        result: {
                            structuredContent: {
                                tasks: [
                                    {
                                        id: "mcp-1",
                                        title: "Scheduled task",
                                        taskListId: "mcp-list",
                                        scheduledDate: "2027-05-01",
                                        scheduledTime: "09:35:00",
                                        timeZone: "Pacific/Auckland",
                                        deadlineDate: "2027-05-03",
                                    },
                                ],
                            },
                        },
                    },
                }),
            });
            const file = await app.vault.create(
                path,
                '---\ntitle: Scheduled task\ngoogleId: rest-1\ntasklist: rest-list\ndue: "2027-05-01"\n---\nKeep this body.\n',
            );
            await app.workspace.getLeaf().openFile(file);
            const commands = (
                app as unknown as { commands: { executeCommandById(id: string): boolean } }
            ).commands;
            commands.executeCommandById("google-sync:import-google-task-schedule");
        }, path);

        const token = browser.$(".modal input[type=password]");
        await token.waitForExist();
        await token.setValue("not-a-real-token");
        await browser.$(".modal button=Read schedule").click();
        const select = browser.$(".modal select");
        await select.waitForExist();
        await select.selectByIndex(1);
        const apply = browser.$(".modal button=Apply to this note");
        await apply.waitForExist();

        const idInput = browser.$(".modal input:not([type=password])");
        await idInput.setValue("different-id");
        await apply.waitForExist({ reverse: true });

        await idInput.setValue(" ");
        await token.setValue("not-a-real-token");
        await browser.$(".modal button=Read schedule").click();
        await select.waitForExist();
        await select.selectByIndex(1);
        await apply.click();

        const result = await browser.executeObsidian(async ({ app, obsidian }, path) => {
            const file = app.vault.getAbstractFileByPath(path);
            if (!(file instanceof obsidian.TFile)) throw new Error("Task note missing");
            return app.vault.read(file);
        }, path);
        expect(result).to.include("2027-05-01T09:35:00+12:00");
        expect(result).to.include("googleTaskMcpLink:");
        expect(result).to.include("mcpId: mcp-1");
        expect(result).to.include("googleId: rest-1");
        expect(result).to.include("deadlineDate:");
        expect(result).to.include("2027-05-03");
        expect(result).to.include("Keep this body.");
    });

    it("requires a fresh match for a relinked note and blocks an unscheduled task", async () => {
        const path = "tasks/scheduled-task-relinked.md";
        const initial =
            '---\ntitle: Scheduled task\ngoogleId: rest-2\ntasklist: rest-list\ndue: "2027-05-01"\n' +
            "googleTaskMcpLink:\n  googleId: rest-1\n  tasklist: rest-list\n  mcpId: old-mcp\n---\n";
        await browser.executeObsidian(
            async ({ app }, path, initial) => {
                if (!app.vault.getAbstractFileByPath("tasks"))
                    await app.vault.createFolder("tasks");
                Object.assign(window, {
                    __gsyncHttp: async () => ({
                        status: 200,
                        headers: {},
                        text: "",
                        json: {
                            jsonrpc: "2.0",
                            id: 1,
                            result: {
                                structuredContent: { id: "unscheduled", title: "Unscheduled" },
                            },
                        },
                    }),
                });
                const file = await app.vault.create(path, initial);
                await app.workspace.getLeaf().openFile(file);
                const commands = (
                    app as unknown as { commands: { executeCommandById(id: string): boolean } }
                ).commands;
                commands.executeCommandById("google-sync:import-google-task-schedule");
            },
            path,
            initial,
        );

        const field = browser.$(".modal input:not([type=password])");
        await field.waitForExist();
        expect(await field.getValue()).to.equal("");
        await field.setValue("unscheduled");
        await browser.$(".modal input[type=password]").setValue("not-a-real-token");
        await browser.$(".modal button=Read schedule").click();
        await browser.$(".modal p*=The scheduled date differs from this note").waitForExist();
        expect(await browser.$(".modal button=Apply to this note").isExisting()).to.equal(false);

        const result = await browser.executeObsidian(async ({ app, obsidian }, path) => {
            const file = app.vault.getAbstractFileByPath(path);
            if (!(file instanceof obsidian.TFile)) throw new Error("Task note missing");
            return app.vault.read(file);
        }, path);
        expect(result).to.equal(initial);
        await browser.keys("Escape");
    });
});
