import type { AgentSession } from "../session/agent-session";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { type VibeParentSession, VibeSessionRegistry } from "./runtime";

/** Environment switch for the same behaviour as `--vibe`; any value other than "", "0" and "false" enables it. */
export const VIBE_ENV = "PI_VIBE";

/** True when the headless run asked for vibe mode through `--vibe` or `PI_VIBE`. */
export function headlessVibeRequested(flag: boolean | undefined, env: Record<string, string | undefined>): boolean {
	if (flag === true) return true;
	const value = env[VIBE_ENV]?.trim().toLowerCase();
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

export interface HeadlessVibeOptions {
	/** Workers a resumed session had parked come back idle with their conversations (the `/vibe` resume path). */
	rehydrate?: boolean;
}

/**
 * Starts a print, JSON or RPC session in vibe mode: the same entry the interactive `/vibe` command performs, without
 * a terminal. The toolset shrinks to `read`, the parent `todo` and the five `vibe_*` tools, the director context is
 * injected, the mode is journaled on the session so a later `--resume` rehydrates the workers, and workers started
 * by `vibe_spawn` stay persistent for `vibe_send` and `vibe_wait` until the process exits.
 */
export async function enterHeadlessVibeMode(session: AgentSession, options: HeadlessVibeOptions = {}): Promise<void> {
	if (session.restrictToolNames)
		throw new Error("Vibe mode needs tools: it cannot run with --no-tools or a fixed tool list.");
	if (session.getVibeModeState()?.enabled) return;
	if (session.getPlanModeState()?.enabled || session.getGoalModeState()?.enabled) {
		throw new Error("Vibe mode cannot be combined with plan or goal mode.");
	}
	const sessionManager = session.sessionManager;
	const parent: VibeParentSession = {
		getAgentId: () => session.getAgentId() ?? null,
		getSessionId: () => sessionManager.getSessionId(),
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		sessionManager,
		asyncJobManager: session.asyncJobManager,
		settings: session.settings,
		getActiveModelString: () => (session.model ? formatModelStringWithRouting(session.model) : undefined),
	};
	const registry = VibeSessionRegistry.global();
	registry.activateScope(registry.ownerScope(parent));
	if (options.rehydrate) await registry.rehydrate(parent);
	const alreadyJournaled = sessionManager.buildSessionContext().mode === "vibe";
	const previousTools = session.getEnabledToolNames();
	const baseTools = ["read"];
	if (session.hasBuiltInTool("todo")) baseTools.push("todo");
	await session.activateVibeTools(baseTools);
	session.setVibeModeState({ enabled: true });
	if (!alreadyJournaled) sessionManager.appendModeChange("vibe", { previousTools });
}
