import { sleep } from "@decky/ui";
import { call, fetchNoCors, toaster } from "@decky/api";
import { rawGameToGame, retroAchievementToSteamAchievement } from "./Mappers";
import Logger from "./logger";
import { EmuchievementsState } from "./hooks/achievementsContext";
import
{
	checkOnlineStatus,
	getAllNonSteamAppIds,
	getAppDetails,
	waitForOnline,
} from "./steam-utils";
import { AllAchievements, GlobalAchievements } from "./SteamTypes";
import { runWithRetryPasses } from "./scanRetry";
import { runInAction } from "mobx";
import { format, getTranslateFunc } from "./useTranslations";
import throttledQueue from "throttled-queue";
import { CacheData, CustomIdsOverrides } from "./settings";
import { GameInfoAndUserProgress as Game, GetGameInfoAndUserProgressResponse as GameRaw } from "@retroachievements/api";

// localforage.config({
// 	name: "emuchievements",
// 	storeName: "achievements"
// });

// const romRegex = "(\\/([a-zA-Z\\d-:_.\\s])+)+(?!\\.AppImage)(\\.zip|\\.7z|\\.iso|\\.bin|\\.chd|\\.cue|\\.img|\\.a26|\\.lnx|\\.ngp|\\.ngc|\\.3dsx|\\.3ds|\\.app|\\.axf|\\.cci|\\.cxi|\\.elf|\\.n64|\\.ndd|\\.u1|\\.v64|\\.z64|\\.nds|\\.dmg|\\.gbc|\\.gba|\\.gb|\\.ciso|\\.dol|\\.gcm|\\.gcz|\\.nkit\\.iso|\\.rvz|\\.wad|\\.wia|\\.wbfs|\\.nes|\\.fds|\\.unif|\\.unf|\\.json|\\.kp|\\.nca|\\.nro|\\.nso|\\.nsp|\\.xci|\\.rpx|\\.wud|\\.wux|\\.wua|\\.32x|\\.cdi|\\.gdi|\\.m3u|\\.gg|\\.gen|\\.md|\\.smd|\\.sms|\\.ecm\\|.mds|\\.pbp|\\.dump|\\.gz|\\.mdf|\\.mrg|\\.prx|\\.bs|\\.fig|\\.sfc|\\.smc|\\.swx|\\.pc2|\\.wsc|\\.ws)";
const romRegex =
	'(\\/([^/"])+)+(?!\\.AppImage)(\\.zip|\\.7z|\\.iso|\\.bin|\\.chd|\\.cue|\\.img|\\.a26|\\.lnx|\\.ngp|\\.ngc|\\.elf|\\.n64|\\.ndd|\\.u1|\\.v64|\\.z64|\\.nds|\\.dmg|\\.gbc|\\.gba|\\.gb|\\.ciso|\\.cso|\\.rom|\\.nes|\\.fds|\\.unif|\\.unf|\\.32x|\\.cdi|\\.gdi|\\.m3u|\\.gg|\\.gen|\\.smd|\\.sms|\\.ecm|\\.mds|\\.pbp|\\.dump|\\.gz|\\.mdf|\\.mrg|\\.prx|\\.bs|\\.fig|\\.sfc|\\.smc|\\.swx|\\.pc2|\\.wsc|\\.ws|\\.md|\\.gcm|\\.gcz|\\.rvz|\\.wad|\\.wia|\\.wbfs|\\.sh)';

// Launch targets that are shell-script wrappers around an emulator rather than
// a rom. They can't be hashed themselves, so instead the backend reads the
// script and returns the first rom path found inside it (see
// `find_rom_in_script` in main.py), and that rom gets hashed.
const SCRIPT_EXTENSIONS = /\.sh$/i;

// The rom extensions from `romRegex` (minus `.sh`) as a bare alternation, handed
// to the backend so it uses exactly the same list when scanning inside a script.
const SCRIPT_ROM_EXTENSIONS = romRegex
	.slice(romRegex.lastIndexOf("(") + 1, -1)
	.replace("|\\.sh", "");

