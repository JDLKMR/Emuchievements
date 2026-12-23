import
	{
		ChangeEvent,
		FC,
		useEffect,
		useRef,
		useState,
		VFC
	} from "react";
import
{
	Field,
	Focusable,
	PanelSection, PanelSectionRow,
	SidebarNavigation,
	TextField,
	ToggleField,
	Navigation,
	Dropdown,
	ButtonItem,
	DialogButton,
} from "@decky/ui";
import { useEmuchievementsState } from "../hooks/achievementsContext";
import { toaster } from "@decky/api";
import { ReactMarkdown, ReactMarkdownOptions } from "react-markdown/lib/react-markdown";
import remarkGfm from "remark-gfm";
import { useTranslations } from "../useTranslations";
import { StyledButtonItem } from "./styleWrapper";

interface MarkdownProps extends ReactMarkdownOptions
{
	onDismiss?: () => void;
}

const Markdown: FC<MarkdownProps> = (props) =>
{
	return (
		<Focusable>
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				components={{
					div: (nodeProps) => <Focusable {...nodeProps.node.properties}>{nodeProps.children}</Focusable>,
					a: (nodeProps) =>
					{
						const aRef = useRef<HTMLAnchorElement>(null);
						return (
							// TODO fix focus ring
							<Focusable
								onActivate={() => { }}
								onOKButton={() =>
								{
									props.onDismiss?.();
									Navigation.NavigateToExternalWeb(aRef.current!.href);
								}}
								style={{ display: 'inline' }}
							>
								<a ref={aRef} {...nodeProps.node.properties}>
									{nodeProps.children}
								</a>
							</Focusable>
						);
					},
				}}
				{...props}
			>{props.children}</ReactMarkdown>
		</Focusable>
	);
};

const GeneralSettings: VFC = () =>
{
	const t = useTranslations();
	const { settings } = useEmuchievementsState();
	return (<div style={{
		marginTop: '40px',
		height: 'calc( 100% - 40px )',
	}}>
		<PanelSection title={t("settingsPrefixes")}>
			<PanelSectionRow>
				<div style={{ fontSize: '12px', opacity: 0.6, paddingBottom: '8px' }}>
					{t("settingsPrefixesDescription")}
				</div>
			</PanelSectionRow>

			<PanelSectionRow>
				<ToggleField
					label={t("settingsPrefixLocked")}
					checked={settings.general.show_locked_prefix ?? false}
					onChange={async (checked) => {
						settings.general.show_locked_prefix = checked;
						await settings.writeSettings();
					}}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<ToggleField
					label={t("settingsPrefixUnlocked")}
					checked={settings.general.show_unlocked_prefix ?? false}
					onChange={async (checked) => {
						settings.general.show_unlocked_prefix = checked;
						await settings.writeSettings();
					}}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<ToggleField
					label={t("settingsPrefixHardcore")}
					checked={settings.general.show_hardcore_prefix ?? false}
					onChange={async (checked) => {
						settings.general.show_hardcore_prefix = checked;
						await settings.writeSettings();
					}}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<ToggleField
					label={t("settingsPrefixCasual")}
					checked={settings.general.show_casual_prefix ?? false}
					onChange={async (checked) => {
						settings.general.show_casual_prefix = checked;
						await settings.writeSettings();
					}}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<ToggleField
					label={t("settingsPrefixMissable")}
					checked={settings.general.show_missable_prefix ?? false}
					onChange={async (checked) => {
						settings.general.show_missable_prefix = checked;
						await settings.writeSettings();
					}}
				/>
			</PanelSectionRow>
		</PanelSection>
	</div>);
};

