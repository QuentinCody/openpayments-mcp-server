import { afterEach, expect, it, vi } from "vitest";
import { createApiProxyTool } from "@bio-mcp/shared/tools/api-proxy";
import { handleRestExecutorResult } from "@bio-mcp/shared/codemode/execute-tool-result";
import { openpayResponse } from "./tool-result";
import { createOpenPaymentsApiFetch } from "./api-adapter";
import { openPaymentsCatalog } from "../spec/catalog";
import { UPSTREAM_WAF_BLOCKED_CODE } from "./release-http";

afterEach(() => vi.unstubAllGlobals());

it("stages the composed envelope and preserves Unicode plus the failure flag", async () => {
  const original = { content: [{ type: "text" as const, text: "α😀".repeat(6000) }], structuredContent: { success: false, data: { notes: "native Open Payments detail" } }, isError: true };
  const stored: unknown[] = [];
  const env = { OPENPAYMENTS_DATA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async (request: Request) => {
    if (new URL(request.url).pathname === "/process") stored.push((await request.json() as { data: unknown }).data);
    return Response.json({ success: true, tables_created: ["payloads"], total_rows: 1, input_rows: 1, schema: { tables: {} } });
  } }) } };
  const result = await openpayResponse(async () => original, env, "mcp_openpay_execute", {}, { code: "fixture" });
  expect(result).toMatchObject({ isError: true, structuredContent: { success: false, staged: true, _staging: { evidence_table: "payloads" }, _meta: { citation: { result_scope: "staged:full_result" } } } });
  expect(stored.map(value => typeof value === "string" ? JSON.parse(value) : value)).toEqual(expect.arrayContaining([expect.objectContaining({ content: original.content, isError: true })]));
  expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThan(30720);
});

it("returns a bounded cited error when the required storage is unavailable", async () => {
  const result = await openpayResponse(async () => ({ content: [{ type: "text", text: "α".repeat(20000) }], structuredContent: { success: true } }), {}, "openpay_execute", {});
  expect(result).toMatchObject({ content: expect.any(Array), isError: true, structuredContent: { success: false, error: { code: "RESPONSE_ERROR" }, _meta: { citation: { result_hash: expect.any(String) } } } });
});

it("leaves room for SDK-added transport metadata near the staging boundary", async () => {
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const raw = { content: [{ type: "text" as const, text: "Result" }], structuredContent: { data: "" } };
  const baseline = await openpayResponse(async () => raw, {}, "openpay_query_data", {});
  const original = { ...raw, structuredContent: { data: "x".repeat(30720 - size(baseline) - 512) } };
  const env = { OPENPAYMENTS_DATA_DO: { idFromName: (name: string) => name, get: () => ({ fetch: async () =>
    Response.json({ success: true, tables_created: ["payloads"], total_rows: 1, input_rows: 1, schema: { tables: {} } }),
  }) } };
  const result = await openpayResponse(async () => original, env, "openpay_query_data", {});
  expect(result.structuredContent).toMatchObject({ staged: true, _meta: { citation: { result_scope: "staged:full_result" } } });
  const wire = { ...result, resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "cms-provider", version: "0.1.0" } } };
  expect(size(wire)).toBeLessThan(30720);
});

it("returns crisp fail-closed UPSTREAM_WAF_BLOCKED content + structuredContent with isError: true on CMS HTTP 403", async () => {
  const wafHtml = "<h1>This request was blocked because it was identified as automated or non-browser traffic.</h1>";
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(wafHtml, { status: 403, headers: { "content-type": "text/html" } })),
  );

  // Exercise the real apiFetch -> __api_proxy -> handleRestExecutorResult -> openpayResponse chain.
  const proxy = createApiProxyTool({
    apiFetch: createOpenPaymentsApiFetch(),
    catalog: openPaymentsCatalog,
    stagingPrefix: "openpay",
  });
  const proxyResult = await proxy.handler(
    { method: "GET", path: "/datasets/discover", params: { program_year: 2025, payment_type: "research" } },
    { sql: () => [] },
  );
  const execResult = await handleRestExecutorResult(
    { result: proxyResult },
    {
      source: { id: "openpay", name: "CMS Open Payments", url: "https://openpaymentsdata.cms.gov", license: "U.S. Public Domain" },
      server: "openpay",
      tool: "openpay_execute",
      query: "return await api.get('/datasets/discover', { program_year: 2025, payment_type: 'research' })",
    },
  );
  const finalResult = await openpayResponse(
    async () => ({
      ...execResult,
      structuredContent: execResult.structuredContent as Record<string, unknown> | undefined,
    }),
    {},
    "openpay_execute",
    {},
    { code: "fixture" },
  );

  const expectedUrl = "https://openpaymentsdata.cms.gov/api/1/metastore/schemas/dataset/items?show-reference-ids=";
  expect(finalResult.isError).toBe(true);
  expect(finalResult.content[0].text).toContain(UPSTREAM_WAF_BLOCKED_CODE);
  expect(finalResult.content[0].text).toContain("HTTP 403");
  expect(finalResult.content[0].text).toContain(expectedUrl);
  expect(finalResult.structuredContent).toMatchObject({
    success: false,
    error_code: UPSTREAM_WAF_BLOCKED_CODE,
    upstream_status: 403,
    source_url: expectedUrl,
    operator_guidance: expect.stringContaining("authorized proxy"),
    error: {
      code: UPSTREAM_WAF_BLOCKED_CODE,
      upstream_status: 403,
      source_url: expectedUrl,
    },
    data: {
      __api_error: true,
      status: 403,
      data: {
        error_code: UPSTREAM_WAF_BLOCKED_CODE,
        upstream_status: 403,
        source_url: expectedUrl,
        native_error: wafHtml,
      },
    },
    _meta: {
      citation: {
        result_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    },
  });
});

it("promotes direct thrown HTTP 403 WAF errors via requestFailure with both content and structuredContent", async () => {
  const wafHtml = "<h1>Blocked by Akamai WAF</h1>";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wafHtml, { status: 403 })));
  const apiFetch = createOpenPaymentsApiFetch();

  const result = await openpayResponse(
    async () => {
      await apiFetch({ method: "GET", path: "/datastore/query/800aed1b-20ed-4d19-b0c9-dcd10f197ffc/0", params: { limit: 1 } });
      return { content: [{ type: "text", text: "unexpected" }], structuredContent: { success: true } };
    },
    {},
    "openpay_execute",
    {},
    { code: "fixture" },
  );

  const expectedUrl = "https://openpaymentsdata.cms.gov/api/1/datastore/query/800aed1b-20ed-4d19-b0c9-dcd10f197ffc/0?limit=1";
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(UPSTREAM_WAF_BLOCKED_CODE);
  expect(result.content[0].text).toContain(expectedUrl);
  expect(result.structuredContent).toMatchObject({
    success: false,
    error_code: UPSTREAM_WAF_BLOCKED_CODE,
    upstream_status: 403,
    source_url: expectedUrl,
    operator_guidance: expect.stringContaining("local/non-Cloudflare egress"),
    error: {
      code: UPSTREAM_WAF_BLOCKED_CODE,
      upstream_status: 403,
      source_url: expectedUrl,
    },
    _meta: { citation: { result_hash: expect.stringMatching(/^[0-9a-f]{64}$/) } },
  });
});
