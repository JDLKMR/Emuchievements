import asyncio
import json
import logging
import math
import os
import re
import subprocess
import time
import decky_plugin

logging.basicConfig(
	filename="/tmp/emuchievements.log",
	format='[Emuchievements] %(asctime)s %(levelname)s %(message)s',
	filemode='w+',
	force=True
)
logger = logging.getLogger()
logger.setLevel(logging.DEBUG)  # can be changed to logging.DEBUG for debugging issues



# --- Achievement icon fixer for Steam windows the plugin frontend can't reach --------------------------------
#
# The Steam Client update of Dec 2026 draws achievement icons as <img src="/clientassets/achievements/<appid>/<icon>">
# straight from the schema, so the RetroAchievements badge URL that Emuchievements smuggles in the icon name
# (prefix __emu_icon__) reaches the page. The in-game Steam menu ("MainMenu_*") is its own browser window that
# the frontend can't get a handle on, so this loop injects a small DOM fixer into those windows over the
# local Chromium debugger (the same way CSS Loader injects its CSS).

ICON_FIXER_CDP_LIST_URL = "http://127.0.0.1:8080/json"
ICON_FIXER_TAB_TITLES = ("MainMenu", "notificationtoasts", "Steam Big Picture Mode")
ICON_FIXER_POLL_SECONDS = 4

ICON_FIXER_JS = r"""(() => {
	if (window.__emuIconFixer) return 'present';
	const MARKER = '__emu_icon__';
	const ALLOWED_HOST = /(^|\.)retroachievements\.org$/i;
	const realUrl = (src) => {
		const i = src.indexOf(MARKER);
		if (i < 0) return undefined;
		try {
			const u = new URL(decodeURIComponent(src.slice(i + MARKER.length).split(/[?#]/)[0]));
			return (u.protocol === 'https:' && ALLOWED_HOST.test(u.hostname)) ? u.href : undefined;
		} catch (e) { return undefined; }
	};
	const fix = (img) => {
		try {
			const src = img.getAttribute('src');
			if (!src) return;
			const real = realUrl(src);
			if (!real || real === src) return;
			img.removeAttribute('srcset');
			img.setAttribute('src', real);
		} catch (e) {}
	};
	const scan = (root) => { try { root.querySelectorAll('img[src*="' + MARKER + '"]').forEach(fix); } catch (e) {} };
	const observer = new MutationObserver((mutations) => {
		for (const m of mutations) {
			if (m.type === 'attributes') { if (m.target.tagName === 'IMG') fix(m.target); continue; }
			m.addedNodes.forEach((n) => {
				if (n.nodeType !== 1) return;
				if (n.tagName === 'IMG') fix(n);
				scan(n);
			});
		}
	});
	observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
	scan(document);
	window.__emuIconFixer = { observer: observer, timer: setInterval(() => scan(document), 2000) };
	return 'installed';
})()"""

ICON_FIXER_STOP_JS = r"""(() => {
	const f = window.__emuIconFixer;
	if (!f) return 'absent';
	try { f.observer.disconnect(); clearInterval(f.timer); } catch (e) {}
	delete window.__emuIconFixer;
	return 'removed';
})()"""


async def _cdp_evaluate(session, ws_url: str, expression: str, timeout: float = 4.0):
	"""Runs a JS expression in one debugger target and returns its value (None on any failure)."""
	async with session.ws_connect(ws_url, timeout=timeout, max_msg_size=0) as ws:
		await ws.send_json({
			"id": 1,
			"method": "Runtime.evaluate",
			"params": {"expression": expression, "returnByValue": True},
		})
		while True:
			message = await asyncio.wait_for(ws.receive_json(), timeout)
			if message.get("id") == 1:
				return message.get("result", {}).get("result", {}).get("value")


async def _icon_fixer_pass(session, script: str, list_url: str = ICON_FIXER_CDP_LIST_URL) -> dict:
	"""Evaluates `script` in every matching Steam window; returns {title: result}."""
	results = {}
	async with session.get(list_url) as response:
		tabs = await response.json(content_type=None)
	for tab in tabs:
		title = tab.get("title") or ""
		ws_url = tab.get("webSocketDebuggerUrl")
		if not ws_url or not title.startswith(ICON_FIXER_TAB_TITLES):
			continue
		try:
			results[title] = await _cdp_evaluate(session, ws_url, script)
		except asyncio.CancelledError:
			raise
		except Exception as e:
			logger.debug(f"Icon fixer: could not evaluate in '{title}': {e}")
	return results


async def _icon_fixer_loop(list_url: str = ICON_FIXER_CDP_LIST_URL, poll_seconds: float = ICON_FIXER_POLL_SECONDS):
	try:
		import aiohttp
	except ImportError:
		logger.warning("Icon fixer: aiohttp is not available; in-game menu icons will not be fixed")
		return
	reported = set()
	async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as session:
		while True:
			try:
				results = await _icon_fixer_pass(session, ICON_FIXER_JS, list_url)
				reported &= set(results)  # forget windows that went away so a re-created one is logged again
				for title, result in results.items():
					if result == "installed" and title not in reported:
						reported.add(title)
						logger.info(f"Icon fixer installed in '{title}'")
			except asyncio.CancelledError:
				raise
			except Exception as e:
				logger.debug(f"Icon fixer pass failed: {e}")
			await asyncio.sleep(poll_seconds)


