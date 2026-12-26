import { beforePatch, callOriginal, Patch, replacePatch } from "@decky/ui";
import { EmuchievementsState } from "./hooks/achievementsContext";
import { AllAchievements, SteamAppAchievement } from "./SteamTypes";
import { keyFor } from "./AchievementSetsPatch";
import { backendLog } from "./backendLog";
import Logger from "./logger";

/**
 * Shows RetroAchievements unlocks on a shortcut's Activity tab, using Steam's own feed.
 *
 * The tab is drawn from window.appActivityStore, which holds one object per app, grouped by day.
 * Steam's server knows nothing about shortcuts, so this builds that object locally out of the same
 * "achievement unlocked" entries the server would send, and Steam renders its usual cards.
 *
 * Two rules keep the made-up entries local: a managed app is never fetched from Steam's server, and
 * its feed is never written to Steam's on-disk cache (it is rebuilt from RetroAchievements instead).
 */

const logger = new Logger("ActivityFeedPatch");

const ACHIEVEMENT_UNLOCKED = 2; // Steam's user news event type
// A card shows 7 badges, then a "+N" tile linking to a community page that shortcuts don't have.
const BADGES_PER_CARD = 7;
const RETRY_MS = 60000;

type UserData = NonNullable<AllAchievements["data"]>;
type Unlock = { id: string, time: number, achievement: SteamAppAchievement; };

const activityStore = (): any => (window as any).appActivityStore;

export class ActivityFeed
{
	private feeds = new Map<number, { data: UserData, feed: any; }>();
	private managed = new Set<number>();
	private busy = new Set<number>();
	private lastMiss = new Map<number, number>();
	private feedClass: any;
	private viewed = 0; // the shortcut whose Activity section was last drawn
	private active = false;

	constructor(private state: EmuchievementsState) { }

	/** Whether the game page should show the Activity section for this shortcut. */
	has(appId: number): boolean
	{
		// Read Steam's observable map first: that makes the page re-render once the feed lands in it.
		const current = activityStore()?.m_mapAppActivity?.get(appId);
		const shown = !!current && this.feeds.has(appId);
		if (shown) this.viewed = appId;
		return shown;
	}

	/** Builds or updates a shortcut's feed. Safe to call during a render: changes happen later. */
	async sync(appId: number): Promise<void>
	{
		if (!this.active || this.busy.has(appId)) return;
		const manager = this.state.managers.achievementManager;
		// Don't look up a game with no achievements again on every render
		if (!manager.isReady(appId) && Date.now() - (this.lastMiss.get(appId) ?? 0) < RETRY_MS) return;
		this.busy.add(appId);
		try
		{
			const data = (await manager.fetchAchievementsAsync(appId))?.user?.data;
			if (!this.active) return;
			if (!data)
			{
				this.lastMiss.set(appId, Date.now());
				return;
			}
			const entry = this.feeds.get(appId);
			if (entry?.data !== data) await this.build(appId, data);
			else if (activityStore().m_mapAppActivity.get(appId) !== entry.feed)
				activityStore().m_mapAppActivity.set(appId, entry.feed);
		}
		catch (err: any)
		{
			this.lastMiss.set(appId, Date.now());
			if (!this.feeds.has(appId)) this.managed.delete(appId);
			logger.error(`Failed to build the activity feed for ${appId}`, err);
			backendLog(`activity feed: failed for app ${appId}: ${err?.message ?? err}`);
		}
		finally
		{
			this.busy.delete(appId);
		}
	}

	private remove(appId: number): void
	{
		if (!this.feeds.delete(appId)) return;
		this.managed.delete(appId);
		activityStore()?.m_mapAppActivity?.delete(appId);
	}

	/** Steam doesn't export its per-app feed class, so take it from a feed Steam made itself. */
	private async findFeedClass(appId: number): Promise<any>
	{
		const store = activityStore();
		let sample = store.m_mapAppActivity.values().next().value;
		if (!sample)
		{
			await store.RestoreActivity(appId);
			sample = store.m_mapAppActivity.get(appId);
		}
		return sample?.constructor;
	}

