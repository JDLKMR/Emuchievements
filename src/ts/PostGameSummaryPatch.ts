import { Patch } from "@decky/ui";
import { EmuchievementsState } from "./hooks/achievementsContext";
import { keyFor } from "./AchievementSetsPatch";
import { backendLog } from "./backendLog";
import Logger from "./logger";

/**
 * Fills Steam's own Post-Game Summary for shortcuts with RetroAchievements unlocks.
 *
 * Steam keeps one list of recent "session events" per app in window.appSpotlightStore and draws the summary
 * from it. Steam decides how far back the list goes (3 days, or since the summary was last closed).
 * The game page must also list the "postgamesummary" section, which Steam leaves off for shortcuts.
 */

const logger = new Logger("PostGameSummaryPatch");
const RETRY_MS = 60000;

const spotlightStore = (): any => (window as any).appSpotlightStore;

export class PostGameSummary
{
	private added = new Map<number, Set<any>>(); // the notifications we handed to Steam, per app
	private busy = new Set<number>();
	private lastMiss = new Map<number, number>();
	private active = false;

	constructor(private state: EmuchievementsState) { }

	/** Adds any recent unlocks Steam doesn't list yet. Safe to call during a render: changes happen later. */
	async sync(appId: number): Promise<void>
	{
		if (!this.active || this.busy.has(appId)) return;
		const manager = this.state.managers.achievementManager;
		if (!manager.isReady(appId) && Date.now() - (this.lastMiss.get(appId) ?? 0) < RETRY_MS) return;
		this.busy.add(appId);
		try
		{
			const data = (await manager.fetchAchievementsAsync(appId))?.user?.data;
			if (!data)
			{
				this.lastMiss.set(appId, Date.now());
				return;
			}
			if (!this.active) return;

			const store = spotlightStore();
			const since: number = store.GetStartOfSessionTimestamp(appId);
			const recent = Object.entries(data.achieved ?? {})
				.filter(([, achievement]) => (achievement.rtUnlocked || 0) > since)
				.sort(([, a], [, b]) => (a.rtUnlocked || 0) - (b.rtUnlocked || 0)); // Steam shows the last one added first
			if (recent.length === 0) return;

			const appData = store.GetOrCreateAppData(appId);
			const listed = new Set(appData.m_session.GetSessionEvents().map((it: any) => it.m_achievement?.achievement.strID));
			const ours = this.added.get(appId) ?? new Set<any>();
			let count = 0;
			for (const [id, achievement] of recent)
			{
				// Same id the achievement set patch reports, so the card's rarity lookup matches
				const strID = String(keyFor(id));
				if (listed.has(strID)) continue;
				const notification = {
					unAppID: appId,
					nCurrentProgress: 1,
					nMaxProgress: 1,
					achievement: { ...achievement, strID, bAchieved: true },
				};
				ours.add(notification);
				store.OnAchievementNotification(notification);
				count++;
			}
			if (count === 0) return;
			this.added.set(appId, ours);
			// Steam's first update also asks for screenshots and clips. If that fails for a shortcut it never
			// finishes, so publish the summary directly as well.
			await store.UpdatePostGameSummaryForApp_Internal(appData);
			backendLog(`post-game summary: added ${count} unlocks for app ${appId}`);
		}
		catch (err: any)
		{
			this.lastMiss.set(appId, Date.now());
			logger.error(`Failed to fill the post-game summary for ${appId}`, err);
			backendLog(`post-game summary: failed for app ${appId}: ${err?.message ?? err}`);
		}
		finally
		{
			this.busy.delete(appId);
		}
	}

	patch(): Patch
	{
		if (typeof spotlightStore()?.OnAchievementNotification !== "function")
		{
			backendLog("post-game summary: Steam's spotlight store NOT found - patch not applied");
			return { unpatch: () => { } } as Patch;
		}
		this.active = true;
		backendLog("post-game summary: ready");

		return {
			unpatch: () =>
			{
				this.active = false;
				this.added.forEach((ours, appId) =>
				{
					const appData = spotlightStore().GetOrCreateAppData(appId);
					const events = appData.m_session.GetSessionEvents();
					for (let i = events.length - 1; i >= 0; i--)
						if (ours.has(events[i].m_achievement)) events.splice(i, 1);
					void spotlightStore().UpdatePostGameSummaryForApp_Internal(appData);
				});
				this.added.clear();
			}
		} as Patch;
	}
}