const RetroAchievementsSettings: VFC = () =>
{
	const t = useTranslations();
	const { loadingData, login, settings } = useEmuchievementsState();
	const [loginData , setLoginData] = useState({
		username: '',
		api_key: '',
	});

	const onInputChange = (event: ChangeEvent<HTMLInputElement>, inputName: 'username' | 'api_key') => {
		setLoginData((value) => ({
			...value,
			[inputName]: event.target.value,
		}));
	}

	useEffect(() => {
		setLoginData({
			username: settings.retroachievements.username,
			api_key: settings.retroachievements.api_key
		})
	}, [settings.retroachievements.username, settings.retroachievements.api_key]);

	return (<div style={{
		marginTop: '40px',
		height: 'calc( 100% - 40px )',
	}}>
		<PanelSection title={t("settingsRetroAchievements")}>
			<PanelSectionRow>
				{/* paddingBottom keeps a little space between this box and the Username field. */}
				<div style={{ paddingBottom: '12px' }}>
					<Field label={t("settingsInstructions")}>
						<Markdown>
							{t("settingsInstructionsMD")}
						</Markdown>
					</Field>
				</div>
			</PanelSectionRow>

			<PanelSectionRow>
				<TextField
					label={t("settingsUsername")}
					value={loginData.username}
					disabled={loadingData.globalLoading}
					onChange={(event) => onInputChange(event, 'username')}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<TextField
					label={t("settingsAPIKey")}
					value={loginData.api_key}
					bIsPassword={true}
					disabled={loadingData.globalLoading}
					onChange={(event) => onInputChange(event, 'api_key')}
				/>
			</PanelSectionRow>

			<PanelSectionRow>
				<StyledButtonItem disabled={loadingData.globalLoading} onClick={
					async () =>
					{
						const { username, api_key } = loginData;

						const result = await login({
							username,
							api_key,
						});

						toaster.toast({
							title: t("title"),
							body: result ? t("loginSuccess") : t("loginFailed")
						});
					}}>
					Login
				</StyledButtonItem>
			</PanelSectionRow>
		</PanelSection>
	</div>);
};

