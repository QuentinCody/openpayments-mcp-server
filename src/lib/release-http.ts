import { expandDkanParams } from "./http";
const ROOT = "https://openpaymentsdata.cms.gov";

/**
 * Honest, descriptive programmatic User-Agent per CMS Open Payments policy
 * ("If you're accessing the site programmatically, please use a descriptive
 * User-Agent in your request" — https://openpaymentsdata.cms.gov/about/acceptable-use).
 */
export const OPENPAYMENTS_USER_AGENT =
	"bio-mcp-openpayments/1.0 (+https://github.com/quentincody/mcp-client-bio; contact: support@bio-mcp.dev)";

export const UPSTREAM_WAF_BLOCKED_CODE = "UPSTREAM_WAF_BLOCKED";

export const WAF_OPERATOR_GUIDANCE =
	"CMS Open Payments (Akamai WAF) rejected this request with HTTP 403. " +
	"This server sends a descriptive programmatic User-Agent header per CMS policy; " +
	"if Cloudflare Worker egress IPs remain blocked by CMS Akamai WAF, run this MCP server " +
	"from local/non-Cloudflare egress or route requests through an operator-owned authorized proxy, " +
	"or download the public datasets directly from https://openpaymentsdata.cms.gov.";

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 2_000;

function requestError(message: string, status: number, data?: unknown) {
	return Object.assign(new Error(message), {
		status,
		data: data ?? { error: { code: "OPENPAYMENTS_REQUEST_ERROR", message, status } },
	});
}

export function fail(message: string, status = 400, data?: unknown): never {
	throw requestError(message, status, data);
}

export function urlFor(path: string, params: Record<string, unknown>): URL {
	const url = new URL(`/api/1${path}`, ROOT);
	if (url.origin !== ROOT || url.username || url.password || url.hash) {
		fail("Unsupported Open Payments URL");
	}
	for (const [key, value] of Object.entries(expandDkanParams(params) ?? {})) {
		if (value === undefined) continue;
		if (
			!["string", "number", "boolean"].includes(typeof value) ||
			String(value).length > 16000 ||
			key.length > 200 ||
			(typeof value === "number" && !Number.isFinite(value))
		) {
			fail("Unsupported query value");
		}
		url.searchParams.set(key, String(value));
	}
	return url;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal.aborted) {
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function parseRetryAfterMs(header: string | null, fallbackMs: number): number {
	if (!header) return fallbackMs;
	const seconds = Number(header);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
	}
	return fallbackMs;
}

async function readBodyText(response: Response, maxBytes: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		if (!response.ok) return "";
		fail("Empty Open Payments response", 502);
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	const chunks: string[] = [];
	let bytes = 0;
	try {
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > maxBytes) {
				fail("Open Payments response exceeds byte limit; narrow the request", 502);
			}
			chunks.push(decoder.decode(part.value, { stream: true }));
		}
		chunks.push(decoder.decode());
		return chunks.join("");
	} finally {
		void reader.cancel().catch(() => {}); // Best-effort cleanup after the read.
		reader.releaseLock();
	}
}

async function bodyJson(response: Response, sourceUrl: string, maxBytes: number): Promise<unknown> {
	const text = await readBodyText(response, maxBytes);
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		data = text;
	}
	if (!response.ok || !data || typeof data !== "object" || "error" in data || "errors" in data) {
		const responseEvidence = {
			source_url: sourceUrl,
			upstream_status: response.status,
			observed_at: new Date().toISOString(),
			response_sha256: await hash(data),
			complete: false,
			hash_scope:
				"Complete parsed native error body, or complete text when not JSON; recursively sorted object keys",
		};
		if (response.status === 403) {
			fail(
				`UPSTREAM_WAF_BLOCKED (HTTP 403): CMS Open Payments Akamai WAF blocked ${sourceUrl}. ${WAF_OPERATOR_GUIDANCE}`,
				403,
				{
					error_code: UPSTREAM_WAF_BLOCKED_CODE,
					upstream_status: 403,
					source_url: sourceUrl,
					operator_guidance: WAF_OPERATOR_GUIDANCE,
					native_error: data,
					response_evidence: responseEvidence,
				},
			);
		}
		fail(
			response.ok ? "Invalid Open Payments JSON envelope" : `Open Payments HTTP ${response.status}`,
			response.ok ? 502 : response.status,
			{
				native_error: data,
				response_evidence: responseEvidence,
			},
		);
	}
	return data;
}

export async function readPaymentResponse(
	url: URL,
	deadline: number,
	maxBytes = 4 * 1024 * 1024,
	retries = DEFAULT_RETRIES,
): Promise<{ status: number; data: unknown }> {
	if (url.origin !== ROOT || url.username || url.password || url.hash) {
		fail("Unsupported Open Payments URL");
	}
	const remaining = deadline - Date.now();
	if (remaining <= 0) fail("Open Payments release read deadline exceeded", 504);
	const maxRetries = Math.max(0, Math.floor(retries));
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(requestError("Open Payments release read deadline exceeded", 504));
		}, remaining);
	});
	try {
		const work = async () => {
			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				let response: Response;
				try {
					response = await fetch(url, {
						headers: {
							Accept: "application/json",
							"User-Agent": OPENPAYMENTS_USER_AGENT,
						},
						redirect: "manual",
						signal: controller.signal,
					});
				} catch (err) {
					if (controller.signal.aborted || attempt >= maxRetries) throw err;
					const waitMs = Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
					if (waitMs + 100 >= deadline - Date.now()) throw err;
					await sleep(waitMs, controller.signal);
					continue;
				}
				if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
					const fallbackMs = Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
					const waitMs = parseRetryAfterMs(response.headers.get("Retry-After"), fallbackMs);
					if (waitMs + 100 < deadline - Date.now()) {
						void response.body?.cancel().catch(() => {});
						await sleep(waitMs, controller.signal);
						continue;
					}
				}
				return { status: response.status, data: await bodyJson(response, url.href, maxBytes) };
			}
			fail("Open Payments response unavailable after retries", 502);
		};
		return await Promise.race([work(), timeout]);
	} catch (error) {
		if (error && typeof error === "object" && "status" in error) throw error;
		throw requestError("Open Payments response unavailable or invalid JSON", 502);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		controller.abort();
	}
}

export async function releaseRead(
	path: string,
	params: Record<string, unknown>,
	deadline: number,
	maxBytes = 4 * 1024 * 1024,
	retries = DEFAULT_RETRIES,
) {
	const url = urlFor(path, params);
	return {
		...(await readPaymentResponse(url, deadline, maxBytes, retries)),
		source_url: url.href,
	};
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		// SAFETY: own entries of this JSON object are indexed by sorted own keys.
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, canonical(record[key])]),
		);
	}
	return value;
}

export async function hash(value: unknown): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(canonical(value))),
	);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
