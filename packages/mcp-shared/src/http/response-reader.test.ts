import { afterEach, expect, it, vi } from "vitest";
import { decodeResponseText, isJsonMediaType, readResponseBytes } from "./response-reader";

afterEach(() => vi.useRealTimers());
const options = {label:"fixture",maxBytes:6,timeoutMs:100};
it("preserves split UTF-8 and binary bytes exactly at the limit", async () => {
  const source = new TextEncoder().encode("α🧬");
  const response = new Response(new ReadableStream({start(controller) { controller.enqueue(source.slice(0,3)); controller.enqueue(source.slice(3)); controller.close(); }}));
  const bytes = await readResponseBytes(response,options);
  expect(bytes).toEqual(source); expect(decodeResponseText(bytes,"fixture")).toBe("α🧬");
  expect(await readResponseBytes(new Response(new Uint8Array([0,255,128])),options)).toEqual(new Uint8Array([0,255,128]));
});
it.each([true,false])("cancels an oversized body (advertised length: %s)", async advertised => {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({start(controller) {controller.enqueue(new Uint8Array(7));},cancel}),{headers:advertised?{"content-length":"7"}:{}});
  await expect(readResponseBytes(response,options)).rejects.toMatchObject({status:413});expect(cancel).toHaveBeenCalledOnce();
});
it("bounds a stalled read without waiting for stalled cancellation", async () => {
  vi.useFakeTimers(); const cancel = vi.fn(() => new Promise<void>(() => {}));
  const result = readResponseBytes(new Response(new ReadableStream({cancel})),options);
  const rejection = expect(result).rejects.toMatchObject({status:504});
  await vi.advanceTimersByTimeAsync(100); await rejection; expect(cancel).toHaveBeenCalledOnce();
});
it("retains BOM evidence and rejects malformed UTF-8 without substitution", () => {
  expect(decodeResponseText(new Uint8Array([239,187,191,65]),"fixture")).toBe("\uFEFFA");
  expect(() => decodeResponseText(new Uint8Array([255]),"fixture")).toThrow("not valid UTF-8");
});
it("handles absent bodies and an exhausted caller deadline", async () => {
  expect(await readResponseBytes(new Response(null,{status:204}),options)).toEqual(new Uint8Array());
  await expect(readResponseBytes(new Response("ok"),{...options,timeoutMs:0})).rejects.toMatchObject({status:504});
});
it("rejects invalid maxBytes/timeoutMs bounds with RangeError and rejects oversized content-length before reading", async () => {
  await expect(readResponseBytes(new Response("ok"), { label: "fixture", maxBytes: 0, timeoutMs: 100 })).rejects.toThrow(RangeError);
  await expect(readResponseBytes(new Response("ok"), { label: "fixture", maxBytes: 6, timeoutMs: Number.NaN })).rejects.toThrow(RangeError);
  // Stream never emits a chunk: only the pre-read Content-Length header check can reject immediately with 413
  const cancel = vi.fn();
  const pull = vi.fn();
  const response = new Response(new ReadableStream({ pull, cancel }), { headers: { "content-length": "999" } });
  await expect(readResponseBytes(response, options)).rejects.toMatchObject({ status: 413 });
  expect(cancel).toHaveBeenCalledOnce();
  expect(pull).not.toHaveBeenCalled();
});
it("matches RFC 9110 JSON media types case-insensitively without matching non-JSON parameters", () => {
  for (const ok of [
    "application/json",
    "APPLICATION/JSON; CHARSET=UTF-8",
    "Application/Json",
    "text/json; charset=utf-8",
    "application/x-json",
    "text/x-json",
    "application/vnd.api+json; charset=utf-8",
    "application/problem+JSON",
    "application/json, application/json",
  ]) {
    expect(isJsonMediaType(ok), ok).toBe(true);
  }
  for (const bad of [
    null,
    undefined,
    "",
    "text/html; charset=utf-8",
    "text/plain; format=json",
    "application/xml; note=json",
    "json",
  ]) {
    expect(isJsonMediaType(bad), String(bad)).toBe(false);
  }
});
