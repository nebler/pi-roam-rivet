// The computer on the page: how one is made, its settings, and under each chat whether it is awake.
import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, type Static, Translations } from "@earendil-works/pi-roam/v1";
import { ComputerIcon, type MakeProps, RowList, RowNote, type ThingSettingsProps, thingPage, useMakeState, useMessages, useThing, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { RivetComputer, type State } from "./contract.ts";
import { messages } from "./messages.ts";
import { rivetComputerPlugin } from "./plugin.ts";

const COMPUTER = ["computer"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, RivetComputer, {
		title: messages.message("computer"),
		icon: ComputerIcon,
		views: [],
		configuration: true,
		make: { component: Make },
		settings: { component: Settings, read: COMPUTER },
	});
	composerPart(self, { slot: "footer", part: rivetComputerPlugin.id("state"), component: ChatState });
	self.contribute(Translations, messages.translations);
});

function Make({ onState }: MakeProps<Record<string, never>>) {
	const { t } = useMessages(messages);
	useMakeState(onState, () => ({ kind: "ready", input: {} }), []);
	return (
		<Stack align="stretch" data-rivet-make gap="small">
			<Text>{t("makeWhat")}</Text>
			<Text>{t("makeSleep")}</Text>
			<RowNote>{t("makeAccess")}</RowNote>
		</Stack>
	);
}

function Settings({ held, workspace, thing, readOnly }: ThingSettingsProps<typeof RivetComputer, typeof COMPUTER>) {
	const { t } = useMessages(messages);
	const state = held.data.computer;
	return (
		<>
			<Stack align="stretch" data-rivet-computer={state} gap="small">
				<RowList>
					<ValueRow label={t("state")} control={<Dot state={state} words={t(state)} />} />
				</RowList>
				<RowNote>{t("watching")}</RowNote>
				<RowNote>{t("removeHelp")}</RowNote>
			</Stack>
			<MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />
		</>
	);
}

function ChatState({ where }: ComposerButtonProps) {
	return where.session === undefined ? null : <SessionState session={where.session} conversation={where.conversation} />;
}

/** Shows nothing for a chat on another kind of machine. */
function SessionState({ session, conversation }: { session: SessionId; conversation: ComposerButtonProps["where"]["conversation"] }) {
	const { t } = useMessages(messages);
	const where = useConversationLocation(session, conversation);
	const machine = where.kind === "ready" ? where.chosen?.machine : undefined;
	const found = useThing(RivetComputer, session, machine as never, COMPUTER);
	if (machine === undefined || found.kind !== "ready") return null;
	const state = found.held.data.computer;
	return (
		<span data-rivet-chat-state={state} style={{ font: "var(--semantic-typography-ui-secondary)", paddingInline: "var(--semantic-dimension-space-padding-small)" }}>
			<Dot state={state} words={t("computerIs", t(state))} />
		</span>
	);
}

type StateName = Static<typeof State>;

const COLOR: Record<StateName, string> = {
	awake: "var(--semantic-color-background-fill-primary-positive)",
	starting: "var(--semantic-color-background-fill-primary-warning)",
	asleep: "var(--semantic-color-icon-secondary)",
	new: "var(--semantic-color-icon-secondary)",
	unknown: "var(--semantic-color-background-fill-primary-negative)",
};

/** Filled while the computer is awake, hollow while it sleeps. */
function Dot({ state, words }: { state: StateName; words: string }) {
	const hollow = state === "asleep" || state === "new";
	return (
		<Stack align="center" direction="row" gap="xSmall">
			<span aria-hidden style={{ width: 8, height: 8, borderRadius: 4, border: `1.5px solid ${COLOR[state]}`, background: hollow ? "none" : COLOR[state] }} />
			<span>{words}</span>
		</Stack>
	);
}
