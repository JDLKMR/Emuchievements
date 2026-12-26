import { callOriginal, findModuleChild, Patch, replacePatch } from "@decky/ui";
import { EmuchievementsState } from "./hooks/achievementsContext";
import Logger from "./logger";
import { backendLog } from "./backendLog";
import { installIconDomFixer } from "./iconDomFixer";
import { AllAchievements, SteamAppAchievement } from "./SteamTypes";

/**
 * Steam's Nov 11 2026 client (Achievement Sets) stopped reading the old achievement store /
 * appDetails.achievements for the game page "Your Stuff" section. It now runs React Query hooks
 * that call three Player service methods and hides the section when the schema is empty:
 *
 *   Player.GetGameAchievements            -> schema
 *   Player.GetGlobalAchievementPercentages -> global percentages
 *   Player.GetUserAchievements            -> user progress
 *
 * For non-Steam shortcuts those calls return nothing, so the section disappeared. This patch
 * answers those three calls locally (protobuf-shaped fakes) for shortcuts that have RetroAchievements
 * data, and leaves every other app untouched.
 */

// Steam global (window.appStore)
declare const appStore: any;

const logger = new Logger("AchievementSetsPatch");

let activeQueryClient: any;

/**
 * Marks Steam's cached achievement queries for an app stale and refetches the ones on screen, so the
 * game page / in-game Steam menu panel pick up fresh RetroAchievements progress right away.
 */
export function invalidateAchievementQueries(appId: number): void
{
	try
	{
		activeQueryClient?.invalidateQueries?.({ queryKey: ["achievements", appId] });
	}
	catch (err)
	{
		logger.error("Failed to invalidate achievement queries", err);
	}
}

const SHORTCUT_APP_TYPE = 1073741824;
const ERESULT_OK = 1;
const BASE_GROUP_ID = 0;

// Steam builds icon URLs as `${CDN}community_assets/images/apps/${appid}/${icon}`. RetroAchievements
// badges live elsewhere, so the real URL is smuggled through in the icon string and swapped back in
// once the schema lands in the query cache (see installIconFixer).
const ICON_MARKER = "__emu_icon__";
const encodeIcon = (url: string): string => ICON_MARKER + encodeURIComponent(url);
const decodeIcon = (value?: string): string | undefined =>
{
	if (!value) return value;
	const index = value.indexOf(ICON_MARKER);
	if (index < 0) return value;
	try
	{
		return decodeURIComponent(value.slice(index + ICON_MARKER.length));
	}
	catch
	{
		return value;
	}
};

/** Stable positive 31-bit key per achievement (Steam keys achievements by number). */
export function keyFor(id: string): number
{
	let hash = 0x811c9dc5;
	for (let i = 0; i < id.length; i++)
	{
		hash ^= id.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 1) || 1;
}

function ok<T>(body: T): any
{
	return {
		GetEResult: () => ERESULT_OK,
		Hdr: () => ({ transport_error: () => undefined, error_message: () => "" }),
		Body: () => body,
	};
}

type Entry = { key: number, achievement: SteamAppAchievement, achieved: boolean; };

function collect(user: NonNullable<AllAchievements["data"]>): Entry[]
{
	const entries: Entry[] = [];
	const add = (map: Record<string, SteamAppAchievement> | undefined, achieved: boolean) =>
		Object.entries(map ?? {}).forEach(([id, achievement]) => entries.push({ key: keyFor(id), achievement, achieved }));
	add(user.achieved, true);
	add(user.unachieved, false);
	add(user.hidden, false);
	return entries;
}

function lockedUrl(url: string): string
{
	return url.replace(/_lock\.png$/, ".png").replace(/\.png$/, "_lock.png");
}

function unlockedUrl(url: string): string
{
	return url.replace(/_lock\.png$/, ".png");
}

