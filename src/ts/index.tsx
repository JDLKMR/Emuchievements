import
{
	afterPatch,
	beforePatch,
	callOriginal,
	findModuleChild,
	Patch,
	replacePatch,
	Router,
	staticClasses
} from "@decky/ui";
import { definePlugin, routerHook } from "@decky/api";
import { FaClipboardCheck } from "react-icons/fa";
import { SettingsComponent } from "./components/settingsComponent";
import { EmuchievementsComponent } from "./components/emuchievementsComponent";
import { EmuchievementsState, EmuchievementsStateContextProvider } from "./hooks/achievementsContext";
import Logger from "./logger";
import
{
	AppDetailsStore, AppStore,
	CollectionStore,
	SteamAppAchievement,
	SteamAppOverview
} from "./SteamTypes";
import { checkOnlineStatus, waitForOnline } from "./steam-utils";
import { EventBus, MountManager } from "./System";
import { patchAppPage } from "./RoutePatches";
import { invalidateAchievementQueries, patchAchievementSets } from "./AchievementSetsPatch";
import { ActivityFeed } from "./ActivityFeedPatch";
import { PostGameSummary } from "./PostGameSummaryPatch";
import { backendLog } from "./backendLog";
import { runInAction } from "mobx";
import { getTranslateFunc } from "./useTranslations";
import { GameListComponent } from "./components/gameListComponent";
import { StoreCategory } from "./AchievementsManager"
declare global
{
	// @ts-ignore
	let SteamClient: SteamClient;
	let appStore: AppStore;
	// @ts-ignore
	let appDetailsStore: AppDetailsStore;

	let appDetailsCache: any;
	// let appDetailsCache: {
	// 	SetCachedDataForApp(appid: number, field: string, number: number, data: any): void;
	// };

	let appAchievementProgressCache: {
		m_achievementProgress: {
			nVersion: number,
			mapCache: Map<number, {
				all_unlocked: boolean,
				appid: number,
				cache_time: number,
				percentage: number,
				total: number,
				unlocked: number;
			}>;
		};
		RequestCacheUpdate(): Promise<void>;
		LoadCacheFile(): Promise<void>;
		SaveCacheFile(): Promise<void>;
	};

	let collectionStore: CollectionStore;
}

/**
 * The class that picks which sections a game page shows. Current Steam clients don't export it, so
 * searching exports alone finds nothing; DFL.findVar also searches module-scoped variables.
 */
function findAppDetailsSections(): any
{
	const isSectionsClass = (value: any): boolean =>
		typeof value === 'function' && typeof value.prototype?.GetSections === 'function';
	return findExportedAppDetailsSections() ?? (window as any).DFL?.findVar?.(isSectionsClass);
}

const findExportedAppDetailsSections = () => findModuleChild((m) =>
{
	if (typeof m !== 'object') return;
	for (const prop in m)
	{
		try
		{
			if (
				typeof m[prop] === 'function' &&
				typeof m[prop].prototype?.GetSections === 'function'
			) return m[prop];
		} catch (_) {}
	}
	return;
});

const Achievements = (findModuleChild(module =>
{
	if (typeof module !== 'object') return undefined;
	for (let prop in module)
	{
		try
		{
			if (module[prop]?.m_mapMyAchievements) return module[prop];
		} catch (_) {}
	}
}));

interface Hook
{
	unregister(): void;
}

