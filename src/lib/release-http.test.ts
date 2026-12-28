import { afterEach, expect, it, vi } from "vitest";
import {
  hash,
  OPENPAYMENTS_USER_AGENT,
  releaseRead,
  UPSTREAM_WAF_BLOCKED_CODE,
} from "./release-http";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it("hashes equivalent metadata consistently without losing array order", async () => {
  expect(await hash({ a: 1, b: [1, 2] })).toBe(await hash({ b: [1, 2], a: 1 }));
  expect(await hash({ a: 1, b: [1, 2] })).not.toBe(await hash({ a: 1, b: [2, 1] }));
});
it("encodes native DKAN conditions once on a fixed host and disallows redirects", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ results: [] })); vi.stubGlobal("fetch", fetcher);
  await releaseRead("/datastore/query/id/0", { conditions: [{ property: "name", value: "A&B%", operator: "=" }] }, Date.now() + 1000);
  const url = fetcher.mock.calls[0][0] as URL;
  expect(url.origin).toBe("https://openpaymentsdata.cms.gov");
  expect(url.searchParams.get("conditions[0][value]")).toBe("A&B%");
  expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
});
it.each([404, 429, 503])("preserves upstream status %s", async status => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("error", { status })));
  await expect(releaseRead("/search", {}, Date.now() + 1000)).rejects.toMatchObject({ status });
});
it.each(["null", "bad", '{"error":"unavailable"}'])("rejects invalid response %s", async body => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  await expect(releaseRead("/search", {}, Date.now() + 1000)).rejects.toMatchObject({ status: 502 });
});
it("caps actual bytes even when content-length lies", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('["éé"]', { headers: { "content-length": "1" } })));
  await expect(releaseRead("/search", {}, Date.now() + 1000, 5)).rejects.toMatchObject({ status: 502 });
});
it("times out a stalled body", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream())));
  const result = expect(releaseRead("/search", {}, Date.now() + 1000)).rejects.toMatchObject({ status: 504 });
  await vi.advanceTimersByTimeAsync(1000); await result;
});

it("retains complete native errors and hashes on both HTTP and JSON error paths", async () => {
  const native = { message: "α😀".repeat(20000), detail: { field: "missing", future: null } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(native, { status: 400 })));
  await expect(releaseRead("/search", {}, Date.now() + 1000)).rejects.toMatchObject({ status: 400, data: { native_error: native, response_evidence: { response_sha256: await hash(native), upstream_status: 400 } } });
  const invalid = { errors: [native] };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(invalid)));
  await expect(releaseRead("/search", {}, Date.now() + 1000)).rejects.toMatchObject({ status: 502, data: { native_error: invalid } });
});

it("sends a descriptive programmatic User-Agent and Accept: application/json without spoofing a browser", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ results: [{ record_id: "1" }] }));
  vi.stubGlobal("fetch", fetcher);

  await releaseRead("/datastore/query/id/0", { limit: 1, keys: true }, Date.now() + 5000);
  const init = fetcher.mock.calls[0][1] as RequestInit;
  const headers = init.headers as Record<string, string>;
  expect(headers.Accept).toBe("application/json");
  expect(headers["User-Agent"]).toBe(OPENPAYMENTS_USER_AGENT);
  expect(headers["User-Agent"]).toContain("bio-mcp-openpayments");
  expect(headers["User-Agent"]).not.toMatch(/Mozilla|Chrome|Safari/i);
});

it("retries transient HTTP 429 and 503 with bounded backoff and recovers on success", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response("rate limited", { status: 429, headers: { "Retry-After": "0" } }))
    .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }))
    .mockResolvedValueOnce(Response.json({ results: [{ record_id: "42" }], count: 1 }));
  vi.stubGlobal("fetch", fetcher);

  const pending = releaseRead("/datastore/query/id/0", { limit: 1 }, Date.now() + 5000);
  await vi.advanceTimersByTimeAsync(2000);
  const res = await pending;

  expect(res.status).toBe(200);
  expect(res.data).toEqual({ results: [{ record_id: "42" }], count: 1 });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("honors retries: 0 without retrying transient HTTP 503", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", fetcher);

  await expect(
    releaseRead("/datastore/query/id/0", { limit: 1 }, Date.now() + 5000, undefined, 0),
  ).rejects.toMatchObject({ status: 503 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("fails closed on HTTP 403 Akamai WAF block without retrying and surfaces UPSTREAM_WAF_BLOCKED", async () => {
  const wafHtml =
    '<h1>This request was blocked because it was identified as automated or non-browser traffic.</h1> ' +
    'If you\'re accessing the site programmatically, please use a descriptive User-Agent in your request.';
  const fetcher = vi.fn().mockResolvedValue(
    new Response(wafHtml, { status: 403, headers: { "content-type": "text/html", server: "AkamaiGHost" } }),
  );
  vi.stubGlobal("fetch", fetcher);

  const expectedUrl = "https://openpaymentsdata.cms.gov/api/1/metastore/schemas/dataset/items?show-reference-ids=";
  await expect(
    releaseRead("/metastore/schemas/dataset/items", { "show-reference-ids": "" }, Date.now() + 5000),
  ).rejects.toMatchObject({
    status: 403,
    message: expect.stringContaining(UPSTREAM_WAF_BLOCKED_CODE),
    data: {
      error_code: UPSTREAM_WAF_BLOCKED_CODE,
      upstream_status: 403,
      source_url: expectedUrl,
      operator_guidance: expect.stringContaining("local/non-Cloudflare egress"),
      native_error: wafHtml,
      response_evidence: {
        source_url: expectedUrl,
        upstream_status: 403,
        response_sha256: await hash(wafHtml),
        complete: false,
      },
    },
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
