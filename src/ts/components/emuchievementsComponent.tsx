import { CSSProperties, useEffect, useState, VFC } from "react";
import
{
	Field,
	Navigation,
	PanelSection,
	PanelSectionRow,
	ProgressBar
} from "@decky/ui";
import { toaster } from "@decky/api";
import { useEmuchievementsState } from "../hooks/achievementsContext";
import { FaCog, FaSync, FaTimes, FaTrash } from "react-icons/fa";
import { format, useTranslations } from "../useTranslations";
import React from "react";
import { StyledButtonItem } from "./styleWrapper";

// Buttons fill the panel's width with their icon + label centred. (Without layout="below" a
// ButtonItem uses its inline layout: the button is sized to its content and pushed into the
// right-hand column, which is what made these run off the right edge of the screen.)
const buttonContent: CSSProperties = {
	display: "flex",
	alignItems: "center",
	justifyContent: "center",
	gap: "8px",
	width: "100%",
};

export const SettingsButton: VFC = () =>
{
	const t = useTranslations();

	return (
		<StyledButtonItem layout="below" style={buttonContent} onClick={() =>
		{
			Navigation.CloseSideMenus();
			Navigation.Navigate("/emuchievements/settings");
		}}
		>
			<FaCog />
			{t("settings")}
		</StyledButtonItem>
	);
};

export const RefreshButton: VFC = () =>
{
	const t = useTranslations();
	const { refresh } = useEmuchievementsState();

	return (
		<StyledButtonItem layout="below" style={buttonContent} onClick={() => 
		{
			void refresh();
		}}
		>
			<FaSync />
			{t("refresh")}
		</StyledButtonItem>
	);
};

export const CacheButton: VFC = () =>
{
	const t = useTranslations();
	const { managers: { achievementManager } } = useEmuchievementsState();

	return (
		<StyledButtonItem layout="below" style={buttonContent} onClick={() => 
		{
			achievementManager.clearCache();
			void achievementManager.saveCache();
			toaster.toast({
				title: t("title"),
				body: t("cacheCleared"),
			});
		}}
		>
			<FaTrash />
			{t("clear")}
		</StyledButtonItem>
	);
};

// One text row of the scan panel. Long titles / hashes / error messages wrap instead of
// running off the edge.
const rowText: CSSProperties = {
	width: "100%",
	boxSizing: "border-box",
	textAlign: "center",
	whiteSpace: "normal",
	overflowWrap: "anywhere",
};

const NBSP = "\u00A0"; // keeps an empty row at its normal height so the panel doesn't jump around

export const CancelButton: VFC = () =>
{
	const t = useTranslations();
	const { managers: { achievementManager } } = useEmuchievementsState();

	return (
		<StyledButtonItem layout="below" style={buttonContent} onClick={() =>
		{
			achievementManager.cancelScan();
		}}
		>
			<FaTimes />
			{t("cancel")}
		</StyledButtonItem>
	);
};

export const LoadingProgressBar: VFC = () =>
{
	const t = useTranslations();
	const { loadingData } = useEmuchievementsState();
	const color = loadingData.errored ? "red" : undefined;
	const infoRow = (
		<PanelSectionRow>
			<div style={{ ...rowText, color }} className="ProgressBarDescription_debug">
				{loadingData.errored ? <>{t("error")}<br /></> : undefined}
				{loadingData.description || NBSP}
			</div>
		</PanelSectionRow>
	);

	// Not scanning (e.g. after an error): just the message, no bar.
	if (!loadingData.globalLoading)
	{
		return infoRow;
	}

	const percentage = Number.isFinite(loadingData.percentage) ? loadingData.percentage : 0;

	return (
		<>
			<PanelSectionRow>
				<div style={{ ...rowText, fontWeight: 600 }}>{loadingData.game || NBSP}</div>
			</PanelSectionRow>
			<PanelSectionRow>
				<div style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%" }}>
					<div style={{ flex: 1, minWidth: 0 }}>
						<ProgressBar nProgress={percentage} indeterminate={loadingData.fetching} />
					</div>
					{!loadingData.fetching ?
						<div style={{ flexShrink: 0, fontSize: "12px" }}>{`${loadingData.processed}/${loadingData.total}`}</div> : undefined}
				</div>
			</PanelSectionRow>
			{infoRow}
			<PanelSectionRow>
				<div style={{ ...rowText, fontSize: "12px", opacity: 0.7 }}>
					{loadingData.hash ? format(t("hashLabel"), loadingData.hash) : NBSP}
				</div>
			</PanelSectionRow>
		</>
	);
};

// One game in the list: bar on the left (takes whatever width is left), count on the right.
const gameRow: CSSProperties = {
	display: "flex",
	alignItems: "center",
	gap: "10px",
	width: "100%",
	boxSizing: "border-box",
};

const gameCount: CSSProperties = {
	flexShrink: 0,
	fontSize: "12px",
	whiteSpace: "nowrap",
	textAlign: "right",
};

export const GameList: VFC = () =>
{
	const { apps, managers: { achievementManager } } = useEmuchievementsState();
	const [appIds, setAppIds] = useState<number[]>();
	useEffect(() =>
	{
		apps.then(setAppIds);
	});

	return <>{appIds?.map(appId =>
	{
		// Fetch all the achievements for each appId.
		const achievements = achievementManager.fetchAchievementsProgress(appId);
		// If there are achievements, render them in a progress bar.
		if (!!achievements)
		{
			return (
				<PanelSectionRow key={appId}>
					<Field
						label={appStore.GetAppOverviewByAppID(appId).display_name}
						childrenLayout="below"
						childrenContainerWidth="max"
						onActivate={() =>
						{
							Navigation.Navigate(`/library/app/${appId}/achievements/my/individual`);
							Navigation.CloseSideMenus();
						}}>
						{/* Title on top; the bar fills the rest of the row and the count sits to its right.
						    minWidth: 0 lets the bar shrink so it can't push the row past the menu's edge. */}
						<div style={gameRow}>
							<div style={{ flex: 1, minWidth: 0 }}>
								<ProgressBar nProgress={achievements.percentage} />
							</div>
							<div style={gameCount}>{`${achievements.achieved}/${achievements.total}`}</div>
						</div>
					</Field>
				</PanelSectionRow>
			);
		} else return undefined;
	})}</>;
};

export const EmuchievementsComponent: VFC = () =>
{
	const { loadingData } = useEmuchievementsState();

	return (
		loadingData.globalLoading ?
			<PanelSection>
				<PanelSectionRow>
					<SettingsButton />
				</PanelSectionRow>
				<LoadingProgressBar />
				<PanelSectionRow>
					<CancelButton />
				</PanelSectionRow>
			</PanelSection> : (loadingData.errored ?
				<PanelSection>
					<PanelSectionRow>
						<SettingsButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<RefreshButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<CacheButton />
					</PanelSectionRow>
					<LoadingProgressBar />
				</PanelSection> :
				<PanelSection>
					<PanelSectionRow>
						<SettingsButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<RefreshButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<CacheButton />
					</PanelSectionRow>
					<GameList />
				</PanelSection>)
	);
};