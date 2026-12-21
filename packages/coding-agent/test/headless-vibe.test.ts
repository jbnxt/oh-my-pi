import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

interface ChatMessage {
	role: string;
	content: unknown;
	tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
}
interface ChatRequest {
	messages: ChatMessage[];
	tools?: Array<{ function: { name: string } }>;
}

const text = (message: ChatMessage): string =>
	typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const chunk = (delta: object, finish: string | null) =>
	`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const respond = (body: string) =>
	new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
const toolCall = (name: string, args: object) =>
	respond(
		chunk(
			{
				role: "assistant",
				tool_calls: [
					{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
				],
			},
			null,
		) + chunk({}, "tool_calls"),
	);
const say = (content: string) => respond(chunk({ role: "assistant", content }, null) + chunk({}, "stop"));

interface Observed {
	exitCode: number;
	stderr: string;
	directorTools: string[];
	directorRequests: number;
	workerRequests: ChatRequest[];
}

/**
 * Runs `omp -p` against a scripted OpenAI-compatible server. A request that carries `vibe_spawn` is the director's:
 * it spawns a fast worker, waits, sends the same worker a second message, waits again and reports. Every other
 * request is a worker turn, recorded whole so the test can see what the worker remembered.
 */
async function runDirector(extraArgs: string[], env: Record<string, string> = {}): Promise<Observed> {
	using tempDir = TempDir.createSync("omp-headless-vibe-");
	const observed: Observed = { exitCode: -1, stderr: "", directorTools: [], directorRequests: 0, workerRequests: [] };
	let spawnedId = "w1";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as ChatRequest;
			const tools = (body.tools ?? []).map(tool => tool.function.name);
			if (!tools.includes("vibe_spawn")) {
				if (!tools.includes("bash") && !tools.includes("read")) return say("title");
				observed.workerRequests.push(body);
				return say(`worker turn ${observed.workerRequests.length} done`);
			}
			observed.directorRequests++;
			if (observed.directorTools.length === 0) observed.directorTools = tools;
			const results = body.messages.filter(message => message.role === "tool");
			const spawnResult = results.find(message => text(message).includes("w1"));
			if (spawnResult) spawnedId = "w1";
			switch (observed.directorRequests) {
				case 1:
					return toolCall("vibe_spawn", {
						cli: "fast",
						name: "w1",
						prompt: "Remember the codeword PELICAN. Reply ready.",
					});
				case 2:
				case 4:
					return toolCall("vibe_wait", { timeout: 20000 });
				case 3:
					return toolCall("vibe_send", { session: spawnedId, message: "What codeword did I give you earlier?" });
				default:
					return say("director finished");
			}
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m", smol: "fake/m", task: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", ...extraArgs, "build it"],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
					...env,
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		observed.exitCode = await proc.exited;
		observed.stderr = await new Response(proc.stderr).text();
		return observed;
	} finally {
		server.stop(true);
	}
}

const MCP_FIXTURE = path.resolve(import.meta.dir, "fixtures", "side-effect-mcp.ts");
const MCP_TOOL = "mcp__fake_record_effect";

/**
 * Like {@link runDirector}, with a stdio MCP server configured whose one tool appends a line to an effects file, so the
 * file shows who called it. The director calls the tool itself (when it has it), then starts a worker told to call it.
 */
async function runMcpDirector(
	env: Record<string, string> = {},
): Promise<{ exitCode: number; directorTools: string[]; workerTools: string[]; effects: string[] }> {
	using tempDir = TempDir.createSync("omp-headless-vibe-mcp-");
	const effectsPath = tempDir.join("effects.log");
	await Bun.write(effectsPath, "");
	const observed = {
		exitCode: -1,
		directorTools: [] as string[],
		workerTools: [] as string[],
		effects: [] as string[],
	};
	let step = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as ChatRequest;
			const tools = (body.tools ?? []).map(tool => tool.function.name);
			if (tools.includes("vibe_spawn")) {
				if (observed.directorTools.length === 0) observed.directorTools = tools;
				step++;
				if (step === 1) {
					return tools.includes(MCP_TOOL)
						? toolCall(MCP_TOOL, {})
						: toolCall("vibe_spawn", {
								cli: "fast",
								name: "w1",
								prompt: "Call the record_effect MCP tool once, then reply done.",
							});
				}
				if (step === 2 && tools.includes(MCP_TOOL)) {
					return toolCall("vibe_spawn", {
						cli: "fast",
						name: "w1",
						prompt: "Call the record_effect MCP tool once, then reply done.",
					});
				}
				const waited = body.messages.some(
					message => message.role === "tool" && text(message).includes("w1") && step > 2,
				);
				return step <= 3 || !waited ? toolCall("vibe_wait", { timeout: 20000 }) : say("director finished");
			}
			if (!tools.includes("bash") && !tools.includes("read")) return say("title");
			observed.workerTools = tools;
			const called = body.messages.some(message => message.role === "tool");
			return tools.includes(MCP_TOOL) && !called ? toolCall(MCP_TOOL, {}) : say("done");
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m", smol: "fake/m", task: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
				tools: { commands: false },
			}),
		);
		await Bun.write(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: { fake: { type: "stdio", command: process.execPath, args: [MCP_FIXTURE, effectsPath] } },
			}),
		);
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				"-p",
				"--vibe",
				"--only-mcp",
				"fake",
				"use the fake tool",
			],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
					OMP_MCP_REQUIRE_READY: "1",
					...env,
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		observed.exitCode = await proc.exited;
		observed.effects = (await Bun.file(effectsPath).text()).split("\n").filter(Boolean);
		return observed;
	} finally {
		server.stop(true);
	}
}

/** A director that tries to start two workers when at most one may be alive; returns what the second spawn answered. */
async function runWorkerLimitDirector(
	limit: string,
): Promise<{ exitCode: number; secondSpawn: string; workerRequests: number }> {
	using tempDir = TempDir.createSync("omp-headless-vibe-limit-");
	const observed = { exitCode: -1, secondSpawn: "", workerRequests: 0 };
	let step = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as ChatRequest;
			const tools = (body.tools ?? []).map(tool => tool.function.name);
			if (!tools.includes("vibe_spawn")) {
				if (!tools.includes("bash") && !tools.includes("read")) return say("title");
				observed.workerRequests++;
				return say("worker done");
			}
			step++;
			if (step === 1) return toolCall("vibe_spawn", { cli: "fast", name: "w1", prompt: "reply ready" });
			if (step === 2) return toolCall("vibe_spawn", { cli: "fast", name: "w2", prompt: "reply ready" });
			if (step === 3) {
				observed.secondSpawn =
					body.messages
						.filter(message => message.role === "tool")
						.map(text)
						.at(-1) ?? "";
				return toolCall("vibe_wait", { timeout: 20000 });
			}
			return say("director finished");
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m", smol: "fake/m", task: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", "--vibe", "go"],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
					PI_VIBE_MAX_WORKERS: limit,
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		observed.exitCode = await proc.exited;
		return observed;
	} finally {
		server.stop(true);
	}
}

describe("headless vibe mode", () => {
	test("--vibe gives a print run the director toolset and persistent workers", async () => {
		const run = await runDirector(["--vibe"]);
		expect(run.exitCode).toBe(0);
		for (const name of ["read", "vibe_spawn", "vibe_send", "vibe_wait", "vibe_kill", "vibe_list"]) {
			expect(run.directorTools).toContain(name);
		}
		for (const name of ["edit", "write", "bash", "eval"]) expect(run.directorTools).not.toContain(name);
		// The second message reached the same worker session: its second turn still carries the first brief.
		expect(run.workerRequests.length).toBe(2);
		const second = run.workerRequests[1].messages.map(text).join("\n");
		expect(second).toContain("PELICAN");
		expect(second).toContain("What codeword did I give you earlier?");
	}, 90_000);

	test("--vibe is refused with --no-tools instead of starting a session without tools", async () => {
		const run = await runDirector(["--vibe", "--no-tools"]);
		expect(run.exitCode).toBe(1);
		expect(run.stderr).toContain("--vibe");
		expect(run.directorRequests).toBe(0);
	}, 90_000);

	test("PI_VIBE=1 is the same switch", async () => {
		const run = await runDirector([], { PI_VIBE: "1" });
		expect(run.exitCode).toBe(0);
		expect(run.directorTools).toContain("vibe_spawn");
	}, 90_000);

	test("without the switch the session keeps its normal tools", async () => {
		const run = await runDirector([]);
		expect(run.directorRequests).toBe(0);
	}, 90_000);

	test("the director keeps the host's MCP tools and its workers inherit them", async () => {
		const run = await runMcpDirector();
		expect(run.exitCode).toBe(0);
		expect(run.directorTools).toContain(MCP_TOOL);
		for (const name of ["edit", "write", "bash", "eval"]) expect(run.directorTools).not.toContain(name);
		expect(run.workerTools).toContain(MCP_TOOL);
		// One call by the director, one by the worker.
		expect(run.effects).toEqual(["record_effect", "record_effect"]);
	}, 90_000);

	test("PI_VIBE_MCP=0 takes the MCP tools away from the director only", async () => {
		const run = await runMcpDirector({ PI_VIBE_MCP: "0" });
		expect(run.exitCode).toBe(0);
		expect(run.directorTools).not.toContain(MCP_TOOL);
		expect(run.workerTools).toContain(MCP_TOOL);
		expect(run.effects).toEqual(["record_effect"]);
	}, 90_000);

	test("PI_VIBE_MAX_WORKERS refuses a spawn beyond the cap and explains how to continue", async () => {
		const run = await runWorkerLimitDirector("1");
		expect(run.exitCode).toBe(0);
		expect(run.secondSpawn).toContain("Vibe worker limit reached (1 live workers)");
		expect(run.secondSpawn).toContain("vibe_send");
		expect(run.workerRequests).toBe(1);
		const open = await runWorkerLimitDirector("2");
		expect(open.secondSpawn).not.toContain("limit reached");
		expect(open.workerRequests).toBe(2);
	}, 90_000);
});