	private async build(appId: number, data: UserData): Promise<void>
	{
		const unlocks: Unlock[] = Object.entries(data.achieved ?? {})
			.map(([id, achievement]) => ({ id: String(keyFor(id)), time: Math.round(achievement.rtUnlocked || 0), achievement }))
			.filter(it => it.time > 0)
			.sort((a, b) => b.time - a.time);
		if (unlocks.length === 0) return this.remove(appId);

		// Mark first, so asking Steam for a blank feed below can't go to its server
		this.managed.add(appId);
		this.feedClass ??= await this.findFeedClass(appId);
		if (!this.feedClass) throw new Error("Steam's activity feed class not found");

		const feed = new this.feedClass(appId);
		const details = new Map(unlocks.map(({ id, achievement }) => [id, {
			strID: id,
			strName: achievement.strName,
			strDescription: achievement.strDescription,
			strImage: achievement.strImage,
			flAchieved: achievement.flAchieved,
			bHidden: false,
		}]));
		feed.m_AchievementMap.set(appId, details);

		const steamId: string = activityStore().CMInterface.steamid.ConvertTo64BitString();
		const newsEvent = ({ id, time }: Unlock) => ({
			eventtime: () => time,
			eventtype: () => ACHIEVEMENT_UNLOCKED,
			steamid_actor: () => steamId,
			gameid: () => String(appId),
			achievement_names: () => [id],
		});

		const days = new Map<number, Unlock[]>();
		unlocks.forEach(unlock =>
		{
			const day: number = this.feedClass.GetLocalMidnightInRTime32(unlock.time);
			days.set(day, [...(days.get(day) ?? []), unlock]);
		});

		for (const [day, list] of Array.from(days))
		{
			await feed.AddUserNewsEvent(newsEvent(list[0]));
			const events = feed.m_mapActivityByDay.get(day);
			const first = events.allEvents[0];
			let card = first;
			for (let i = 1; i < list.length; i++)
			{
				if (i % BADGES_PER_CARD === 0)
				{
					card = new first.constructor(list[i].time, first.steamIDActor, first.gameid);
					events.AddEvent(card);
				}
				card.AddAchievements(newsEvent(list[i]), details);
			}
			events.allEvents.forEach((it: any) =>
			{
				// Steam draws no card for an app without a visible store page, which no shortcut has. App 0 skips
				// that check. Set after adding: Steam throws away entries created with a gameid of "0".
				Object.defineProperty(it, "appid", { get: () => 0 });
				// No comments or ratings: they would be posted to Steam against an entry it doesn't have
				it.commentThreads.splice(0);
			});
		}
		feed.SortEvents();
		feed.m_bNoMoreHistoryAvailable = true; // every unlock is here, so no "load more" button

		if (!this.active) return;
		this.feeds.set(appId, { data, feed });
		activityStore().m_mapAppActivity.set(appId, feed);
		backendLog(`activity feed: ${unlocks.length} unlocks over ${days.size} day(s) for app ${appId}`);
	}

	/**
	 * The cards report app 0 (see build), so pressing a badge asks for app 0's achievements page. Swap in
	 * the shortcut on screen, which gives the same page its "Your Stuff" achievements open.
	 */
	private fixBadgeLinks(): Patch | undefined
	{
		const routes = (window as any).DFL?.findVar?.((value: any) =>
			typeof value?.Library?.App?.Achievements?.My?.Individual === "function");
		if (!routes) return undefined;
		return beforePatch(routes.Library.App.Achievements.My, "Individual", (args: any[]) =>
		{
			if (args[0] === 0 && this.viewed) args[0] = this.viewed;
		});
	}

	patch(): Patch
	{
		const store = activityStore();
		if (!store?.m_mapAppActivity)
		{
			backendLog("activity feed: Steam's activity store NOT found - patch not applied");
			return { unpatch: () => { } } as Patch;
		}
		this.active = true;

		// Only Steam's data store and route table are patched. Leave its components alone: they are MobX
		// observers, whose render can't be reassigned, and they also draw the Activity tab of every Steam game.
		const badgeLinks = this.fixBadgeLinks();
		const patches: (Patch | undefined)[] = [
			replacePatch(store, "FetchLatestActivityFromServer", ([appId]: any[]) =>
			{
				if (!this.managed.has(appId)) return callOriginal;
				store.m_setAppFetchRequested?.delete(appId);
				return Promise.resolve();
			}),
			replacePatch(store, "SaveActivity", ([appId]: any[]) =>
				this.managed.has(appId) ? Promise.resolve() : callOriginal),
			badgeLinks,
		];
		backendLog(`activity feed: patch applied (badge links ${badgeLinks ? "fixed" : "NOT fixed"})`);

		return {
			unpatch: () =>
			{
				this.active = false;
				Array.from(this.feeds.keys()).forEach(appId => this.remove(appId));
				this.managed.clear();
				patches.forEach(p => p?.unpatch());
			}
		} as Patch;
	}
}
