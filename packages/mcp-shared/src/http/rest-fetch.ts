/**
 * REST HTTP fetch utility with retry, timeout, query string construction,
 * per-source rate limiting, and optional Worker-side caching.
 */

export interface RestFetchOptions {
	method?: string;
	headers?: Record<string, string>;
	body?: string | object;
	/** Per-ATTEMPT cap, in ms. Each retry gets its own fresh AbortSignal. */
	timeout?: number;
	retries?: number;
	retryOn?: number[];
	/**
	 * Wall-clock budget for ALL attempts including backoff, in ms.
	 * Defaults to `timeout`, which preserves the ceiling this function has
	 * always had in practice (see the retry-budget note on `restFetch`) while
	 * making the retries inside that ceiling actually run.
	 */
	deadlineMs?: number;
	userAgent?: string;
	/** Rate-limit policy key — requests sharing the same key are serialized */
	rateLimitKey?: string;
	/** Cache options for Worker-side caching via Cloudflare Cache API */
	cache?: CacheOptions;
	/**
	 * Explicit cross-origin redirect allowlist (e.g. `["https://cdn.example.org"]`).
	 * By default `restFetch` only follows same-origin redirects (or exact-host
	 * `http:` -> `https:` upgrades on default ports) and refuses cross-origin hops
	 * to prevent credential leaks and foreign HTML responses masquerading as data.
	 */
	allowedRedirectOrigins?: readonly string[];
}

export class RestFetchRedirectError extends Error {
	readonly status = 502;
	readonly nonRetryable = true;

	constructor(message: string) {
		super(message);
		this.name = "RestFetchRedirectError";
	}
}

export interface CacheOptions {
	/** Time-to-live in seconds (default: 300 = 5 minutes) */
	ttl?: number;
	/** If true, bypass cache and fetch fresh (but still store result) */
	bypass?: boolean;
}

/** Per-source rate-limit policy */
export interface RateLimitPolicy {
	/** Unique key for this source (e.g. "opentargets", "pubmed") */
	key: string;
	/** Minimum interval between requests in milliseconds */
	minIntervalMs: number;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];
const DEFAULT_CACHE_TTL = 300;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = new Set([
	"content-type",
	"content-length",
	"content-encoding",
	"content-language",
	"content-location",
]);
const SENSITIVE_HEADER_RE = /(?:authorization|cookie|api[-_]?key|token|secret)/i;

function isSameHostHttpsUpgrade(prev: URL, next: URL): boolean {
	return (
		prev.protocol === "http:" &&
		next.protocol === "https:" &&
		prev.hostname === next.hostname &&
		(prev.port === "" || prev.port === "80") &&
		(next.port === "" || next.port === "443")
	);
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
	const cleaned: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		if (!BODY_HEADERS.has(k.toLowerCase())) {
			cleaned[k] = v;
		}
	}
	return cleaned;
}

function filterCrossOriginHeaders(
	headers: Record<string, string>,
	keepContentType: boolean,
): Record<string, string> {
	const allowed: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		const lower = k.toLowerCase();
		if (
			lower === "accept" ||
			lower === "user-agent" ||
			(keepContentType && lower === "content-type")
		) {
			allowed[k] = v;
		}
	}
	return allowed;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
	const target = name.toLowerCase();
	return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

// ── Per-source rate limiter ──────────────────────────────────────────────

const nextSlotTime = new Map<string, number>();

/**
 * Wait until the minimum interval has elapsed for a given rate-limit key.
 * Reserves the caller's slot synchronously before awaiting so concurrent
 * callers serialize cleanly instead of collapsing into a simultaneous burst.
 */
async function waitForRateLimit(
	key: string,
	minIntervalMs: number,
): Promise<void> {
	const now = Date.now();
	const scheduled = Math.max(now, nextSlotTime.get(key) ?? 0);
	nextSlotTime.set(key, scheduled + Math.max(0, minIntervalMs));
	const delayMs = scheduled - now;
	if (delayMs > 0) {
		await new Promise((r) => setTimeout(r, delayMs));
	}
}

// ── Registered policies (servers call registerRateLimitPolicy at startup) ─

const policies = new Map<string, RateLimitPolicy>();

/**
 * Register a rate-limit policy for a source key.
 * Call at server startup for each upstream API that needs throttling.
 */
export function registerRateLimitPolicy(policy: RateLimitPolicy): void {
	policies.set(policy.key, policy);
}

/**
 * Clear all registered rate-limit policies and timestamps. For testing only.
 */
export function resetRateLimitState(): void {
	policies.clear();
	nextSlotTime.clear();
}

// ── Worker-side cache helpers ────────────────────────────────────────────

function getWorkerCache(): Cache | undefined {
	if ("caches" in globalThis) {
		const store = (globalThis as { caches: { default?: Cache } }).caches;
		return store.default;
	}
	return undefined;
}

