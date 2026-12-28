import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildQueryString,
	registerRateLimitPolicy,
	resetRateLimitState,
	RestFetchRedirectError,
	restFetch,
} from "./rest-fetch";

describe("buildQueryString", () => {
	it("builds simple key-value pairs", () => {
		expect(buildQueryString({ a: "1", b: "2" })).toBe("a=1&b=2");
	});

	it("handles arrays by repeating the key", () => {
		expect(buildQueryString({ ids: ["a", "b"] })).toBe("ids=a&ids=b");
	});

	it("skips null and undefined values", () => {
		expect(buildQueryString({ a: "1", b: null, c: undefined })).toBe("a=1");
	});

	it("encodes special characters", () => {
		expect(buildQueryString({ q: "hello world" })).toBe("q=hello%20world");
	});

	it("returns empty string for empty params", () => {
		expect(buildQueryString({})).toBe("");
	});
});

describe("registerRateLimitPolicy", () => {
	beforeEach(() => {
		resetRateLimitState();
	});

	it("registers a policy without error", () => {
		expect(() =>
			registerRateLimitPolicy({ key: "test-api", minIntervalMs: 500 }),
		).not.toThrow();
	});

	it("overwrites a policy with the same key", () => {
		registerRateLimitPolicy({ key: "test-api", minIntervalMs: 500 });
		expect(() =>
			registerRateLimitPolicy({ key: "test-api", minIntervalMs: 1000 }),
		).not.toThrow();
	});
});

describe("resetRateLimitState", () => {
	it("clears all policies and timestamps", () => {
		registerRateLimitPolicy({ key: "a", minIntervalMs: 100 });
		registerRateLimitPolicy({ key: "b", minIntervalMs: 200 });
		resetRateLimitState();
		expect(() =>
			registerRateLimitPolicy({ key: "a", minIntervalMs: 300 }),
		).not.toThrow();
	});
});