export interface Manager
{
	state: EmuchievementsState;

	init(): Promise<void>;

	deinit(): Promise<void>;

	refresh(): Promise<void>;
}

export enum StoreCategory
{
	MultiPlayer = 1,
	SinglePlayer = 2,
	CoOp = 9,
	PartialController = 18,
	MMO = 20,
	Achievements = 22,
	SteamCloud = 23,
	SplitScreen = 24,
	CrossPlatformMultiPlayer = 27,
	FullController = 28,
	TradingCards = 29,
	Workshop = 30,
	VRSupport = 31,
	OnlineMultiPlayer = 36,
	LocalMultiPlayer = 37,
	OnlineCoOp = 38,
	LocalCoOp = 392,
	RemotePlayTogether = 44,
	HighQualitySoundtrackAudio = 50
}

export interface AchievementsData
{
	game: Game,
	last_updated_at: Date,
	game_id: number,
	md5: string;
}

export interface AchievementsProgress
{
	achieved: number;
	total: number;
	percentage: number;
	data: AchievementsData;
}

export interface AchievementsProgress
{
	achieved: number,
	total: number,
	percentage: number;
}

export interface FetchedAchievements
{
	user: AllAchievements,
	global: GlobalAchievements,
	retro?: AchievementsData;
}

const loadingFetchedAchievements: FetchedAchievements = {
	user: { loading: true },
	global: { loading: true },
	retro: undefined,
};

export class AchievementManager implements Manager
{
	private t = getTranslateFunc();

	private _state: EmuchievementsState;

	get state(): EmuchievementsState
	{
		return this._state;
	}

	set state(value: EmuchievementsState)
	{
		this._state = value;
	}

	get globalLoading(): boolean
	{
		return this.state.loadingData.globalLoading;
	}

	set globalLoading(value: boolean)
	{
		this.state.loadingData.globalLoading = value;
	}

	get errored(): boolean
	{
		return this.state.loadingData.errored;
	}

	set errored(value: boolean)
	{
		this.state.loadingData.errored = value;
	}

	get processed(): number
	{
		return this.state.loadingData.processed;
	}

	set processed(value: number)
	{
		this.state.loadingData.processed = value;
	}

	get total(): number
	{
		return this.state.loadingData.total;
	}

	set total(value: number)
	{
		this.state.loadingData.total = value;
	}

	get game(): string
	{
		return this.state.loadingData.game;
	}

	set game(value: string)
	{
		this.state.loadingData.game = value;
	}

	get description(): string
	{
		return this.state.loadingData.description;
	}

	set description(value: string)
	{
		this.state.loadingData.description = value;
	}

	get hash(): string
	{
		return this.state.loadingData.hash;
	}

	set hash(value: string)
	{
		this.state.loadingData.hash = value;
	}

	get fetching(): boolean
	{
		return this.state.loadingData.fetching;
	}

	set fetching(value: boolean)
	{
		this.state.loadingData.fetching = value;
	}

	constructor(state: EmuchievementsState)
	{
		this._state = state;
	}

	private cache: CacheData = {
		ids: {},
		custom_ids_overrides: {},
	};

	private hashes: Record<string, number> = {};

	private get ids()
	{
		return this.cache.ids;
	}

	private set ids(value: Record<number, number | null>)
	{
		this.cache.ids = value;
	}

	private get customIdsOverrides() {
		return this.cache.custom_ids_overrides;
	}

	private set customIdsOverrides(value: Record<number, CustomIdsOverrides>) {
		this.cache.custom_ids_overrides = value;
	}

	private achievements: Record<number, AchievementsData> = {};

	private userAchievements: Record<number, AllAchievements> = { 0: { loading: false } };

	private globalAchievements: Record<number, GlobalAchievements> = { 0: { loading: false } };

	private loading: Record<number, boolean> = { 0: false };