function buildSchema(entries: Entry[]): any
{
	return ok({
		groups: () => [],
		toObject: () => ({
			achievements: entries.map(({ key, achievement }) => ({
				internal_key: key,
				internal_name: String(key),
				localized_name: achievement.strName,
				localized_desc: achievement.strDescription,
				hidden: false,
				archived: false,
				icon: encodeIcon(unlockedUrl(achievement.strImage)),
				icon_gray: encodeIcon(lockedUrl(achievement.strImage)),
				groupid: BASE_GROUP_ID,
				min_progress_int: undefined,
				max_progress_int: undefined,
			})),
		}),
		schema_hash: () => 1,
		schema_version: () => 1,
	});
}

function buildGlobal(entries: Entry[]): any
{
	const rows = entries.map(({ key, achievement }) => ({
		internal_key: () => key,
		player_percent_unlocked: () => achievement.flAchieved ?? 0.1,
	}));
	return ok({ achievements: () => rows });
}

function buildUser(entries: Entry[]): any
{
	const unlocked = entries.filter(it => it.achieved);
	const rows = entries.map(({ key, achievement, achieved }) => ({
		internal_key: () => key,
		unlocked: () => achieved,
		unlock_time: () => achieved ? Math.round(achievement.rtUnlocked || 0) : 0,
		progress_int: () => undefined,
		progress_float: () => undefined,
	}));
	const completed = entries.length > 0 && unlocked.length === entries.length;
	const latest = unlocked.reduce((max, it) => Math.max(max, it.achievement.rtUnlocked || 0), 0);
	const groups = [{
		groupid: () => BASE_GROUP_ID,
		// Steam only counts a group's full total when it is "achievable"; otherwise the total
		// collapses to the unlocked count and an all-locked game would hide the whole section.
		is_achievable: () => true,
		completed_achievements: () => unlocked.length,
		is_completed: () => completed,
		time_completed: () => completed ? Math.round(latest) : undefined,
	}];
	return ok({
		achievements: () => rows,
		groups: () => groups,
		schema_hash: () => 1,
	});
}

function findServiceNamespace(): any
{
	return findModuleChild((m: any) =>
	{
		if (typeof m !== "object" || !m) return undefined;
		for (const prop in m)
		{
			try
			{
				const value = m[prop];
				if (value && typeof value.GetGameAchievements === "function"
					&& typeof value.GetUserAchievements === "function"
					&& typeof value.GetGlobalAchievementPercentages === "function")
				{
					return value;
				}
			}
			catch { /* getter on an unloaded module */ }
		}
		return undefined;
	});
}

const isQueryClient = (value: any): boolean =>
	!!value && typeof value.getQueryCache === "function" && typeof value.setQueryData === "function";

/**
 * Steam's ESM client keeps the React Query client as an unexported module variable, and some builds only hand it
 * to React through <QueryClientProvider client={...}>. Walk the mounted React tree as a last resort.
 */
function queryClientFromReactTree(): any
{
	const dfl = (window as any).DFL;
	const docs: Document[] = [];
	try { const sp = dfl?.findSP?.(); if (sp?.document) docs.push(sp.document); } catch { /* ignore */ }
	docs.push(document);

	for (const doc of docs)
	{
		const roots: Element[] = Array.from(doc.body?.children ?? []);
		try { roots.push(...Array.from(doc.querySelectorAll?.("#root") ?? [])); } catch { /* ignore */ }
		for (const element of roots)
		{
			const key = Object.keys(element).find(k => k.startsWith("__reactContainer$"));
			if (!key) continue;
			const stack: any[] = [(element as any)[key]];
			let visited = 0;
			while (stack.length && visited < 300000)
			{
				const fiber = stack.pop();
				visited++;
				if (!fiber) continue;
				try
				{
					const client = fiber.memoizedProps?.client;
					if (isQueryClient(client)) return client;
				}
				catch { /* ignore */ }
				if (fiber.sibling) stack.push(fiber.sibling);
				if (fiber.child) stack.push(fiber.child);
			}
		}
	}
	return undefined;
}

