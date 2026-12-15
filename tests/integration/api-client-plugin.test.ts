/**
 * The `apiClient()` helix plugin, in the suite-hook shape: the plugin puts a
 * CLIENT on the test context and the SERVER is started by a suite hook
 * (`testUtils.httpServer().start()`), so a suite that does not declare the hook
 * never starts one. Exercised against a trivial Node server via a mock
 * PluginApi (no helix runtime needed).
 */

import http from "node:http";
import type { RunnerHook, TestInstance } from "@c9up/helix";
import { Emitter, Runner, TestContext } from "@c9up/helix";
import { TestClient } from "@c9up/ream/testing";
import { createTestUtils } from "@c9up/ream/testing/utils";
import { describe, expect, it, vi } from "vitest";
import { apiClient, type ClientHost, testClient } from "../../src/index.js";

function makeServer() {
	const server = http.createServer((req, res) => {
		if (req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		} else {
			res.writeHead(404);
			res.end("nope");
		}
	});
	const boot = (port: number) =>
		new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
			server.listen(port, () => {
				const addr = server.address();
				const actualPort = typeof addr === "object" && addr ? addr.port : port;
				resolve({
					port: actualPort,
					close: () => new Promise<void>((r) => server.close(() => r())),
				});
			});
		});
	return { boot };
}

/**
 * A test context to hand the plugin's getter.
 *
 * The getter ignores it, but helix types it as a real `TestContext`, so the
 * mock builds one rather than reaching for a cast — which is also what keeps
 * this file honest when helix's context gains a member.
 */
function makeContext(): TestContext {
	const test: TestInstance = {
		title: "mock",
		fullName: "mock",
		options: {
			title: "mock",
			timeout: 0,
			retries: 0,
			tags: [],
			isTodo: false,
			isFailing: false,
			meta: {},
		},
		isPinned: false,
		resetTimeout() {},
		cleanup() {},
	};
	return new TestContext(test);
}

/** The runner helix hands a `cleanup` hook. The plugin ignores it. */
const runner = () => new Runner(new Emitter());

/** A mock `PluginApi` that captures what the plugin registers. */
function makeApi() {
	let read: ((ctx: TestContext) => unknown) | undefined;
	const teardowns: RunnerHook[] = [];
	// Typed as the slice the plugin asks for, so a drift in helix's `PluginApi`
	// is a compile error here rather than a mock that silently stops matching.
	const api: ClientHost = {
		context: {
			macro() {},
			getter(name: string, fn: (ctx: TestContext) => unknown) {
				if (name === "client") read = fn;
			},
		},
		cleanup(fn: RunnerHook) {
			teardowns.push(fn);
		},
	};
	return {
		api,
		teardowns,
		/** What a test body would get from `ctx.client`. */
		client: (): TestClient => {
			if (!read) throw new Error("no `client` getter was registered");
			const value = read(makeContext());
			if (!(value instanceof TestClient)) {
				throw new Error("the `client` getter did not return a TestClient");
			}
			return value;
		},
	};
}

