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


class Plugin:
	packet_size: int = 1000
	length: int = 0
	buffer: str = ""
	max_concurrent_hashes: int = 2
	_hash_semaphore = None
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
		pass

	async def _migration(self):
		decky_plugin.migrate_settings(
			os.path.join(decky_plugin.DECKY_HOME, "settings", "emuchievements.json"))
		if os.path.exists(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json")):
			os.rename(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json"),
					os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"))