	// In-flight fetch per app, so a scan can wait for a fetch that something else (a library
	// tile, a game page) already started instead of mistaking it for "no achievements".
	private pending: Record<number, Promise<FetchedAchievements>> = {};

	private logger: Logger = new Logger("AchievementManager");

	public clearRuntimeCache()
	{
		this.userAchievements = { 0: { loading: false } };
		this.globalAchievements = { 0: { loading: false } };
		this.loading = { 0: false };
		this.pending = {};
		this.achievements = {};
	}

	public clearRuntimeCacheForAppId(appId: number)
	{
		delete this.achievements[appId];
		delete this.userAchievements[appId];
		delete this.globalAchievements[appId];
		delete this.loading[appId];
		delete this.pending[appId];
	}

	public clearCache()
	{
		this.autoFetchPaused = true;
		this.clearRuntimeCache();

		this.ids = {};
		this.customIdsOverrides = {};
	}

	public clearCacheForAppId(appId: number)
	{
		this.clearRuntimeCacheForAppId(appId);

		delete this.ids[appId];
		delete this.customIdsOverrides[appId];
	}

	public async saveCache()
	{
		this.state.settings.cache = this.cache;
	}

	public async loadCache()
	{
		await this.state.settings.readSettings();
		this.cache = this.state.settings.cache;
		await this.saveCache();
	}

	// Set when the cache is cleared so that nothing rebuilds it behind the user's back
	// (library tiles, game pages and the "game stopped" hook all lazily call
	// fetchAchievements). Lifted again by an explicit refresh().
	private autoFetchPaused = false;

	// Identifies the current scan. Cancelling bumps it, which makes every part of the cancelled
	// scan that is still running (games already in flight) recognise it is stale and leave the
	// progress display alone - so it can't interfere with a scan started right after.
	private scanRunId = 0;

	private throttle = throttledQueue(4, 1000, true);