function findQueryClient(): any
{
	const dfl = (window as any).DFL;
	const attempts: [string, () => any][] = [
		// Webpack-era Steam: the client is an export of some module
		["module child", () => findModuleChild((m: any) =>
		{
			if (typeof m !== "object" || !m) return undefined;
			for (const prop in m)
			{
				try
				{
					const value = m[prop];
					if (isQueryClient(value)) return value;
				}
				catch { /* getter on an unloaded module */ }
			}
			return undefined;
		})],
		// ESM Steam (Decky UI 5): exported or unexported module variable
		["module export", () => dfl?.findModuleExport?.((value: any) => isQueryClient(value))],
		["module variable", () => dfl?.findVar?.((value: any) => isQueryClient(value))],
		["react tree", () => queryClientFromReactTree()],
	];

	for (const [name, attempt] of attempts)
	{
		try
		{
			const found = attempt();
			if (isQueryClient(found))
			{
				backendLog(`AchievementSets: query client found via ${name}`);
				return found;
			}
		}
		catch (err)
		{
			logger.error(`Query client lookup (${name}) failed`, err);
		}
	}
	return undefined;
}

/**
 * Documents of every Steam UI window: the main gamepad UI, the in-game overlay (where the Steam menu's
 * Achievements tab lives) and any popups.
 */
function collectSteamDocuments(): Document[]
{
	const docs = new Set<Document>();
	const add = (win: any) =>
	{
		try
		{
			if (win && !win.closed && win.document?.defaultView) docs.add(win.document);
		}
		catch { /* window gone */ }
	};
	const dfl = (window as any).DFL;
	try { add(dfl?.findSP?.()); } catch { /* ignore */ }

	const windowStore = dfl?.Router?.WindowStore ?? (window as any).SteamUIStore?.WindowStore;
	for (const key of ["SteamUIWindows", "OverlayWindows"])
	{
		try
		{
			const list = windowStore?.[key];
			if (Array.isArray(list)) list.forEach((instance: any) => add(instance?.BrowserWindow));
		}
		catch { /* ignore */ }
	}
	try { add(windowStore?.GamepadUIMainWindowInstance?.BrowserWindow); } catch { /* ignore */ }

	try
	{
		const manager = (window as any).g_PopupManager;
		const popups: any[] = manager?.GetPopups?.() ?? [...(manager?.m_mapPopups?.values?.() ?? [])];
		popups.forEach(popup => add(popup?.m_popup));
	}
	catch { /* ignore */ }
	return [...docs];
}

/** Swaps the smuggled RetroAchievements badge URLs back into schemas Steam has just cached. */
function installIconFixer(queryClient: any, isManaged: (appId: number) => boolean): () => void
{
	if (!queryClient?.getQueryCache) return () => { };
	return queryClient.getQueryCache().subscribe((event: any) =>
	{
		try
		{
			if (event?.type !== "updated" || event?.action?.type !== "success") return;
			const key = event.query?.queryKey;
			if (key?.[0] !== "achievements" || key?.[2] !== "schema" || !isManaged(Number(key[1]))) return;
			const data = event.query.state?.data;
			if (!data || !Array.isArray(data.groups)) return;

			let changed = false;
			const groups = data.groups.map((group: any) => ({
				...group,
				achievements: group.achievements.map((achievement: any) =>
				{
					const achieved = decodeIcon(achievement.icon_achieved);
					const unachieved = decodeIcon(achievement.icon_unachieved);
					if (achieved === achievement.icon_achieved && unachieved === achievement.icon_unachieved) return achievement;
					changed = true;
					return { ...achievement, icon_achieved: achieved, icon_unachieved: unachieved };
				}),
			}));
			if (changed) event.query.setData({ ...data, groups });
		}
		catch (err)
		{
			logger.error("Failed to fix achievement icons", err);
		}
	});
}

