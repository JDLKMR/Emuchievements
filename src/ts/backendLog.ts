import { call } from "@decky/api";

/**
 * Frontend console output only shows up in the CEF debugger, never in a log file. This forwards a
 * line to the plugin backend so it lands in /tmp/emuchievements.log next to the hashing logs.
 */
export function backendLog(message: string): void
{
	try
	{
		void call<[string], void>("log_frontend", message).catch(() => { });
	}
	catch
	{
		// logging must never break the plugin
	}
}