	public async getAchievementsForGame(app_id: number): Promise<AchievementsData | undefined>
	{
		const settings = this.state.settings;
		this.logger.debug(`${app_id} auth: `, settings.retroachievements.username, settings.retroachievements.api_key);

		if (this.ids[app_id] === null && (this.customIdsOverrides[app_id] && this.customIdsOverrides[app_id]?.retro_achivement_game_id === null)) {
			return undefined;
		};

		await waitForOnline();
		let shortcut = await getAppDetails(app_id);
		// Steam's details callback can time out when it is busy; try a few times before giving up.
		for (let attempt = 1; !shortcut && attempt < 3; attempt++)
		{
			await sleep(500);
			shortcut = await getAppDetails(app_id);
		}
		this.logger.debug(`${app_id} shortcut: `, shortcut);
		let hash: string | null = null;

		if (shortcut)
		{
			const launchCommand = `${shortcut.strShortcutExe} ${shortcut.strShortcutLaunchOptions}`;
			this.logger.debug(`${app_id} launchCommand: `, launchCommand);
			const rom = launchCommand?.match(new RegExp(romRegex, "i"))?.[0];
			this.logger.debug(`${app_id} rom: `, rom);
			if (rom)
			{
				if (!this.customIdsOverrides) {
					this.customIdsOverrides = {}

					await this.saveCache();
				}

				if (!this.customIdsOverrides[app_id]) {
					this.ids[app_id] = null;
					this.customIdsOverrides[app_id] = {
						name: shortcut.strDisplayName,
						retro_achivement_game_id: null,
					}

					await this.saveCache();
				}

				if (this.customIdsOverrides[app_id] && this.customIdsOverrides[app_id]?.retro_achivement_game_id) {
					const { retro_achivement_game_id } = this.customIdsOverrides[app_id]
					this.ids[app_id] = retro_achivement_game_id

					const getAppMd5Hash = () => {
						const { hash } = this.customIdsOverrides[app_id]

						if (typeof hash === 'string') {
							return hash
						}

						return Object.keys(this.hashes).find((md5) => this.hashes[md5] === retro_achivement_game_id);
					}

					const appMd5Hash = getAppMd5Hash();

					if (appMd5Hash) {
						hash = appMd5Hash

						// NOTE: If app does not have detected `hash` we save one, to improve performance in
						// future detects
						if (!this.customIdsOverrides[app_id]?.hash) {
							this.customIdsOverrides[app_id].hash = appMd5Hash;
						}

						const resolvedId = this.hashes[hash];
							if (resolvedId) {
								this.ids[app_id] = resolvedId;
							}
						}

					await this.saveCache();
				} else {
					let hashTarget = rom;

					if (SCRIPT_EXTENSIONS.test(rom)) {
						// A launch script can't be hashed itself - look inside it for the
						// first rom path and hash that instead.
						hashTarget = await call<[string, string], string>("find_rom_in_script", rom, SCRIPT_ROM_EXTENSIONS) ?? "";
						this.logger.debug(`${app_id} rom found in script ${rom}: `, hashTarget);

						if (!hashTarget) {
							this.ids[app_id] = null;
							await this.saveCache();
							return undefined;
						}
					}

					const md5 = await call<[string], string | null>("hash", hashTarget);
					if (md5 === null || md5 === undefined)
					{
						// The hasher itself failed (as opposed to finding no match) - retry later.
						throw new Error(`Hashing failed for ${hashTarget}`);
					}
					this.logger.debug(`${app_id} md5: `, md5);
					if (md5 === "")
					{
						this.ids[app_id] = null;
						await this.saveCache();
						return undefined;
					} else
					{
						const gameId = this.hashes[md5];
						this.ids[app_id] = gameId ?? null;
						hash = md5;
						if (gameId) {
							this.customIdsOverrides[app_id].retro_achivement_game_id = gameId;
							this.customIdsOverrides[app_id].hash = md5;
						}
						await this.saveCache();
					}
				}
			} else
			{
				this.ids[app_id] = null;
				await this.saveCache();
				return undefined;
			}
		} else
		{
			// Not a "no match": Steam just didn't give us the details. Don't cache it as such -
			// fail so the scan retries this game instead of silently dropping it.
			throw new Error(`App details unavailable for ${app_id}`);
		}
		let game_id: number | undefined | null = this.ids[app_id];
		if (typeof game_id === "number" && game_id !== 0)
		{
			let retry = 0;
			let sleep_ms = 2000;
			while (retry < 5)
			{
				this.logger.debug(`${app_id} game_id: `, game_id);
				if (retry > 0)
				{
					await sleep(sleep_ms);
					sleep_ms *= 2;
				}
				const response = await fetchNoCors(
					`https://retroachievements.org/API/API_GetGameInfoAndUserProgress.php?z=${settings.retroachievements.username}&y=${settings.retroachievements.api_key}&u=${settings.retroachievements.username}&g=${game_id}`,
					{
						headers: {
							"User-Agent": `Emuchievements/${process.env.VERSION} (+https://github.com/EmuDeck/Emuchievements)`,
						},
					}
				);
				if (
					response.status == 429 ||
					response.status == 504 ||
					response.status == 500
				)
				{
					this.logger.debug(`response status was ${response.status}, retrying`, retry);
					retry++;
				} else if (response.status == 200)
				{
					const body = await response.text();
					const game = JSON.parse(body) as GameRaw;

					this.logger.debug(`${app_id} game: `, game);
					if (game_id && hash)
					{
						const result: AchievementsData = {
							game_id: game_id,
							game: rawGameToGame(game),
							md5: hash,
							last_updated_at: new Date(),
						};
						if (Object.keys(result.game?.achievements)?.length == 0)
						{
							return undefined;
						}
						this.achievements[app_id] = result;
						this.logger.debug(`${app_id} result:`, result);
						return result;
					} else
					{
						return undefined;
					}
				} else
				{
					this.logger.debug(`gameResponse: status ${response.status}`);
					throw new Error(`${response.status}`);
				}
			}
			throw new Error("Maximum retries exceeded");
		} else
		{
			return undefined;
		}
	}