export default definePlugin(function ()
{
	const t = getTranslateFunc();
	const logger = new Logger("Index");
	const state = new EmuchievementsState();
	const activityFeed = new ActivityFeed(state);
	const postGameSummary = new PostGameSummary(state);
	let lifetimeHook: Hook;

	const eventBus = new EventBus();
	const mountManager = new MountManager(eventBus, logger);

	logger.debug(Achievements);

	mountManager.addPageMount("/emuchievements/settings", () =>
		<EmuchievementsStateContextProvider emuchievementsState={state}>
			<SettingsComponent />
		</EmuchievementsStateContextProvider>
	);

	mountManager.addPageMount("/emuchievements/achievements", () =>
		<EmuchievementsStateContextProvider emuchievementsState={state}>
			<GameListComponent />
		</EmuchievementsStateContextProvider>
	);

	mountManager.addPatchMount({
		patch(): Patch
		{
			// Current Steam clients don't export this store; the Player service patch covers the game page.
			if (!Achievements) return { unpatch() { } } as Patch;
			return replacePatch(
				Achievements.__proto__,
				"LoadMyAchievements",
				args =>
				{
					//console.log(args, appStore.GetAppOverviewByAppID(args[0]), appDetailsStore.GetAppDetails(args[0]));
					if (appStore.GetAppOverviewByAppID(args[0])?.app_type === 1073741824 && !Achievements.m_mapGlobalAchievements.has(args[0]))
					{
						let data = state.managers.achievementManager.fetchAchievements(args[0]);
						logger.debug(data.global);
						if (!data.global.loading)
							Achievements.m_mapGlobalAchievements.set(args[0], data.global);
						logger.debug(data.user);
						if (!data.user.loading)
							Achievements.m_mapMyAchievements.set(args[0], data.user);
						return;
					}
					return callOriginal;
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			return replacePatch(
				// @ts-ignore
				appStore.allApps[0].__proto__,
				"BHasStoreCategory",
				function (args)
				{
					// @ts-ignore
					if ((this as SteamAppOverview).app_type == 1073741824)
					{
						// @ts-ignore
						if (state.managers.achievementManager.isReady((this as SteamAppOverview).appid) && args[0] === StoreCategory.Achievements)
						{
							return true;
						}
					}
					return callOriginal;
				}
			);
		}
	});

	function setAchievements(appid: number, force: boolean = false)
	{
		let appData = appDetailsStore.GetAppData(appid);
		if (appData && !appData.bLoadingAchievments && (force || appData.details.achievements.nTotal === 0))
		{
			appData.bLoadingAchievments = true;
			const achievements = state.managers.achievementManager.fetchAchievements(appid);
			if (achievements.user.data)
			{
				const nAchieved = Object.keys(achievements.user.data.achieved).length;
				const nTotal = Object.keys(achievements.user.data.achieved).length + Object.keys(achievements.user.data.unachieved).length;
				const vecHighlight: SteamAppAchievement[] = [];
				Object.entries(achievements.user.data.achieved).forEach(([, value]) =>
				{
					vecHighlight.push(value);
				});
				const vecUnachieved: SteamAppAchievement[] = [];
				Object.entries(achievements.user.data.unachieved).forEach(([, value]) =>
				{
					vecUnachieved.push(value);
				});
				runInAction(() =>
				{
					appData.details.achievements = {
						nAchieved,
						nTotal,
						vecAchievedHidden: [],
						vecHighlight,
						vecUnachieved
					};
					logger.debug("achievementsCachedData", appData.details.achievements);
					appDetailsCache.SetCachedDataForApp(appid, "achievements", 2, appData.details.achievements);
				});
			}
			appData.bLoadingAchievments = false;
		}
	}

	// Steam's in-game menu ("Achievements" entry + panel) shows whatever Steam has cached for the running
	// game. Re-pull RetroAchievements progress while it runs (throttled), and after it exits, so unlocks
	// made this session show up without waiting for Steam's own cache to expire.
	const lastLiveRefresh: Record<number, number> = {};
	async function refreshLiveAchievements(appid: number, force: boolean = false): Promise<void>
	{
		const now = Date.now();
		if (!force && now - (lastLiveRefresh[appid] ?? 0) < 30000) return;
		lastLiveRefresh[appid] = now;
		try
		{
			const manager = state.managers.achievementManager;
			if (!force && !manager.isReady(appid)) return;
			manager.clearRuntimeCacheForAppId(appid);
			const fetched = await manager.fetchAchievementsAsync(appid);
			if (!fetched?.user?.data) return;
			setAchievements(appid, true);
			invalidateAchievementQueries(appid);
			void activityFeed.sync(appid);
			void postGameSummary.sync(appid);
		}
		catch (err)
		{
			logger.error(`Live achievement refresh failed for ${appid}`, err);
		}
	}

	mountManager.addPatchMount({
		patch(): Patch
		{
			return beforePatch(
				appDetailsStore,
				"GetAchievements",
				args =>
				{
					// Only apply data already fetched. Fetching from here loops forever for games without
					// achievements, because every finished fetch calls GetAchievements again.
					if (state.managers.achievementManager.isReady(args[0])) setAchievements(args[0]);
				}
			);
		}
	});

	// Steam's in-game menu calls BIsStreamingRemotePlayTogetherGame every time it renders. That method lives on
	// the remote play stream manager, not on Router, so find the real object and use it as a "menu opened" signal.
	mountManager.addPatchMount({
		patch(): Patch
		{
			const remotePlay: any = findModuleChild((m: any) =>
			{
				if (typeof m !== "object" || !m) return undefined;
				for (const prop in m)
				{
					try
					{
						const value = m[prop];
						if (value && typeof value.BIsStreamingRemotePlayTogetherGame === "function") return value;
					}
					catch { /* getter on an unloaded module */ }
				}
				return undefined;
			});
			if (!remotePlay)
			{
				backendLog("menu hook: BIsStreamingRemotePlayTogetherGame owner NOT found");
				return { unpatch() { } } as Patch;
			}
			backendLog("menu hook: patched remote play manager");
			return beforePatch(
				remotePlay,
				"BIsStreamingRemotePlayTogetherGame",
				(args: any[]) =>
				{
					const running = Router.MainRunningApp as SteamAppOverview | undefined;
					const appid = Number(args?.[0]) || running?.appid || 0;
					if (!appid || appStore.GetAppOverviewByAppID(appid)?.app_type !== 1073741824) return;
					if (state.managers.achievementManager.isReady(appid))
					{
						setAchievements(appid);
						// The in-game menu re-renders when opened; refresh (throttled) so it shows live progress
						void refreshLiveAchievements(appid);
					}
				}
			);
		}
	});

	// Before the sections hook, which asks the feed whether to show the Activity section
	mountManager.addPatchMount(activityFeed);
	mountManager.addPatchMount(postGameSummary);

	mountManager.addPatchMount({
		patch(): Patch
		{
			const sections = findAppDetailsSections();
			if (!sections)
			{
				backendLog("sections hook: game page sections class NOT found");
				return { unpatch() { } } as Patch;
			}
			backendLog("sections hook: patched GetSections");
			return afterPatch(sections.prototype, 'GetSections', function(this: any, _: Record<string, unknown>[], ret: Set<string>)
			{
				const overview: SteamAppOverview = this?.props?.overview;
				if (overview?.app_type === 1073741824)
				{
					ret.add("achievements");
					// Steam leaves shortcuts without an Activity feed; show it once there are unlocks to list
					void activityFeed.sync(overview.appid);
					if (activityFeed.has(overview.appid)) ret.add("activity");
					// Steam also leaves the summary off shortcuts; it draws nothing until there are recent unlocks
					ret.add("postgamesummary");
					void postGameSummary.sync(overview.appid);
				}
				return ret;
			});
		}
	});

	// Steam swaps in a brand-new details object (achievements: 0) whenever the in-game menu (un)registers for
	// a game's app data - e.g. moving between its sidebars. Re-applying later makes the entry flicker, so
	// re-apply on read: GetAppData is what every reader goes through to reach details.
	const detailsAchievementsCache = new WeakMap<object, any>();
	const reassertedDetails = new Map<number, any>();
	let reassertLogged = 0;
	function buildDetailsAchievements(data: any): any
	{
		if (!data) return undefined;
		const cached = detailsAchievementsCache.get(data);
		if (cached) return cached;
		const vecHighlight = Object.values(data.achieved ?? {});
		const vecUnachieved = Object.values(data.unachieved ?? {});
		const nTotal = vecHighlight.length + vecUnachieved.length;
		if (nTotal === 0) return undefined;
		const built = { nAchieved: vecHighlight.length, nTotal, vecAchievedHidden: [], vecHighlight, vecUnachieved };
		detailsAchievementsCache.set(data, built);
		return built;
	}
	function reassertAchievements(appid: number, appData: any)
	{
		const details = appData?.details;
		if (!details) return;
		if (reassertedDetails.get(appid) === details && details.achievements?.nTotal > 0) return;
		const manager = state.managers.achievementManager;
		if (!manager.isReady(appid)) return;
		const built = buildDetailsAchievements(manager.fetchAchievements(appid).user.data);
		if (!built) return;
		reassertedDetails.set(appid, details);
		if (details.achievements?.nTotal !== built.nTotal || details.achievements?.nAchieved !== built.nAchieved)
		{
			runInAction(() =>
			{
				details.achievements = built;
			});
			if (reassertLogged++ < 8) backendLog(`details hook: re-applied achievements to app ${appid} (${built.nTotal})`);
		}
	}

	mountManager.addPatchMount({
		patch(): Patch
		{
			const proto = Object.getPrototypeOf(appDetailsStore);
			const target = proto?.GetAppData ? proto : appDetailsStore;
			if (!target?.GetAppData)
			{
				backendLog("details hook: GetAppData NOT found");
				return { unpatch() { } } as Patch;
			}
			backendLog("details hook: patched GetAppData");
			return afterPatch(target, "GetAppData", function (this: any, args: any[], ret: any)
			{
				try
				{
					const appid = Number(args?.[0]);
					if (appid > 0 && runningPollers[appid]) reassertAchievements(appid, ret);
				}
				catch (err)
				{
					logger.error("GetAppData reassert failed", err);
				}
				return ret;
			});
		}
	});

	// Steam replaces a game's details object when the game launches/updates, which resets the achievement
	// count the in-game menu keys off. While a non-Steam game runs, keep re-applying the count.
	const runningPollers: Record<number, ReturnType<typeof setInterval>> = {};
	const appliedLogged: Record<number, boolean> = {};
	function startRunningPoller(appid: number)
	{
		if (runningPollers[appid]) return;
		backendLog(`poller: start for app ${appid}`);
		const tick = () =>
		{
			try
			{
				const manager = state.managers.achievementManager;
				const appData = appDetailsStore.GetAppData(appid);
				if (!appData?.details) return;
				if (!manager.isReady(appid))
				{
					manager.fetchAchievements(appid);
					return;
				}
				const data = manager.fetchAchievements(appid).user.data;
				const total = Object.keys(data?.achieved ?? {}).length + Object.keys(data?.unachieved ?? {}).length;
				if (total === 0) return;
				if (appData.details.achievements.nTotal === 0)
				{
					setAchievements(appid);
					if (!appliedLogged[appid])
					{
						appliedLogged[appid] = true;
						backendLog(`poller: applied ${total} achievements to details of app ${appid}`);
					}
				}
			}
			catch (err)
			{
				logger.error("poller tick failed", err);
			}
		};
		runningPollers[appid] = setInterval(tick, 2000);
		tick();
	}
	function stopRunningPoller(appid: number)
	{
		if (runningPollers[appid])
		{
			clearInterval(runningPollers[appid]);
			delete runningPollers[appid];
			delete appliedLogged[appid];
			backendLog(`poller: stop for app ${appid}`);
		}
	}

	mountManager.addMount({
		mount: function (): void
		{
			const alreadyRunning = (Router.MainRunningApp as SteamAppOverview | undefined)?.appid;
			if (alreadyRunning && appStore.GetAppOverviewByAppID(alreadyRunning)?.app_type == 1073741824) startRunningPoller(alreadyRunning);
			lifetimeHook = SteamClient.GameSessions.RegisterForAppLifetimeNotifications((update: {
				unAppID: number;
				nInstanceID: number;
				bRunning: boolean;
			}) =>
			{
				logger.debug("lifetime", update);
				if ((appStore.GetAppOverviewByAppID(update.unAppID) as SteamAppOverview).app_type == 1073741824)
				{
					backendLog(`lifetime: non-Steam app ${update.unAppID} running=${update.bRunning}`);
					if (update.bRunning)
					{
						// Prime the in-game Steam menu's Achievements entry as soon as the game starts
						lastLiveRefresh[update.unAppID] = Date.now();
						startRunningPoller(update.unAppID);
					}
					else
					{
						stopRunningPoller(update.unAppID);
						void refreshLiveAchievements(update.unAppID, true);
					}
				}
			});
		},
		unMount: function (): void
		{
			lifetimeHook?.unregister();
			Object.keys(runningPollers).forEach(id => stopRunningPoller(Number(id)));
		}
	});

	mountManager.addMount(patchAppPage(state));
	// Steam's Nov 2026 Achievement Sets client reads achievements from Player service calls, not the old store
	mountManager.addPatchMount(patchAchievementSets(state));

	mountManager.addMount({
		mount: async function (): Promise<void>
		{
			if (await checkOnlineStatus())
			{
				await state.init();
			} else
			{
				await waitForOnline();
				await state.init();
			}
		},
		unMount: async function (): Promise<void>
		{
			await state.deinit();
		}
	});

	const unregister = mountManager.register();

	//console.log(d);
	return {
		name: t("title"),
		titleView: <div className={staticClasses.Title}>{t("title")}</div>,
		content:
			<EmuchievementsStateContextProvider emuchievementsState={state}>
				<EmuchievementsComponent />
			</EmuchievementsStateContextProvider>,
		icon: <FaClipboardCheck />,
		onDismount()
		{
			routerHook.removeRoute("/emuchievements/settings");
			unregister();
		},
	};
});