describe("helix plugin > apiClient({ testUtils }) — the suite-hook shape", () => {
	it("starts nothing itself; the suite hook owns the server", async () => {
		const { boot } = makeServer();
		const testUtils = createTestUtils(boot);
		const { api, client, teardowns } = makeApi();

		await apiClient({ testUtils })(api);

		// The plugin has run and no server exists — that is the point of the
		// shape: a unit suite declares no hook and pays nothing.
		expect(testUtils.client()).toBeUndefined();
		expect(() => client()).toThrowError(
			expect.objectContaining({
				code: "E_HELIX_PLUGIN_REAM_SERVER_NOT_STARTED",
			}),
		);

		// The suite's setup hook starts it, and hands back its own teardown.
		const stop = await testUtils.httpServer().start();

		await client().get("/health").assertOk().assertBody({ ok: true });
		await client().get("/missing").assertNotFound();

		// A plain await (no assertion) still resolves to the rich response.
		const res = await client().get("/health");
		expect(res.status()).toBe(200);
		expect(res.json()).toEqual({ ok: true });
		expect(res.header("content-type")).toContain("application/json");

		// `client.request(url, method)` — URL first, method second, GET default.
		await client().request("/health").assertOk();
		await client().request("/missing", "GET").assertNotFound();

		// The plugin registered a teardown, but the SERVER belongs to the hook.
		expect(teardowns).toHaveLength(1);
		await teardowns[0]?.(runner());
		await stop();
	});

	it("names the missing hook rather than failing on a dead connection", async () => {
		const { boot } = makeServer();
		const { api, client } = makeApi();
		await apiClient({ testUtils: createTestUtils(boot) })(api);

		// The message has to say what to add: "connection refused" from a request
		// is the least useful way to learn a hook is missing.
		expect(() => client()).toThrowError(
			/suite\.setup\(\(\) => testUtils\.httpServer\(\)/,
		);
	});
});

describe("helix plugin > apiClient() — one client per test", () => {
	it("gives each test context its own client over one server", async () => {
		let boots = 0;
		const { boot } = makeServer();
		const counted = (port: number) => {
			boots += 1;
			return boot(port);
		};
		const { api, client, teardowns } = makeApi();
		await apiClient({ boot: counted })(api);

		const first = client();
		const second = client();
		expect(first).not.toBe(second);
		first.withHeader("x-test", "first");
		await first.get("/health").assertOk();
		await second.get("/health").assertOk();
		// One server for both, booted by whichever asked first.
		expect(boots).toBe(1);
		expect(second.booted).toBe(true);
		expect(second.port).toBe(first.port);

		await teardowns[0]?.(runner());
		expect(first.booted).toBe(false);
	});
});

describe("helix plugin > apiClient({ boot }) — for suites that are not split", () => {
	it("starts no server until a request is made", async () => {
		let boots = 0;
		const boot = async () => {
			boots += 1;
			return { port: 4321, close: () => {} };
		};
		const { api, client } = makeApi();

		await apiClient({ boot })(api);

		// Reading the client is not issuing a request.
		expect(client().booted).toBe(false);
		expect(boots).toBe(0);
	});

	it("serves requests and closes what it started", async () => {
		const { boot } = makeServer();
		const { api, client, teardowns } = makeApi();

		await apiClient({ boot })(api);
		await client().get("/health").assertOk();
		expect(client().booted).toBe(true);

		await teardowns[0]?.(runner());
		// The plugin owns this server, so its teardown is what stops it.
		expect(client().booted).toBe(false);
	});

	it("neither boots nor closes a server at teardown when none was started", async () => {
		// The teardown must not start a server just to stop it.
		const close = vi.fn();
		const boot = vi.fn(async () => ({ port: 1, close }));
		const { api, teardowns } = makeApi();
		await apiClient({ boot })(api);

		expect(teardowns).toHaveLength(1);
		const [teardown] = teardowns;
		if (teardown === undefined) throw new Error("no teardown registered");
		await teardown(runner());

		expect(boot).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
	});
});

describe("helix plugin > apiClient() with neither", () => {
	it("refuses at plugin time instead of at the first request", async () => {
		const { api } = makeApi();
		await expect(apiClient({})(api)).rejects.toMatchObject({
			code: "E_HELIX_PLUGIN_REAM_NO_SERVER",
		});
	});
});

describe("helix plugin > testClient()", () => {
	it("hands back the client of the file's server outside a test", async () => {
		const { boot } = makeServer();
		const testUtils = createTestUtils(boot);
		const { api, client, teardowns } = makeApi();

		await apiClient({ testUtils })(api);
		const stop = await testUtils.httpServer().start();

		// Outside a test there is no test's client to hand back: it is the one
		// the server belongs to — what a fixture or a runner hook talks to. A
		// test's `ctx.client` is its own view over that same server.
		expect(testClient()).toBe(testUtils.client());
		expect(testClient()).not.toBe(client());
		expect(client().port).toBe(testClient().port);
		await testClient().get("/health").assertOk();

		await teardowns[0]?.(runner());
		// The teardown forgets it, so a later read reports the wiring gap rather
		// than handing back a client whose server is gone.
		expect(() => testClient()).toThrowError(
			expect.objectContaining({ code: "E_HELIX_PLUGIN_REAM_NO_TEST_CLIENT" }),
		);
		await stop();
	});

	it("forgets the client even when closing it fails, and reports the failure", async () => {
		const failure = new Error("close failed");
		const boot = vi.fn(async () => ({
			port: 1,
			close: async () => {
				throw failure;
			},
		}));
		const { api, teardowns } = makeApi();
		await apiClient({ boot })(api);
		await testClient().boot();

		const [teardown] = teardowns;
		if (teardown === undefined) throw new Error("no teardown registered");
		await expect(teardown(runner())).rejects.toBe(failure);
		// The run has ended: a later read reports the wiring gap rather than
		// handing back the client of a run that is over.
		expect(() => testClient()).toThrowError(
			expect.objectContaining({ code: "E_HELIX_PLUGIN_REAM_NO_TEST_CLIENT" }),
		);
	});
});