	processRetroAchievements(retro: AchievementsData): FetchedAchievements
	{
		if (Object.values(retro.game.achievements).length == 0)
		{
			return loadingFetchedAchievements;
		}

		const { achievements, numDistinctPlayersCasual } = retro.game;

		const defaultAchievements: AllAchievements = {
			data: { achieved: {}, hidden: {}, unachieved: {} },
			loading: false,
		};

		const defaultGlobalAchievements: GlobalAchievements = {
			data: {},
			loading: false,
		};

		const { user, global } = Object.entries(achievements)
			.reduce((result, [_, achievement]) =>
			{
				this.logger.debug('Achievement: ', achievement);
				const steam = retroAchievementToSteamAchievement(
					achievement,
					retro.game,
					{
						locked: this.state.settings.general.show_locked_prefix ?? false,
						unlocked: this.state.settings.general.show_unlocked_prefix ?? false,
						hardcore: this.state.settings.general.show_hardcore_prefix ?? false,
						casual: this.state.settings.general.show_casual_prefix ?? false,
						missable: this.state.settings.general.show_missable_prefix ?? false,
					},
				);

				if (result.user.data && result.global.data)
				{
					steam.bAchieved ?
						result.user.data.achieved[steam.strID] = steam :
						result.user.data.unachieved[steam.strID] = steam;

					result.global.data[steam.strID] = ((achievement.numAwarded || 0) / (numDistinctPlayersCasual || 1)) * 100.0;
				}

				return result;
			}, { user: defaultAchievements, global: defaultGlobalAchievements });

		return {
			user,
			global,
			retro,
		};
	}

	fetchAchievements(app_id: number): FetchedAchievements
	{
		const loading = this.loading[app_id] ?? this.loading[0];
		const user = this.userAchievements[app_id] ?? this.achievements[0];
		const global = this.globalAchievements[app_id] ?? this.globalAchievements[0];
		const retro = this.achievements[app_id];
		if (loading)
		{
			return loadingFetchedAchievements;
		}
		if (!user?.data)
		{
			if (this.autoFetchPaused)
			{
				return loadingFetchedAchievements;
			}
			this.loading[app_id] = true;
			const run = this.throttle(async (): Promise<FetchedAchievements> =>
			{
				try
				{
					const result = this.achievements[app_id] ? this.processRetroAchievements(this.achievements[app_id]) : await this.getAchievementsForGame(app_id)
						.then(
							(
								retro?: AchievementsData
							): FetchedAchievements =>
							{
								if (retro && retro.game.achievements)
								{
									return this.processRetroAchievements(retro);
								} else
								{
									return loadingFetchedAchievements;
								}
							});

					if (result?.retro && result?.retro?.game_id)
					{
						this.achievements[app_id] = result?.retro;
						this.ids[app_id] = result?.retro?.game_id;
					}

					this.userAchievements[app_id] = result.user;
					this.globalAchievements[app_id] = result.global;
					this.loading[app_id] = false;
					try { appDetailsStore.GetAchievements(app_id); } catch (_) {}
					this._state.notifyUpdate();
					return result;
				} finally
				{
					// Always release the app, even on an error, or it would report "loading" forever.
					this.loading[app_id] = false;
					delete this.pending[app_id];
				}
			});
			this.pending[app_id] = run;
			run.catch((e) => this.logger.error(e, `Error fetching achievements for app ${app_id}`));

			return loadingFetchedAchievements;
		} else
		{
			return {
				user,
				global,
				retro
			};
		}
	}

	fetchAchievementsProgress(app_id: number): AchievementsProgress | undefined
	{
		const achievements = this.fetchAchievements(app_id);
		this.logger.debug("Achievements progress", achievements);
		// If there are achievements, render them in a progress bar.
		if (!!achievements.user.data && !!achievements.retro)
		{
			const achieved = Object.keys(achievements.user.data.achieved).length;
			const total =
				Object.keys(achievements.user.data.achieved).length +
				Object.keys(achievements.user.data.unachieved).length;
			return {
				achieved,
				total,
				percentage: (achieved / total) * 100,
				data: achievements.retro,
			};
		}
		return;
	}

