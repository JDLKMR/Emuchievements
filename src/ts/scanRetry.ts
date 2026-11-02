/**
 * Runs `worker` over every item with limited concurrency. Items that throw are
 * not dropped: they are collected and run again in follow-up passes (waiting
 * `retryDelaysMs[n]` before pass n+1, at a lower concurrency), so a temporary
 * problem such as RetroAchievements rate limiting doesn't leave games out of a scan.
 *
 * `shouldStop` lets the caller cancel: no new item is started once it returns true, no
 * further pass is run, and a wait between passes ends early. Items already running are
 * left to finish.
 *
 * Resolves with the items that still failed after the last pass (empty = all done).
 */
export async function runWithRetryPasses<T>(
	items: T[],
	worker: (item: T) => Promise<void>,
	options: {
		concurrency: number;
		retryConcurrency?: number;
		retryDelaysMs: number[];
		sleep?: (ms: number) => Promise<void>;
		shouldStop?: () => boolean;
		onFailure?: (item: T, error: unknown, pass: number) => void;
	}
): Promise<T[]>
{
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const stopped = () => options.shouldStop?.() === true;

	// Waits `ms`, but in short steps when cancellable so a cancel doesn't sit out the whole delay
	const wait = async (ms: number) =>
	{
		if (!options.shouldStop)
		{
			await sleep(ms);
			return;
		}
		for (let left = ms; left > 0 && !stopped(); left -= 250)
		{
			await sleep(Math.min(250, left));
		}
	};

	let pending = items;

	for (let pass = 0; pass <= options.retryDelaysMs.length && pending.length > 0 && !stopped(); pass++)
	{
		if (pass > 0)
		{
			await wait(options.retryDelaysMs[pass - 1]);
			if (stopped())
			{
				break;
			}
		}

		const failed: T[] = [];
		const concurrency = pass === 0 ? options.concurrency : (options.retryConcurrency ?? 2);
		let next = 0;
		const current = pending;
		const runners = Array.from({ length: Math.min(concurrency, current.length) }, async () =>
		{
			while (next < current.length && !stopped())
			{
				const item = current[next++];
				try
				{
					await worker(item);
				} catch (e)
				{
					failed.push(item);
					options.onFailure?.(item, e, pass);
				}
			}
		});
		await Promise.all(runners);
		pending = failed;
	}

	return pending;
}
