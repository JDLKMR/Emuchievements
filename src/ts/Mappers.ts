import { SteamAppAchievement } from "./SteamTypes";
import { GameExtendedAchievementEntityWithUserProgress as Achievement, GameInfoAndUserProgress as Game, GetGameInfoAndUserProgressResponse as GameRaw } from "@retroachievements/api";

export type PrefixOptions = {
	locked: boolean,
	unlocked: boolean,
	hardcore: boolean,
	casual: boolean,
	missable: boolean,
};

const DEFAULT_PREFIX_OPTIONS: PrefixOptions = {
	locked: false,
	unlocked: false,
	hardcore: false,
	casual: false,
	missable: false,
};

function getAchievementTitle(achievement: Achievement, prefixes: PrefixOptions = DEFAULT_PREFIX_OPTIONS) {
	let achievementTitle = '';

	if (!achievement.title) {
		return '';
	}

	if (achievement.dateEarnedHardcore) {
		if (prefixes.hardcore) {
			achievementTitle += "[HARDCORE] ";
		}
	} else if (achievement.dateEarned) {
		if (prefixes.casual) {
			achievementTitle += "[CASUAL] ";
		}
	}

	if (achievement.dateEarned) {
		if (prefixes.unlocked) {
			achievementTitle += "[UNLOCKED] ";
		}
	} else if (prefixes.locked) {
		achievementTitle += "[LOCKED] ";
	}

	// `type` comes from the API but is missing from the library's types. Some titles also carry "[m]".
	const isMissable = (achievement as { type?: string | null }).type === "missable" || achievement.title.includes("[m]");
	if (prefixes.missable && isMissable) {
		achievementTitle += "[MISSABLE] ";
	}

	achievementTitle += achievement.title
		.replace("[m]", "")
		// NOTE: Removes spaces between `[HARDCORE][UNLOCKED] [MISSABLE]` (or `[CASUAL]`, `[LOCKED]`)
		.replace(/\]\s\[/g, '][');

	return achievementTitle;
}

function getAchievementImage(achievement: Achievement) {
	const { badgeName } = achievement;

	if (achievement.dateEarned) {
		return `https://media.retroachievements.org/Badge/${badgeName ? badgeName : "0"}.png`
	}

	return `https://media.retroachievements.org/Badge/${badgeName ? badgeName : "0"}_lock.png`
}

/** RetroAchievements sends UTC times without saying so ("2026-01-31 18:05:00"). Returns Unix seconds. */
function unlockTime(date?: string | Date | null): number {
	if (!date) return 0;
	const iso = String(date).trim().replace(' ', 'T');
	const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : `${iso}Z`);
	return Number.isNaN(ms) ? 0 : ms / 1000;
}

export function retroAchievementToSteamAchievement(achievement: Achievement, game: Game, prefixes: PrefixOptions = DEFAULT_PREFIX_OPTIONS): SteamAppAchievement
{
	return {
		bAchieved: !!(achievement.dateEarned),
		bHidden: false,
		flAchieved: (((achievement.numAwarded ? achievement.numAwarded : 0) / (game.numDistinctPlayersCasual ? game.numDistinctPlayersCasual : 1)) * 100.0),
		flCurrentProgress: ((achievement.dateEarned)) ? 1 : 0,
		flMaxProgress: 1,
		flMinProgress: 0,
		rtUnlocked: unlockTime(achievement.dateEarnedHardcore || achievement.dateEarned),
		strDescription: (achievement.description) ? achievement.description : "",
		strID: (achievement.title) ?
			achievement.title
				.toUpperCase()
				.replace(" ", "")
				.replace("-", "")
				.replace("'", "")
				.replace(":", "")
				.replace("\"", "")
				.replace("?", "")
				.replace(".", "")
			: "",
		strImage: getAchievementImage(achievement),
		strName: getAchievementTitle(achievement, prefixes),
	};
}

export function rawGameToGame(game: GameRaw): Game
{
	return serializeProperties(game, {
		shouldCastToNumbers: [
			"ID",
			"NumAwarded",
			"NumAwardedHardcore",
			"Points",
			"TrueRatio",
			"DisplayOrder",
			"NumDistinctPlayersCasual",
			"NumDistinctPlayersHardcore",
			"Released"
		]
	});
}

export function serializeProperties<T>(
	originalData: any,
	options: Partial<{
		shouldCastToNumbers: string[];
		shouldMapToBooleans: string[];
	}> = {}
): T
{
	const { shouldCastToNumbers, shouldMapToBooleans } = options;

	let returnValue = originalData;

	if (Array.isArray(originalData))
	{
		const cleanedArray: any[] = [];

		for (const entity of originalData)
		{
			cleanedArray.push(serializeProperties(entity, options));
		}

		returnValue = cleanedArray;
	} else if (!Array.isArray(originalData) && originalData instanceof Object)
	{
		let cleanedObject: Record<string, any> = {};

		for (const [originalKey, originalValue] of Object.entries(originalData))
		{
			let sanitizedValue = originalValue;
			if (shouldCastToNumbers?.includes(originalKey))
			{
				sanitizedValue = originalValue === null ? null : Number(originalValue);
			}

			if (shouldMapToBooleans?.includes(originalKey))
			{
				if (originalValue === null)
				{
					sanitizedValue = null;
				} else
				{
					sanitizedValue = String(originalValue) === "1" ? true : false;
				}
			}

			cleanedObject = {
				...cleanedObject,
				[naiveCamelCase(originalKey)]: serializeProperties(
					sanitizedValue,
					options
				)
			};
		}

		returnValue = cleanedObject;
	}

	return returnValue;
};

const naiveCamelCase = (originalValue: string) =>
{
	// "ID" --> "id", "URL" --> "url"
	if (originalValue.toUpperCase() === originalValue)
	{
		return originalValue.toLowerCase();
	}

	// "GameID" -> "gameID"
	let camelCased =
		originalValue.charAt(0).toLowerCase() + originalValue.slice(1);

	// "gameID" -> "gameId"
	camelCased = camelCased.replaceAll("ID", "Id");

	// "badgeURL" --> "badgeUrl"
	camelCased = camelCased.replaceAll("URL", "Url");

	// "rAPoints" -> "raPoints"
	camelCased = camelCased.replaceAll("rA", "ra");

	// "visibleUserawards" -> "visibleUserAwards"
	camelCased = camelCased.replaceAll("visibleUserawards", "visibleUserAwards");

	return camelCased;
};