	async fetchAchievementsAsync(app_id: number): Promise<FetchedAchievements | undefined>
	{
		const loading = this.loading[app_id] ?? this.loading[0];
		const user = this.userAchievements[app_id] ?? this.achievements[0];
		const global = this.globalAchievements[app_id] ?? this.globalAchievements[0];
		const retro = this.achievements[app_id];

		if (loading)
		{
			// Something else (a library tile, a game page) is already fetching this app. A scan
			// has to wait for that result - returning the placeholder would count the game as
			// having no achievements and leave it out of the scan.
			const inFlight = this.pending[app_id];
			return inFlight ? await inFlight : loadingFetchedAchievements;
		}
		if (!user?.data)
		{
			if (this.autoFetchPaused)
			{
				return loadingFetchedAchievements;
			}
			this.loading[app_id] = true;
			const run = this.throttle(async (): Promise<FetchedAchievements> =>
			{
				try
				{
					const result = this.achievements[app_id] ? this.processRetroAchievements(this.achievements[app_id]) : await this.getAchievementsForGame(app_id)
						.then(
							(
								retro?: AchievementsData
							): FetchedAchievements =>
							{
								if (retro && retro.game.achievements)
								{
									return this.processRetroAchievements(retro);
								} else
								{
									return loadingFetchedAchievements;
								}
							});

					if (result?.retro && result?.retro?.game_id)
					{
						this.achievements[app_id] = result?.retro;
						this.ids[app_id] = result?.retro?.game_id;
					}

					this.userAchievements[app_id] = result.user;
					this.globalAchievements[app_id] = result.global;

					return result;
				} finally
				{
					// Always release the app, even on an error, or it would report "loading" forever.
					this.loading[app_id] = false;
					delete this.pending[app_id];
				}
			});
			this.pending[app_id] = run;
			return await run;
		} else
		{
			return {
				user,
				global,
				retro,
			};
		}
	}

	/**
	 * Cancels the running scan and puts the plugin back into its normal, non-scanning state.
	 * Games already being looked up finish in the background (their results are kept); nothing
	 * new is started.
	 */
	public cancelScan(): void
	{
		if (!this.globalLoading)
		{
			return;
		}

		this.logger.log("Scan cancelled");
		this.scanRunId++;
		this.resetScanDisplay();
	}

	private resetScanDisplay(): void
	{
		this.globalLoading = false;
		this.game = this.t("fetching");
		this.description = "";
		this.hash = "";
		this.processed = 0;
		this.total = 0;
	}