async function getCached(url: string): Promise<Response | undefined> {
	try {
		const cache = getWorkerCache();
		if (!cache) return undefined;
		const match = await cache.match(url);
		return match ?? undefined;
	} catch {
		return undefined;
	}
}

async function putCached(
	url: string,
	response: Response,
	ttl: number,
): Promise<void> {
	try {
		const cache = getWorkerCache();
		if (!cache) return;
		const clone = new Response(response.body, response);
		clone.headers.set("Cache-Control", `public, max-age=${ttl}`);
		await cache.put(url, clone);
	} catch {
		// Cache writes are best-effort
	}
}

/**
 * Build a query string from a params object. Handles arrays, undefined values.
 */
export function buildQueryString(params: Record<string, unknown>): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) {
			for (const item of value) {
				parts.push(
					`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`,
				);
			}
		} else {
			parts.push(
				`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
			);
		}
	}
	return parts.join("&");
}

/**
 * Fetch a REST API with retries, timeout, query string construction,
 * optional per-source rate limiting, and Worker-side caching.
 *
 * Two separate budgets, deliberately:
 *   - `timeout`    caps ONE attempt. Each attempt gets its own AbortSignal.
 *   - `deadlineMs` caps the whole call — every attempt plus every backoff —
 *                  and defaults to `timeout`.
 *
 * The default keeps the wall-clock ceiling callers already observed (a single
 * hoisted 30s signal used to bound the entire loop), so fixing the per-attempt
 * signal cannot turn a persistently stalling upstream into a 4x-longer hang.
 * A caller that wants real retries against a stalling upstream lowers `timeout`
 * below `deadlineMs` — see `servers/unichem-mcp-server/src/lib/http.ts`, where
 * EBI answers healthy requests in ~1s but stalls ~1 in 3 for 31-34s.
 */
export async function restFetch(
	baseUrl: string,
	path: string,
	params?: Record<string, unknown>,
	opts?: RestFetchOptions,
): Promise<Response> {
	const {
		method = "GET",
		headers = {},
		body,
		timeout = DEFAULT_TIMEOUT,
		retries = DEFAULT_RETRIES,
		retryOn = DEFAULT_RETRY_ON,
		deadlineMs,
		userAgent = "bio-mcp-server/1.0",
		rateLimitKey,
		cache: cacheOpts,
		allowedRedirectOrigins,
	} = opts ?? {};

	const budget = deadlineMs ?? timeout;
	const allowedOrigins = new Set(
		(allowedRedirectOrigins ?? []).map((origin) => new URL(origin).origin),
	);

	let url = `${baseUrl.replace(/\/$/, "")}${path}`;
	if (params && Object.keys(params).length > 0) {
		const qs = buildQueryString(params);
		if (qs) {
			url += `${url.includes("?") ? "&" : "?"}${qs}`;
		}
	}

	// ── Cache lookup (GET-only, when cache options provided) ──────────
	// Never share URL-only Worker cache entries when caller passes auth/API-key headers
	// or a caller-specific redirect allowlist.
	const hasSensitiveHeader = Object.keys(headers).some((k) =>
		SENSITIVE_HEADER_RE.test(k),
	);
	const useCache =
		Boolean(cacheOpts) &&
		method.toUpperCase() === "GET" &&
		!cacheOpts?.bypass &&
		!hasSensitiveHeader &&
		allowedOrigins.size === 0;
	if (useCache) {
		const cached = await getCached(url);
		if (cached) return cached;
	}

	// ── Rate limiting ────────────────────────────────────────────────
	if (rateLimitKey) {
		const policy = policies.get(rateLimitKey);
		if (policy) {
			await waitForRateLimit(policy.key, policy.minIntervalMs);
		}
	}

	const fetchHeaders: Record<string, string> = {
		Accept: "application/json",
		"User-Agent": userAgent,
		...headers,
	};

	let serializedBody: string | undefined;
	if (body) {
		if (typeof body === "string") {
			serializedBody = body;
		} else {
			serializedBody = JSON.stringify(body);
			if (!hasHeaderCaseInsensitive(fetchHeaders, "content-type")) {
				fetchHeaders["Content-Type"] = "application/json";
			}
		}
	}

	let lastError: Error | undefined;

	// Wall-clock budget across every attempt and every backoff. `Date.now()` in
	// a Worker only advances across I/O, which is exactly where this is read.
	const deadlineAt = Date.now() + budget;
	const msLeft = () => deadlineAt - Date.now();

	for (let attempt = 0; attempt <= retries; attempt++) {
		const remaining = msLeft();
		if (remaining <= 0) break;

		try {
			// A FRESH signal per attempt shared across all redirect hops within that attempt.
			// Hoisting this out of the retry loop (as this function did until 2026-08-28)
			// makes retries dead code after attempt 1 stalls.
			const attemptSignal = AbortSignal.timeout(
				Math.max(1, Math.min(timeout, remaining)),
			);
			let currentUrl = url;
			let currentMethod = method.toUpperCase();
			let currentHeaders: Record<string, string> = { ...fetchHeaders };
			let currentBody = serializedBody;
			let crossedOrigin = false;
			let response: Response;

			for (let redirects = 0; ; redirects++) {
				const hopInit: RequestInit = {
					method: currentMethod,
					headers: currentHeaders,
					redirect: "manual",
					signal: attemptSignal,
				};
				if (currentBody !== undefined) {
					hopInit.body = currentBody;
				}
				response = await fetch(currentUrl, hopInit);

				if (!REDIRECT_STATUSES.has(response.status)) {
					break;
				}

				await response.body?.cancel().catch(() => undefined);
				const prevUrl = new URL(currentUrl);
				if (redirects >= MAX_REDIRECTS) {
					throw new RestFetchRedirectError(
						`Too many redirects (>${MAX_REDIRECTS}) from ${prevUrl.origin}`,
					);
				}

				const location = response.headers.get("Location") ?? response.headers.get("location");
				if (!location || !location.trim()) {
					throw new RestFetchRedirectError(
						`Redirect HTTP ${response.status} missing Location header from ${prevUrl.origin}`,
					);
				}

				let nextUrl: URL;
				try {
					nextUrl = new URL(location, prevUrl);
				} catch {
					throw new RestFetchRedirectError(
						`Invalid redirect Location header from ${prevUrl.origin}`,
					);
				}

				if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
					throw new RestFetchRedirectError(
						`Refused redirect to unsupported protocol ${nextUrl.protocol} from ${prevUrl.origin}`,
					);
				}
				if (nextUrl.username || nextUrl.password) {
					throw new RestFetchRedirectError(
						`Refused redirect containing URL credentials from ${prevUrl.origin}`,
					);
				}
				if (prevUrl.protocol === "https:" && nextUrl.protocol === "http:") {
					throw new RestFetchRedirectError(
						`Refused HTTPS-to-HTTP redirect downgrade from ${prevUrl.origin} to ${nextUrl.origin}`,
					);
				}

				const sameOrigin = nextUrl.origin === prevUrl.origin;
				const safeUpgrade = isSameHostHttpsUpgrade(prevUrl, nextUrl);
				const explicitlyAllowed = allowedOrigins.has(nextUrl.origin);
				if (!sameOrigin && !safeUpgrade && !explicitlyAllowed) {
					throw new RestFetchRedirectError(
						`Refused cross-origin redirect from ${prevUrl.origin} to ${nextUrl.origin}`,
					);
				}

				const convertToGet =
					(response.status === 303 &&
						currentMethod !== "GET" &&
						currentMethod !== "HEAD") ||
					((response.status === 301 || response.status === 302) &&
						currentMethod === "POST");

				if (convertToGet) {
					currentMethod = "GET";
					currentBody = undefined;
					currentHeaders = stripBodyHeaders(currentHeaders);
				}

				if (!sameOrigin && !safeUpgrade) {
					crossedOrigin = true;
				}
				if (crossedOrigin) {
					currentHeaders = filterCrossOriginHeaders(
						currentHeaders,
						currentBody !== undefined,
					);
				}

				currentUrl = nextUrl.toString();
			}

			if (retryOn.includes(response.status) && attempt < retries) {
				// Exponential backoff
				const delay = Math.min(1000 * 2 ** attempt, 10_000);
				// Parse Retry-After header if present
				const retryAfter = response.headers.get("Retry-After");
				const waitMs = retryAfter
					? Math.min(Number(retryAfter) * 1000 || delay, 30_000)
					: delay;
				// Only sleep if a further attempt still fits in the budget;
				// otherwise hand the caller the upstream's real response rather
				// than burning what is left of the deadline on a nap.
				if (waitMs < msLeft()) {
					await response.body?.cancel().catch(() => undefined);
					await new Promise((r) => setTimeout(r, waitMs));
					continue;
				}
				return response;
			}

			// ── Cache store (only on 2xx GET responses) ──────────────
			if (useCache && cacheOpts && response.ok) {
				const ttl = cacheOpts.ttl ?? DEFAULT_CACHE_TTL;
				await putCached(url, response.clone(), ttl);
			}

			return response;
		} catch (err) {
			if (err instanceof RestFetchRedirectError) {
				throw err;
			}
			lastError = err instanceof Error ? err : new Error(String(err));
			if (attempt < retries) {
				const delay = Math.min(1000 * 2 ** attempt, 10_000);
				if (delay >= msLeft()) break;
				await new Promise((r) => setTimeout(r, delay));
			}
		}
	}

	throw (
		lastError ?? new Error(`restFetch failed after ${retries + 1} attempts`)
	);
}
