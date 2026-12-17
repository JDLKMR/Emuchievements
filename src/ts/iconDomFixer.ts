/**
 * Steam (Dec 2026 client) renders achievement icons as
 *   <img src="/clientassets/achievements/<appid>/<icon>">
 * straight from the schema's icon string, so the RetroAchievements badge URL smuggled in that string
 * (see ICON_MARKER in AchievementSetsPatch.ts) reaches the page as a broken local URL. Swapping the URL back
 * inside Steam's data cache no longer helps, so rewrite the images in the page itself.
 */

const ALLOWED_HOST = /(^|\.)retroachievements\.org$/i;

export interface IconDomFixerOptions
{
	/** Marker that prefixes the encoded real URL inside the icon string. */
	marker: string;
	/** Returns the documents of every Steam UI window that exists right now (main UI, in-game overlay/menu, popups). */
	getDocuments: () => Document[];
	/** Called once, the first time an image is rewritten. */
	onFirstFix?: () => void;
	/** How often to check whether Steam's UI document changed or images were missed. */
	pollIntervalMs?: number;
}

/** Starts rewriting marker images; returns a function that stops it. */
export function installIconDomFixer(options: IconDomFixerOptions): () => void
{
	const { marker, getDocuments, onFirstFix, pollIntervalMs = 2000 } = options;
	const selector = `img[src*="${marker}"]`;
	let reportedFirstFix = false;
	const observers = new Map<Document, MutationObserver>();

	const realUrlOf = (src: string): string | undefined =>
	{
		const index = src.indexOf(marker);
		if (index < 0) return undefined;
		try
		{
			const real = decodeURIComponent(src.slice(index + marker.length).split(/[?#]/)[0]);
			const url = new URL(real);
			if (url.protocol !== "https:" || !ALLOWED_HOST.test(url.hostname)) return undefined;
			return url.href;
		}
		catch
		{
			return undefined;
		}
	};

	const fixImage = (img: Element) =>
	{
		try
		{
			const src = img.getAttribute("src");
			if (!src) return;
			const real = realUrlOf(src);
			if (!real || real === src) return;
			img.removeAttribute("srcset");
			img.setAttribute("src", real);
			if (!reportedFirstFix)
			{
				reportedFirstFix = true;
				onFirstFix?.();
			}
		}
		catch { /* never let a bad image break the page */ }
	};

	const scan = (root: ParentNode) =>
	{
		try { root.querySelectorAll(selector).forEach(fixImage); } catch { /* ignore */ }
	};

	const detach = (doc: Document) =>
	{
		observers.get(doc)?.disconnect();
		observers.delete(doc);
	};

	const attach = (doc: Document) =>
	{
		const view = doc.defaultView as (Window & typeof globalThis) | null;
		const Observer = view?.MutationObserver ?? MutationObserver;
		const observer = new Observer(mutations =>
		{
			for (const mutation of mutations)
			{
				if (mutation.type === "attributes")
				{
					if ((mutation.target as Element).tagName === "IMG") fixImage(mutation.target as Element);
					continue;
				}
				mutation.addedNodes.forEach(node =>
				{
					if (node.nodeType !== 1) return;
					const element = node as Element;
					if (element.tagName === "IMG") fixImage(element);
					scan(element);
				});
			}
		});
		observer.observe(doc.documentElement ?? doc, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
		observers.set(doc, observer);
		scan(doc);
	};

	const tick = () =>
	{
		let docs: Document[] = [];
		try { docs = getDocuments().filter(Boolean); } catch { docs = []; }
		const current = new Set(docs);
		// Drop windows that were closed or replaced
		for (const doc of [...observers.keys()]) if (!current.has(doc)) detach(doc);
		for (const doc of docs)
		{
			if (!observers.has(doc)) attach(doc);
			else scan(doc); // safety net for anything the observer missed
		}
	};

	tick();
	const timer = setInterval(tick, pollIntervalMs);
	return () =>
	{
		clearInterval(timer);
		for (const doc of [...observers.keys()]) detach(doc);
	};
}