	async refreshAchievements(): Promise<void>
	{
		let runId = -1;
		try
		{
			this.errored = false
			if (!await checkOnlineStatus())
				throw new Error("No Internet");
			if (await this.state.loggedIn)
			{
				if (!this.globalLoading)
				{
					this.globalLoading = true;
					runId = ++this.scanRunId;
					this.game = this.t("fetching");
					this.description = "";
					this.hash = "";
					this.fetching = true;
					this.clearRuntimeCache();

					this.logger.log("Fetching non-Steam app IDs");
					const allNonSteamAppIds = await getAllNonSteamAppIds();
					this.logger.log(`Found ${allNonSteamAppIds.length} non-Steam apps`);
					if (this.scanRunId !== runId)
					{
						return;
					}
					const isEligible = (appId: number) => {
						if (this.ids[appId] !== null) {
							return true;
						}

						if (this.customIdsOverrides[appId] && this.customIdsOverrides[appId].retro_achivement_game_id !== null) {
							return true;
						}

						return false;
					};
					const nonSteamAppIdsWithRetroAchievementId = allNonSteamAppIds.filter(isEligible);
					this.logger.log(`${nonSteamAppIdsWithRetroAchievementId.length} apps have RetroAchievements IDs`);

					// NOTE: Checks for games what does not exists in user library and removes them from
					//       `cache` configuration
					const gameIdsToBeRemoved = Object.keys(this.customIdsOverrides)
						.filter((appId) => !allNonSteamAppIds.includes(Number.parseInt(appId, 10)));

					if (gameIdsToBeRemoved.length > 0) {
						this.logger.log(`Removing ${gameIdsToBeRemoved.length} stale cache entries: ${gameIdsToBeRemoved.join(", ")}`);
					}
					for (const gameIdToBeRemoved of gameIdsToBeRemoved) {
						const gameIdToBeRemovedAsNumber = Number.parseInt(gameIdToBeRemoved, 10);

						delete this.ids[gameIdToBeRemovedAsNumber]
						delete this.customIdsOverrides[gameIdToBeRemovedAsNumber]
					}

					await this.refreshAchievementsForApps(nonSteamAppIdsWithRetroAchievementId, runId);

					// Steam can still be filling in its shortcut collection when a scan starts (notably the
					// startup scan), so look again and pick up any apps that appeared in the meantime.
					const seen = new Set(allNonSteamAppIds);
					for (let attempt = 0; attempt < 2; attempt++)
					{
						const latecomers = (await getAllNonSteamAppIds()).filter((appId) => !seen.has(appId));
						if (this.scanRunId !== runId || latecomers.length === 0)
						{
							break;
						}
						latecomers.forEach((appId) => seen.add(appId));
						this.logger.log(`${latecomers.length} apps appeared during the scan: ${latecomers.join(", ")}`);
						const eligible = latecomers.filter(isEligible);
						if (eligible.length > 0)
						{
							await this.refreshAchievementsForApps(eligible, runId);
						}
					}
				}
			} else
			{
				toaster.toast({
					title: this.t("title"),
					body: this.t("noLogin"),
				});
			}
		} catch (e: any)
		{
			if (runId !== -1 && this.scanRunId !== runId)
			{
				// The scan was cancelled; whatever it ran into no longer matters.
				this.logger.log(`Cancelled scan ended with: ${e?.message}`);
				return;
			}
			this.globalLoading = false;
			this.errored = true;
			this.hash = "";
			this.description = `${e.constructor.name}: ${e.message}`;

			this.logger.error(e, `${e.constructor.name}: ${e.message}`);
		}
	}

	async refreshAchievementsForApps(app_ids: number[], runId: number): Promise<number[]>
	{
		if (this.scanRunId !== runId)
		{
			return [];
		}

		try
		{
			this.logger.log(`Refreshing achievements for ${app_ids.length} apps`);
			this.globalLoading = true;
			this.fetching = false;
			this.total = app_ids.length;
			this.processed = 0;

			// A game that fails (e.g. RetroAchievements rate limiting a burst of lookups) must not
			// abort the scan, and must not be silently left out either: failures are run again in
			// follow-up passes, slower and after a pause, so they get a real chance to succeed.
			const stillFailing = await runWithRetryPasses(app_ids, (app_id) => this.refreshAchievementsForApp(app_id, runId), {
				concurrency: 8,
				shouldStop: () => this.scanRunId !== runId,
				retryConcurrency: 2,
				retryDelaysMs: [5000, 15000, 30000],
				onFailure: (app_id, e, pass) =>
				{
					this.logger.error(e, `App ${app_id} failed on pass ${pass + 1}${pass < 3 ? ", will retry" : ""}`);
				},
			});

			if (this.scanRunId !== runId)
			{
				// Cancelled: the display was already reset, and nothing here should touch it.
				return [];
			}

			this.logger.log("Finished refreshing achievements");
			if (stillFailing.length > 0)
			{
				this.logger.error(new Error("Incomplete scan"), `Could not scan ${stillFailing.length} apps: ${stillFailing.join(", ")}`);
				toaster.toast({
					title: this.t("title"),
					body: format(this.t("scanIncomplete"), stillFailing.length),
				});
			}
			this.resetScanDisplay();
			return stillFailing;
		} catch (e)
		{
			throw e;
		}
	}