export function patchAchievementSets(state: EmuchievementsState): { patch(): Patch; }
{
	return {
		patch(): Patch
		{
			const service = findServiceNamespace();
			if (!service)
			{
				logger.error("Could not find Steam's Player achievement service; Achievement Sets patch not applied");
				backendLog("AchievementSets: Player achievement service NOT found - patch not applied");
				return { unpatch: () => { } } as Patch;
			}

			const managed = new Set<number>();
			const isShortcut = (appId: number): boolean =>
				appStore.GetAppOverviewByAppID(appId)?.app_type === SHORTCUT_APP_TYPE;

			/** Resolves RetroAchievements data for a shortcut, or undefined to fall through to Steam. */
			const resolve = async (appId: number): Promise<Entry[] | undefined> =>
			{
				if (!appId || !isShortcut(appId)) return undefined;
				try
				{
					const fetched = await state.managers.achievementManager.fetchAchievementsAsync(appId);
					const data = fetched?.user?.data;
					if (!data) return undefined;
					const entries = collect(data);
					if (entries.length === 0) return undefined;
					if (!managed.has(appId)) backendLog(`AchievementSets: serving ${entries.length} RetroAchievements entries for app ${appId}`);
					managed.add(appId);
					return entries;
				}
				catch (err)
				{
					logger.error(`Failed to resolve achievements for ${appId}`, err);
					return undefined;
				}
			};

			const wrap = (method: string, build: (entries: Entry[]) => any): Patch =>
			{
				const original = service[method];
				return replacePatch(service, method, (args: any[]) =>
				{
					const appId = Number(args?.[1]?.appid);
					// Activity cards report app 0 (see ActivityFeedPatch). Its rarity request can only fail, and Steam
					// then drops the rarity already on the card, rare glow included. Unanswered, the card keeps its own.
					if (appId === 0 && method === "GetGlobalAchievementPercentages") return new Promise(() => { });
					if (!isShortcut(appId)) return callOriginal;
					return resolve(appId).then(entries => entries ? build(entries) : original.apply(service, args));
				});
			};

			const patches: Patch[] = [
				wrap("GetGameAchievements", buildSchema),
				wrap("GetGlobalAchievementPercentages", entries => buildGlobal(entries)),
				wrap("GetUserAchievements", buildUser),
			];

			activeQueryClient = findQueryClient();
			let unsubscribe: (() => void) | undefined = installIconFixer(activeQueryClient, appId => managed.has(appId));
			// Steam may not have created its query client yet when the plugin loads; retry a few times.
			const retryTimers: ReturnType<typeof setTimeout>[] = [];
			if (!activeQueryClient)
			{
				[2000, 8000, 20000].forEach(delay => retryTimers.push(setTimeout(() =>
				{
					if (activeQueryClient) return;
					const client = findQueryClient();
					if (!client) return;
					activeQueryClient = client;
					unsubscribe = installIconFixer(client, appId => managed.has(appId));
					backendLog("AchievementSets: query client found on retry; icon fixer installed");
				}, delay)));
			}
			// Steam's Dec 2026 client renders <img src="/clientassets/achievements/<appid>/<icon>"> straight from the schema,
			// so also rewrite the smuggled badge URLs in the page itself.
			const stopDomFixer = installIconDomFixer({
				marker: ICON_MARKER,
				getDocuments: collectSteamDocuments,
				onFirstFix: () => backendLog("AchievementSets: rewrote RetroAchievements icon URLs in the page"),
			});
			logger.log("Achievement Sets patch applied");
			backendLog(`AchievementSets: patch applied (queryClient ${activeQueryClient ? "found" : "NOT found - icons will be wrong"})`);

			return {
				unpatch()
				{
					patches.forEach(p => p.unpatch());
					retryTimers.forEach(t => clearTimeout(t));
					try { stopDomFixer(); } catch { /* ignore */ }
					activeQueryClient = undefined;
					try { unsubscribe?.(); } catch { /* ignore */ }
				}
			} as Patch;
		}
	};
}