const CustomIdsOverrides: VFC = () => {
	type TableRowsProps = {
		appId: string | undefined | null;
		retroAchievementAppId: string | undefined;
	}

	const [tableRows, setTableRows] = useState<TableRowsProps[]>([])
	const emuchievementsState = useEmuchievementsState();
	const onChangeRetroAchievementsId = (index: number, appId: string) => {
		const newRows = [...tableRows]
		newRows[index].retroAchievementAppId = appId;

		setTableRows(newRows);
	}

	const onGameChange = (index: number, appId: string) => {
		const newRows = [...tableRows];
		newRows[index].appId = appId;

		setTableRows(newRows);
	}

	const { custom_ids_overrides }= emuchievementsState.settings.data.cache;
	const gameOptions = Object.keys(custom_ids_overrides)
		.map((item) => {
			const idAsNumber = Number.parseInt(item, 10);
			const currentApp = custom_ids_overrides[idAsNumber];

			return {
				data: item,
				appId: item,
				retroAchievementAppId: currentApp.retro_achivement_game_id,
				label: currentApp.name ?? item,
			}
		}).sort((a, b) => a.label.localeCompare(b.label));

	useEffect(() => {
		setTableRows([
			...gameOptions
				.filter((option) => option.retroAchievementAppId)
				.map((item) => ({
					appId: `${item.appId}`,
					retroAchievementAppId: `${item.retroAchievementAppId}`
				})),
			{
				appId: undefined,
				retroAchievementAppId: undefined,
			},
		])
	}, [])

	const save = async () => {
		const appsToAdd = tableRows.filter((row) => row.appId);

		for (const app of appsToAdd) {
			const { appId, retroAchievementAppId } = app;

			if (!appId) {
				continue
			}

			const appIdAsNumber = Number.parseInt(appId, 10);

			if (!retroAchievementAppId) {
				emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber] = {
					...emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber],
					retro_achivement_game_id: null,
					hash: null,
				}

				continue;
			}

			const retroAchievementAppIdAsNumber = Number.parseInt(retroAchievementAppId, 10);

			if (Number.isNaN(retroAchievementAppIdAsNumber) || retroAchievementAppIdAsNumber <= 0) {
				emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber] = {
					...emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber],
					retro_achivement_game_id: null,
					hash: null,
				}

				continue
			}

			emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber] = {
				...emuchievementsState.settings.data.cache.custom_ids_overrides[appIdAsNumber],
				retro_achivement_game_id: Number.parseInt(retroAchievementAppId),
			};
		}

		await emuchievementsState.settings.writeSettings();
	}

	const addRow = () => {
		setTableRows([...tableRows, {
			appId: undefined,
			retroAchievementAppId: undefined,
		}]);
	}

	const onRescan = async (index: number, appIdStr: string | undefined) => {
		if (!appIdStr) {
			return;
		}

		const appId = Number.parseInt(appIdStr, 10);
		if (Number.isNaN(appId)) {
			return;
		}

		const { managers: { achievementManager } } = emuchievementsState;

		achievementManager.clearCacheForAppId(appId);

		try {
			await achievementManager.getAchievementsForGame(appId);
		} catch (e) {
			// A rescan failing (e.g. RetroAchievements being rate-limited) shouldn't
			// crash the settings page - just report it below like a "not found".
		}

		const updated = emuchievementsState.settings.data.cache.custom_ids_overrides[appId];
		const newRows = [...tableRows];
		newRows[index] = {
			appId: appIdStr,
			retroAchievementAppId: updated?.retro_achivement_game_id ? `${updated.retro_achivement_game_id}` : undefined,
		};
		setTableRows(newRows);

		toaster.toast({
			title: t("title"),
			body: updated?.retro_achivement_game_id ? t("rescanFound") : t("rescanNotFound"),
		});
	}

	const t = useTranslations();

	return (
		<div style={{
			marginTop: '40px',
			height: 'calc(100% - 40px)',
		}}>
			<ButtonItem layout="below" onClick={() => save()}>
				{ t('settingsCustomIdsOverridesSave')}
			</ButtonItem>

			<PanelSection>
				<div style={{overflow: 'scroll',height: '100%',}}>
					<div
						className="header-row"
						style={{
							gridTemplateColumns: '1fr 110px 100px',
							columnGap: '10px',
							display: 'grid',
						}}
					>
						<div style={{padding: '4px 10px',textAlign: 'center',fontWeight: 600}}>
							Game
						</div>

						<div style={{padding: '4px 10px',textAlign: 'center',fontWeight: 600}}>
							RA Id
						</div>

						<div style={{padding: '4px 10px',textAlign: 'center',fontWeight: 600}}>
						</div>
					</div>
				</div>

				{tableRows.map((row, idx) => (
					<Focusable
						key={row.appId}
						flow-children="horizontal"
						style={{
							gridTemplateColumns: '1fr 110px 100px',
							columnGap: '10px',
							alignItems: 'center',
							padding: '4px 0px',
							display: 'grid',
						}}
					>
						<Dropdown
							rgOptions={gameOptions}
							selectedOption={row.appId}
							onChange={(e) => onGameChange(idx, e.data)}
						/>

						<TextField
							mustBeNumeric
							defaultValue={row.retroAchievementAppId}
							onChange={(e) =>
								onChangeRetroAchievementsId(idx, e.target.value)
							}
						/>

						<DialogButton
							disabled={!row.appId}
							onClick={() => void onRescan(idx, row.appId ?? undefined)}
							style={{
								minWidth: 0,
								padding: '10px 8px',
								fontSize: '13px',
							}}
						>
							{t('settingsCustomIdsOverridesRescan')}
						</DialogButton>
					</Focusable>
				))}

				<ButtonItem layout="below" onClick={() => addRow()}>
					{ t('settingsCustomIdsOverridesAddRow')}
				</ButtonItem>
			</PanelSection>
		</div>
	);
}

export const SettingsComponent: VFC = () =>
{
	const t = useTranslations();
	return <SidebarNavigation title={t("settingsTitle")} showTitle pages={[
		{
			title: t("settingsGeneral"),
			content: <GeneralSettings />,
		},
		{
			title: t("settingsRetroAchievements"),
			content: <RetroAchievementsSettings />,
		},
		{
			title: t("settingsCustomIdsOverrides"),
			content: <CustomIdsOverrides />,
		}
	]} />;
};