	private async refreshAchievementsForApp(app_id: number, runId: number): Promise<void>
	{
		try
		{
			await this.throttle(async () =>
			{
				if (this.scanRunId !== runId)
				{
					return;
				}

				const overview = appStore.GetAppOverviewByAppID(app_id);

				const details = await getAppDetails(app_id);
				const data = await this.countAchievementsForApp(app_id);
				if (this.scanRunId !== runId)
				{
					// Cancelled while this game was being looked up: keep its results, but leave the
					// (already reset) progress display alone.
					return;
				}
				this.game = overview.display_name;
				this.hash = data.hash ?? "";
				if (details && data.numberOfAchievements !== 0)
				{
					this.description = format(this.t("achievementCount"), data.numberOfAchievements);
				} else
				{
					this.description = this.t("noAchievements");
				}
				this.processed++;
				this.logger.debug(
					`loading achievements: ${this.state.loadingData.percentage}% done`,
					app_id,
					details,
					overview
				);
			});
		} catch (e)
		{
			this.logger.error(e, `Error refreshing achievements for app ${app_id}`);
			throw e;
		}
	}

	async countAchievementsForApp(app_id: number): Promise<{ numberOfAchievements: number; hash?: string; }>
	{
		try
		{
			let numberOfAchievements = 0;
			let achievements = await this.fetchAchievementsAsync(app_id);
			if (achievements)
			{
				this.logger.debug(app_id, this.userAchievements);

				if (!!this.userAchievements[app_id])
				{
					const ret = this.userAchievements[app_id]?.data;
					if (!!ret)
					{
						if (!appAchievementProgressCache.m_achievementProgress)
						{
							await appAchievementProgressCache.RequestCacheUpdate();
						}
						numberOfAchievements =
							Object.keys(ret.achieved).length + Object.keys(ret.unachieved).length;
						const nAchieved = Object.keys(ret.achieved).length;
						const nTotal = Object.keys(ret.achieved).length + Object.keys(ret.unachieved).length;
						runInAction(() =>
						{
							appAchievementProgressCache.m_achievementProgress.mapCache.set(app_id, {
								all_unlocked: nAchieved === nTotal,
								appid: app_id,
								cache_time: new Date().getTime(),
								percentage: (nAchieved / nTotal) * 100,
								total: nTotal,
								unlocked: nAchieved,
							});
							appAchievementProgressCache.SaveCacheFile();
							this.logger.debug(
								`achievementsCache: `,
								{
									all_unlocked: nAchieved === nTotal,
									appid: app_id,
									cache_time: new Date().getTime(),
									percentage: (nAchieved / nTotal) * 100,
									total: nTotal,
									unlocked: nAchieved,
								},
								appAchievementProgressCache.m_achievementProgress.mapCache.get(app_id)
							);
						});
					}
				}
			}
			return {
				numberOfAchievements,
				hash: achievements?.retro?.md5,
			};
		} catch (e)
		{
			this.logger.error(e, `Error counting achievements for app ${app_id}`);
			throw e;
		}
	}

	async refresh(): Promise<void>
	{
		this.autoFetchPaused = false;
		await this.refreshAchievements();
	}

	async init(): Promise<void>
	{
		await this.loadCache();
		const response = await fetchNoCors("https://retroachievements.org/dorequest.php?r=hashlibrary", {
			headers: {
				"User-Agent": `Emuchievements/${process.env.VERSION} (+https://github.com/EmuDeck/Emuchievements)`,
			},
		});
		if (response.ok)
		{
			const body = await response.text();
			this.hashes = (
				JSON.parse(body.toLowerCase()) as { md5list: Record<string, number>; }
			).md5list;
		}
		await this.refresh();
	}

	async deinit(): Promise<void> { }

	isReady(steamAppId: number): boolean
	{
		// this.logger.debug("isReady", steamAppId, this.achievements[steamAppId])
		return !!this.userAchievements[steamAppId] && !this.userAchievements[steamAppId].loading;
	}
}