async def _icon_fixer_remove():
	try:
		import aiohttp
		async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as session:
			await _icon_fixer_pass(session, ICON_FIXER_STOP_JS)
	except Exception as e:
		logger.debug(f"Icon fixer removal failed: {e}")


class Plugin:
	packet_size: int = 1000
	length: int = 0
	buffer: str = ""
	max_concurrent_hashes: int = 2
	_hash_semaphore = None
	_icon_fixer_task = None
	async def start_write_config(self, length, packet_size = 1000) -> None:
		Plugin.buffer = ""
		Plugin.length = length
		Plugin.packet_size = packet_size

	async def write_config(self, index, data) -> None:
		Plugin.buffer += data
		if index >= Plugin.length - 1:
			Plugin.length = 0
			config = json.loads(Plugin.buffer)
			Plugin.buffer = ""
			with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "w") as f:
				json.dump(config, f, indent="\t")

	async def start_read_config(self, packet_size = 1000) -> int:
		Plugin.buffer = ""
		Plugin.length = 0
		Plugin.packet_size = packet_size
		with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "r") as f:
			config = json.load(f)
			Plugin.buffer = json.dumps(config, indent="\t")
			Plugin.length = math.ceil(len(Plugin.buffer) / float(Plugin.packet_size))
			return Plugin.length

	async def read_config(self, index) -> str:
		if index < Plugin.length - 1:
			return Plugin.buffer[index * Plugin.packet_size : (index + 1) * Plugin.packet_size]
		else:
			Plugin.length = 0
			config =  Plugin.buffer[index * Plugin.packet_size :]
			Plugin.buffer = ""
			return config

	async def hash(self, path: str) -> str | None:
		# lib = ctypes.CDLL(f"{helpers.get_homebrew_path(helpers.get_home_path(helpers.get_user()))}/plugins/{plugin}/bin/Emuchievements.so")
		# hash = lib.hash
		# hash.argtypes = [ctypes.c_char_p]
		# hash.restype = ctypes.c_char_p
		# return hash(path.encode('utf-8'))

		# return os.popen(
		# 	f"'{os.path.join(decky_plugin.DECKY_PLUGIN_DIR, 'bin', 'hash')}' \"{path}\"").read().strip()

		logger.debug(f"Hashing ROM: {path}")

		# Hashing can take a long time on a big rom/archive. It must not block the plugin's
		# event loop (subprocess.run did, which froze every other backend call - including
		# other hashes and the settings reads/writes - until it finished), so run it as an
		# async subprocess, and cap how many run at once so the Deck's storage isn't thrashed.
		if Plugin._hash_semaphore is None:
			Plugin._hash_semaphore = asyncio.Semaphore(Plugin.max_concurrent_hashes)

		async with Plugin._hash_semaphore:
			started = time.monotonic()
			try:
				# Fix PyInstaller Library Issue as Per: https://github.com/xXJSONDeruloXx/Decky-Framegen/
				clean_env = os.environ.copy()
				clean_env["LD_LIBRARY_PATH"] = ""

				hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")

				proc = await asyncio.create_subprocess_exec(
					hash_bin, path,
					env=clean_env,
					stdout=asyncio.subprocess.PIPE,
					stderr=asyncio.subprocess.PIPE,
				)
				stdout, stderr = await proc.communicate()
				elapsed = time.monotonic() - started

				if proc.returncode != 0:
					logger.error(f"Error hashing ROM {path}: exit {proc.returncode} after {elapsed:.1f}s, stderr: {stderr.decode(errors='replace').strip()}")
					return None  # a failure, not "no match" - the caller retries instead of caching it

				hash_result = stdout.decode(errors="replace").strip()
				logger.debug(f"Hash result for {path}: {hash_result} ({elapsed:.1f}s)")
				return hash_result
			except Exception as e:
				logger.error(f"Error hashing ROM {path}: {e}")
				raise

	async def find_rom_in_script(self, script_path: str, extensions: str) -> str:
		"""Return the first existing rom path referenced inside a shell script, or "".

		`extensions` is a regex alternation of rom extensions (e.g. "\\.zip|\\.chd|...").
		Commented-out lines are ignored, and simple variable assignments (including
		$HOME / ~) are expanded so paths like "$ROMS/game.z64" can be resolved.
		"""
		try:
			home = getattr(decky_plugin, "DECKY_USER_HOME", None) or "/home/deck"
			variables = {"HOME": home}

			with open(script_path, "r", encoding="utf-8", errors="replace") as f:
				lines = f.read().splitlines()

			# Path starts at a "/" that follows whitespace, a quote, "=", ":" or "(" (or line start),
			# may contain spaces but never " /" (that would be the start of a different path), and must
			# end with a rom extension followed by a quote, whitespace, a shell operator or line end.
			# An apostrophe is allowed inside a name ("Majora's Mask") as long as it sits between two
			# non-space characters; a quote next to a space is a string boundary, so it ends the path.
			path_char = r"(?:(?! /)(?:[^'\"\n]|(?<=\S)'(?=\S)))"
			pattern = re.compile(
				r"(?<![^\s'\"=:(])(/" + path_char + r"*?(?:" + extensions + r"))(?=['\"\s;)&|]|$)",
				re.IGNORECASE,
			)

			def expand(text: str) -> str:
				text = re.sub(r"(?<![^\s'\"=:(])~/", home + "/", text)
				return re.sub(
					r"\$\{(\w+)\}|\$(\w+)",
					lambda m: variables.get(m.group(1) or m.group(2), m.group(0)),
					text,
				)

			for raw_line in lines:
				line = raw_line.strip()
				if not line or line.startswith("#"):
					continue

				line = expand(line)

				for match in pattern.finditer(line):
					candidate = match.group(1)
					if "$" in candidate:
						continue  # references a variable we couldn't resolve
					if os.path.isfile(candidate):
						logger.debug(f"Found ROM {candidate} in script {script_path}")
						return candidate

				# Remember simple assignments (FOO=bar, export FOO="bar") for later lines
				assignment = re.match(r"^(?:export\s+)?([A-Za-z_]\w*)=(.*)$", line)
				if assignment:
					value = assignment.group(2).strip()
					if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
						value = value[1:-1]
					if "$(" not in value and "`" not in value:
						variables[assignment.group(1)] = value

			logger.debug(f"No ROM found in script {script_path}")
		except Exception as e:
			logger.error(f"Error reading script {script_path}: {e}")
		return ""

	async def reset(self) -> None:
		Plugin.length = 0
		Plugin.buffer = ""
		Plugin.packet_size = 1000

	def _find_flatpak(self) -> str:
		for candidate in ["/usr/bin/flatpak", "/usr/local/bin/flatpak", "/run/host/usr/bin/flatpak"]:
			if os.path.isfile(candidate):
				return candidate
		try:
			result = subprocess.run(["which", "flatpak"], capture_output=True, text=True)
			if result.returncode == 0:
				return result.stdout.strip()
		except Exception:
			pass
		return ""

	async def _log_tool_versions(self):
		hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
		logger.info(f"Hash binary: {hash_bin} (exists: {os.path.exists(hash_bin)})")

		flatpak = Plugin._find_flatpak(self)
		if not flatpak:
			logger.info("flatpak: not found")
			return

		logger.info(f"flatpak binary: {flatpak}")
		deck_user = os.environ.get("SUDO_USER") or os.environ.get("USER") or "deck"

		try:
			installed = subprocess.run(
				["sudo", "-u", deck_user, flatpak, "list", "--app", "--columns=application"],
				capture_output=True, text=True
			).stdout.splitlines()
		except Exception as e:
			logger.debug(f"Could not list flatpaks: {e}")
			installed = []

		for flatpak_id in ["org.DolphinEmu.dolphin-emu", "io.github.shiiion.primehack"]:
			if flatpak_id not in installed:
				logger.info(f"Flatpak {flatpak_id}: not installed")
				continue
			try:
				result = subprocess.run(
					["sudo", "-u", deck_user, flatpak, "info", flatpak_id],
					capture_output=True, text=True
				)
				version_line = next((l for l in result.stdout.splitlines() if "Version:" in l), None)
				logger.info(f"Flatpak {flatpak_id}: {version_line.strip() if version_line else 'installed (version unknown)'}")
			except Exception as e:
				logger.debug(f"Could not get info for {flatpak_id}: {e}")

	# Asyncio-compatible long-running code, executed in a task when the plugin is loaded
	async def _main(self):
		await Plugin._log_tool_versions(self)
		Plugin._icon_fixer_task = asyncio.get_event_loop().create_task(_icon_fixer_loop())
		if not os.path.exists(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json")):
			with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "w") as f:
				json.dump({
					"username": "",
					"api_key": "",
					"cache": {
						"ids": {}
					},
					"hidden": False
				}, f, indent="\t")


	async def log_frontend(self, message: str) -> None:
		logger.info(f"[frontend] {message}")

	async def _unload(self):
		task = Plugin._icon_fixer_task
		Plugin._icon_fixer_task = None
		if task is not None:
			task.cancel()
			try:
				await task
			except BaseException:
				pass
		await _icon_fixer_remove()

	async def _migration(self):
		decky_plugin.migrate_settings(
			os.path.join(decky_plugin.DECKY_HOME, "settings", "emuchievements.json"))
		if os.path.exists(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json")):
			os.rename(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json"),
					os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"))