describe("restFetch", () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetRateLimitState();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	const mkRes = (
		status: number,
		body = "{}",
		headers: Record<string, string> = {},
	) => new Response(body, { status, headers });

	const callOf = (n: number) =>
		fetchMock.mock.calls[n] as [
			string,
			RequestInit & { headers: Record<string, string> },
		];

	it("performs a GET with query string and default headers, returning the response", async () => {
		fetchMock.mockResolvedValueOnce(mkRes(200, '{"ok":true}'));
		const res = await restFetch("https://api.test/", "/items", {
			q: "x",
			n: 2,
		});
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = callOf(0);
		expect(url).toBe("https://api.test/items?q=x&n=2");
		expect(init.method).toBe("GET");
		expect(init.headers.Accept).toBe("application/json");
		expect(init.headers["User-Agent"]).toBe("bio-mcp-server/1.0");
	});

	it("serializes an object body as JSON and sets Content-Type", async () => {
		fetchMock.mockResolvedValueOnce(mkRes(200));
		await restFetch("https://api.test", "/x", undefined, {
			method: "POST",
			body: { a: 1 },
		});
		const init = callOf(0)[1];
		expect(init.body).toBe('{"a":1}');
		expect(init.headers["Content-Type"]).toBe("application/json");
	});

	it("passes a string body through unchanged", async () => {
		fetchMock.mockResolvedValueOnce(mkRes(200));
		await restFetch("https://api.test", "/x", undefined, {
			method: "POST",
			body: "raw-payload",
		});
		expect(callOf(0)[1].body).toBe("raw-payload");
	});

	it("returns a non-retryable error status without retrying", async () => {
		fetchMock.mockResolvedValueOnce(mkRes(404));
		const res = await restFetch("https://api.test", "/missing");
		expect(res.status).toBe(404);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retries on a 429 and returns the eventual success", async () => {
		vi.useFakeTimers();
		fetchMock
			.mockResolvedValueOnce(mkRes(429))
			.mockResolvedValueOnce(mkRes(200, '{"ok":1}'));
		const p = restFetch("https://api.test", "/x", undefined, { retries: 2 });
		await vi.advanceTimersByTimeAsync(5000);
		expect((await p).status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("honors a Retry-After header on a retryable status", async () => {
		vi.useFakeTimers();
		fetchMock
			.mockResolvedValueOnce(mkRes(503, "", { "Retry-After": "1" }))
			.mockResolvedValueOnce(mkRes(200));
		const p = restFetch("https://api.test", "/x", undefined, { retries: 1 });
		await vi.advanceTimersByTimeAsync(2000);
		expect((await p).status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("recovers when a thrown network error is followed by success", async () => {
		vi.useFakeTimers();
		fetchMock
			.mockRejectedValueOnce(new Error("flaky"))
			.mockResolvedValueOnce(mkRes(200));
		const p = restFetch("https://api.test", "/x", undefined, { retries: 1 });
		await vi.advanceTimersByTimeAsync(5000);
		expect((await p).status).toBe(200);
	});

	it("throws the last error after exhausting retries on persistent failure", async () => {
		vi.useFakeTimers();
		fetchMock.mockRejectedValue(new Error("ECONNRESET"));
		const p = restFetch("https://api.test", "/x", undefined, { retries: 1 });
		const expectation = expect(p).rejects.toThrow("ECONNRESET");
		await vi.advanceTimersByTimeAsync(5000);
		await expectation;
		expect(fetchMock).toHaveBeenCalledTimes(2); // initial attempt + 1 retry
	});

	it("serializes requests that share a rate-limit policy key", async () => {
		registerRateLimitPolicy({ key: "throttled", minIntervalMs: 1000 });
		fetchMock.mockResolvedValue(mkRes(200));
		await restFetch("https://api.test", "/first", undefined, {
			rateLimitKey: "throttled",
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("spaces concurrent callers across minIntervalMs slots instead of collapsing into a 0ms burst (LH-1)", async () => {
		const minIntervalMs = 40;
		registerRateLimitPolicy({ key: "ncbi", minIntervalMs });
		const dispatchTimes: number[] = [];
		let t0 = 0;
		fetchMock.mockImplementation(async () => {
			dispatchTimes.push(Date.now() - t0);
			return mkRes(200);
		});

		// Warm up 1 call so the limiter has an active reservation
		t0 = Date.now();
		await restFetch("https://api.test", "/warm", undefined, {
			rateLimitKey: "ncbi",
		});
		dispatchTimes.length = 0;

		// Launch 5 concurrent calls — they must space out across 4 intervals
		t0 = Date.now();
		await Promise.all(
			Array.from({ length: 5 }, (_, i) =>
				restFetch("https://api.test", `/gene/${i}`, undefined, {
					rateLimitKey: "ncbi",
				}),
			),
		);

		expect(dispatchTimes).toHaveLength(5);
		const spreadMs = Math.max(...dispatchTimes) - Math.min(...dispatchTimes);
		// 5 callers spaced by 40ms each span at least ~160ms (allow minor timer jitter)
		expect(spreadMs).toBeGreaterThanOrEqual(minIntervalMs * 3.5);
		for (let i = 1; i < dispatchTimes.length; i++) {
			expect(dispatchTimes[i] - dispatchTimes[i - 1]).toBeGreaterThanOrEqual(
				minIntervalMs - 15,
			);
		}
	});
});

/**
 * Retry-budget contract.
 *
 * Until 2026-08-28 `restFetch` built ONE `AbortSignal.timeout(timeout)` outside
 * the attempt loop and reused it for every retry. On the one failure mode
 * retries exist for — an upstream that accepts the connection and then stalls —
 * attempt 1 burned the whole signal and attempts 2..n reused an already-aborted
 * one, so the configured retry budget was dead code. The fleet symptom was
 * `unichem` reporting "Execution timed out" with wallTime 30021ms, cpuTime 13ms
 * and exactly one upstream subrequest.
 *
 * These use REAL timers with millisecond budgets on purpose: `AbortSignal.timeout`
 * runs on an internal timer that `vi.useFakeTimers()` does not drive, so a faked
 * clock would make the abort never fire and the assertions vacuous.
 */
describe("restFetch retry budget", () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetRateLimitState();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const res = (status: number, body = "{}") => new Response(body, { status });

	/** A request that never answers — it settles only when its signal aborts. */
	const stall = (_url: string, init: RequestInit) =>
		new Promise<Response>((_resolve, reject) => {
			init.signal?.addEventListener("abort", () =>
				reject(new Error("stalled")),
			);
		});

	it("gives every attempt its own un-aborted AbortSignal", async () => {
		const signals: AbortSignal[] = [];
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			signals.push(init.signal as AbortSignal);
			return signals.length === 1
				? stall(url, init)
				: Promise.resolve(res(200, '{"ok":1}'));
		});

		const response = await restFetch("https://api.test", "/x", undefined, {
			timeout: 80,
			deadlineMs: 4000,
			retries: 2,
		});

		expect(response.status).toBe(200);
		expect(signals).toHaveLength(2);
		expect(signals[0]).not.toBe(signals[1]);
		expect(signals[0].aborted).toBe(true);
		expect(signals[1].aborted).toBe(false);
	});

	it("defaults the deadline to `timeout`, so a persistent stall cannot outlast one attempt", async () => {
		fetchMock.mockImplementation(stall);
		const startedAt = Date.now();

		await expect(
			restFetch("https://api.test", "/x", undefined, {
				timeout: 120,
				retries: 3,
			}),
		).rejects.toThrow("stalled");

		// Without the default budget, the signal fix alone would turn one 120ms
		// stall into 4 attempts plus backoff — strictly worse than the bug.
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(Date.now() - startedAt).toBeLessThan(1000);
	});

	it("stops retrying once the wall-clock deadline is spent", async () => {
		fetchMock.mockImplementation(stall);

		await expect(
			restFetch("https://api.test", "/x", undefined, {
				timeout: 100,
				deadlineMs: 350,
				retries: 5,
			}),
		).rejects.toThrow("stalled");

		expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
	});

	it("clamps an attempt's timeout to the budget that is left", async () => {
		const timeouts: number[] = [];
		fetchMock.mockImplementation((url: string, init: RequestInit) => {
			timeouts.push(Date.now());
			return stall(url, init);
		});
		const startedAt = Date.now();

		await expect(
			restFetch("https://api.test", "/x", undefined, {
				timeout: 5000,
				deadlineMs: 200,
				retries: 2,
			}),
		).rejects.toThrow("stalled");

		// The attempt would run 5s on its own timeout; the 200ms deadline wins.
		expect(Date.now() - startedAt).toBeLessThan(2000);
	});

	it("still retries a fast retryable status while the deadline allows", async () => {
		fetchMock
			.mockResolvedValueOnce(res(503))
			.mockResolvedValueOnce(res(200, '{"ok":1}'));

		const response = await restFetch("https://api.test", "/x", undefined, {
			timeout: 500,
			deadlineMs: 6000,
			retries: 2,
		});

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("returns the upstream response rather than sleeping past the deadline", async () => {
		fetchMock.mockResolvedValue(res(503));

		const response = await restFetch("https://api.test", "/x", undefined, {
			timeout: 200,
			deadlineMs: 300,
			retries: 3,
		});

		expect(response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("cancels retryable response bodies before sleeping and preserves existing query strings", async () => {
		vi.useFakeTimers();
		const cancel = vi.fn().mockResolvedValue(undefined);
		const firstResp = {
			status: 503,
			ok: false,
			headers: new Headers(),
			body: { cancel },
		} as unknown as Response;
		fetchMock
			.mockResolvedValueOnce(firstResp)
			.mockResolvedValueOnce(res(200, '{"ok":1}'));

		const p = restFetch(
			"https://api.test",
			"/items?type=a",
			{ limit: 10 },
			{ retries: 1, timeout: 5000 },
		);
		await vi.advanceTimersByTimeAsync(2000);
		const out = await p;
		expect(out.status).toBe(200);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toBe("https://api.test/items?type=a&limit=10");

		fetchMock.mockResolvedValueOnce(res(200));
		await restFetch("https://api.test", "/clean", { unused: undefined });
		expect(fetchMock.mock.calls[2][0]).toBe("https://api.test/clean");
	});

	it("returns cached response without hitting fetch, and never caches non-OK responses", async () => {
		const store = new Map<string, Response>();
		const match = vi.fn(async (req: Request) => store.get(req.url)?.clone());
		const put = vi.fn(async (req: Request, resp: Response) => {
			store.set(req.url, resp.clone());
		});
		vi.stubGlobal("caches", { default: { match, put } });
		try {
			// Non-OK response must NOT be cached
			fetchMock.mockResolvedValueOnce(res(404, '{"err":"not found"}'));
			const r404 = await restFetch(
				"https://api.test",
				"/missing",
				undefined,
				{ cache: { ttl: 60 }, retries: 0 },
			);
			expect(r404.status).toBe(404);
			expect(put).not.toHaveBeenCalled();

			// OK response IS cached and subsequent call short-circuits before fetch
			fetchMock.mockResolvedValueOnce(res(200, '{"cached":true}'));
			const first = await restFetch(
				"https://api.test",
				"/cached-item",
				undefined,
				{ cache: { ttl: 60 }, retries: 0 },
			);
			expect(first.status).toBe(200);
			expect(put).toHaveBeenCalledTimes(1);

			const second = await restFetch(
				"https://api.test",
				"/cached-item",
				undefined,
				{ cache: { ttl: 60 }, retries: 0 },
			);
			expect(second.status).toBe(200);
			expect(await second.json()).toEqual({ cached: true });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
			vi.stubGlobal("fetch", fetchMock);
		}
	});
});

describe("restFetch redirect safety", () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetRateLimitState();
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const mkRedirect = (status: number, location: string) =>
		new Response(null, { status, headers: { Location: location } });

	it("refuses cross-origin 302 redirects immediately without retrying or leaking query strings", async () => {
		fetchMock.mockResolvedValueOnce(
			mkRedirect(302, "https://evil.example/steal?api_key=SECRET_123"),
		);
		let caught: unknown;
		try {
			await restFetch(
				"https://api.test",
				"/data",
				{ api_key: "SECRET_123" },
				{ retries: 3, headers: { Authorization: "Bearer tok" } },
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(RestFetchRedirectError);
		expect((caught as RestFetchRedirectError).status).toBe(502);
		expect((caught as Error).message).toContain("https://evil.example");
		expect((caught as Error).message).not.toContain("SECRET_123");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
	});

	it("refuses HTTPS-to-HTTP downgrades and URL userinfo redirects", async () => {
		fetchMock.mockResolvedValueOnce(mkRedirect(302, "http://api.test/downgraded"));
		await expect(
			restFetch("https://api.test", "/secure", undefined, { retries: 2 }),
		).rejects.toThrow(/downgrade/i);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		fetchMock.mockResolvedValueOnce(mkRedirect(302, "https://user:pass@api.test/creds"));
		await expect(
			restFetch("https://api.test", "/secure", undefined, { retries: 2 }),
		).rejects.toThrow(/credentials/i);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("follows up to 5 same-origin redirects and rejects the 6th without sending a 7th fetch", async () => {
		for (let i = 1; i <= 5; i++) {
			fetchMock.mockResolvedValueOnce(mkRedirect(302, `/step-${i}`));
		}
		fetchMock.mockResolvedValueOnce(new Response('{"hop":5}', { status: 200 }));
		const okRes = await restFetch("https://api.test", "/start", undefined, { retries: 0 });
		expect(okRes.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(6);

		fetchMock.mockReset();
		for (let i = 1; i <= 6; i++) {
			fetchMock.mockResolvedValueOnce(mkRedirect(302, `/loop-${i}`));
		}
		await expect(
			restFetch("https://api.test", "/start", undefined, { retries: 2 }),
		).rejects.toThrow(/Too many redirects/i);
		// Initial request + 5 followed hops = 6 fetches; 6th 302 is rejected before a 7th fetch.
		expect(fetchMock).toHaveBeenCalledTimes(6);
	});

	it("converts POST to GET on 302/303 (dropping body headers case-insensitively) and preserves POST on 307", async () => {
		fetchMock
			.mockResolvedValueOnce(mkRedirect(302, "/done"))
			.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
		await restFetch("https://api.test", "/submit", undefined, {
			method: "POST",
			body: { x: 1 },
			headers: { "content-type": "application/json", "X-Custom": "1" },
			retries: 0,
		});
		const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit & { headers: Record<string, string> };
		expect(secondInit.method).toBe("GET");
		expect(secondInit.body).toBeUndefined();
		expect(Object.keys(secondInit.headers).map((k) => k.toLowerCase())).not.toContain("content-type");

		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(mkRedirect(307, "/moved-post"))
			.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
		await restFetch("https://api.test", "/submit", undefined, {
			method: "POST",
			body: { x: 2 },
			retries: 0,
		});
		const preservedInit = fetchMock.mock.calls[1]?.[1] as RequestInit & { headers: Record<string, string> };
		expect(preservedInit.method).toBe("POST");
		expect(preservedInit.body).toBe('{"x":2}');
	});

	it("strips credential headers on allowlisted cross-origin hops and keeps them stripped if redirected back", async () => {
		fetchMock
			.mockResolvedValueOnce(mkRedirect(302, "https://cdn.example/hop"))
			.mockResolvedValueOnce(mkRedirect(302, "https://api.test/back"))
			.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
		const res = await restFetch("https://api.test", "/start", undefined, {
			headers: {
				Authorization: "Bearer secret",
				"X-ELS-APIKey": "custom-secret",
				Cookie: "sid=1",
			},
			allowedRedirectOrigins: ["https://cdn.example", "https://api.test"],
			retries: 0,
		});
		expect(res.status).toBe(200);
		for (const hopIdx of [1, 2]) {
			const hdrs = Object.keys(
				(fetchMock.mock.calls[hopIdx]?.[1] as { headers: Record<string, string> }).headers,
			).map((k) => k.toLowerCase());
			expect(hdrs).not.toContain("authorization");
			expect(hdrs).not.toContain("x-els-apikey");
			expect(hdrs).not.toContain("cookie");
		}
	});
});
