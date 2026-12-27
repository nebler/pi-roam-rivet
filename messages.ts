// The words people read.
import { rivetComputerPlugin } from "./plugin.ts";

export const messages = rivetComputerPlugin.messages({
	en: {
		computer: "Rivet computer",
		makeWhat: "A small computer of its own for the agent. It can't reach your files on this device.",
		makeSleep: "It sleeps when nobody uses it. The next message wakes it, and its files are still there.",
		makeAccess: "People with Use and agents with Work here can run anything on it, and share its files. On a Linux computer, run only code you trust.",
		state: "State",
		awake: "Awake",
		asleep: "Asleep",
		starting: "Starting",
		new: "Not started yet",
		unknown: "Rivet doesn't answer",
		computerIs: (state: string) => `Computer: ${state.toLowerCase()}`,
		watching: "Looking at this page doesn't wake the computer.",
		removeHelp: "Removing this computer deletes its files. You can't get them back.",
		noWork: "The agent may no longer work on this computer.",
	},
});
