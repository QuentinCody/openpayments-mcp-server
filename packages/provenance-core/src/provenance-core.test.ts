import { describe, expect, it } from "vitest";
import {
	BUILD_GIT_SHA,
	buildCitation,
	buildHealthPayload,
	canonicalJson,
	exportCitationPublicJwk,
	generateCitationKeypair,
	hashCanonicalJson,
	importCitationPrivateKey,
	missingCitationMetrics,
	parseCitationTrustStore,
	resolveQueryScope,
	resolveResultScope,
	signCitation,
	verifyCitation,
	verifyCitationEnvelope,
	verifyCitationSignature,
	verifyResultHash,
} from "./index";

const source = { id: "example", name: "Example Source" };

async function inlineCitation() {
	return buildCitation({
		source,
		server: "example",
		tool: "example_lookup",
		query: { b: 2, a: 1 },
		queryScope: "tool_arguments",
		result: [{ id: 1 }],
		resultScope: "structured_content:data",
		retrievedAt: "2026-07-22T12:00:00.000Z",
	});
}

describe("bio-mcp-json-v1", () => {
	it("sorts object keys, drops undefined members, and retains array order", () => {
		expect(canonicalJson({ z: undefined, b: [2, 1], a: "x" })).toBe(
			'{"a":"x","b":[2,1]}',
		);
	});

	it("rejects cycles instead of producing an unstable digest", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => canonicalJson(cyclic)).toThrow(/cyclic/);
	});
});

describe("citation scope verification", () => {
	it("emits the complete versioned contract and verifies only declared scopes", async () => {
		const citation = await inlineCitation();
		expect(citation).toMatchObject({
			citation_version: 1,
			hash_algorithm: "sha256",
			canonicalization_profile: "bio-mcp-json-v1",
			query_scope: "tool_arguments",
			result_scope: "structured_content:data",
			issuer_git_sha: BUILD_GIT_SHA,
			fleet_contract_version: "1.0.0",
		});

		const checked = await verifyCitationEnvelope({
			citation,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 1 }], unrelated: true },
		});
		expect(checked.verification).toMatchObject({
			status: "verified",
			query: "verified",
			result: "verified",
			signature: "unsigned",
			quarantined: false,
		});
		expect(checked.metrics.verified).toBe(1);
	});

	it("fails closed on a hash mismatch", async () => {
		const citation = await inlineCitation();
		const checked = await verifyCitationEnvelope({
			citation,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 2 }] },
		});
		expect(checked.verification).toMatchObject({
			status: "failed",
			reason: "hash_mismatch",
			quarantined: true,
		});
		expect(checked.metrics.mismatch).toBe(1);
	});

	it("keeps staged bytes partial until materialization, then verifies them", async () => {
		const full = [{ id: 1 }, { id: 2 }];
		const citation = await buildCitation({
			source,
			server: "example",
			tool: "example_execute",
			query: "return api.get('/items')",
			queryScope: "tool_argument:code",
			result: full,
			resultScope: "staged:full_result",
			retrievedAt: "2026-07-22T12:00:00.000Z",
			dataAccessId: "example_1",
		});
		const envelope = {
			data: { data_access_id: "example_1" },
			_meta: { staged: true },
		};
		const partial = await verifyCitationEnvelope({
			citation,
			toolArguments: { code: "return api.get('/items')" },
			structuredContent: envelope,
		});
		expect(partial.verification).toMatchObject({
			status: "partial",
			reason: "staged_result_not_materialized",
			quarantined: false,
		});
		expect(partial.metrics.staged_partial).toBe(1);

		const complete = await verifyCitationEnvelope({
			citation,
			toolArguments: { code: "return api.get('/items')" },
			structuredContent: envelope,
			materialized: { value: full },
		});
		expect(complete.verification.status).toBe("verified");
	});

	it("quarantines legacy citations whose scope contract is absent", async () => {
		const citation = await inlineCitation();
		const { query_scope: _scope, ...legacy } = citation;
		const checked = await verifyCitationEnvelope({
			citation: legacy,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 1 }] },
		});
		expect(checked.verification.reason).toBe("malformed_citation");
		expect(checked.verification.quarantined).toBe(true);
	});
});

describe("pinned citation authenticity", () => {
	it("accepts a pinned signature and rejects a signature after tampering", async () => {
		const keypair = await generateCitationKeypair();
		const publicJwk = await exportCitationPublicJwk(keypair.publicKey, "key-1");
		const signer = { keyId: "key-1", privateKey: keypair.privateKey };
		const signed = await signCitation(
			await inlineCitation(),
			signer,
			"2026-07-22T12:00:01.000Z",
		);
		const trustStore = {
			version: 1 as const,
			servers: {
				example: { require_signature: true, keys: [publicJwk] },
			},
		};
		const valid = await verifyCitationEnvelope({
			citation: signed,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 1 }] },
			trustStore,
		});
		expect(valid.verification.signature).toBe("verified");

		const tampered = { ...signed, tool: "example_other" };
		const invalid = await verifyCitationEnvelope({
			citation: tampered,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 1 }] },
			trustStore,
		});
		expect(invalid.verification).toMatchObject({
			status: "failed",
			signature: "bad_signature",
			reason: "signature_failure",
			quarantined: true,
		});
	});

	it("treats a prototype-chain server name as an unknown issuer, not a crash", async () => {
		const base = await inlineCitation();
		const trustStore = { version: 1 as const, servers: {} };
		for (const server of ["__proto__", "constructor", "toString"]) {
			const attack = {
				...base,
				server,
				signature: {
					alg: "Ed25519",
					key_id: "k1",
					signed_at: "2026-07-22T12:00:01.000Z",
					sig: "AAAA",
				},
			};
			const checked = await verifyCitationEnvelope({
				citation: attack,
				toolArguments: { a: 1, b: 2 },
				structuredContent: { data: [{ id: 1 }] },
				trustStore,
			});
			expect(checked.verification).toMatchObject({
				status: "failed",
				signature: "unknown_key",
				reason: "signature_failure",
				quarantined: true,
			});
		}
	});
});

describe("fleet identity", () => {
	it("exposes both required deployment proof fields", () => {
		expect(buildHealthPayload("example")).toEqual({
			status: "ok",
			server: "example",
			git_sha: BUILD_GIT_SHA,
			fleet_contract_version: "1.0.0",
		});
	});

	it("uses the same canonical hash during materialization", async () => {
		expect(await hashCanonicalJson({ b: 2, a: 1 })).toHaveLength(64);
	});
});

describe("citation helpers, trust store parsing, and signature edge cases", () => {
	it("verifies matching and mismatched result hashes via verifyResultHash and verifyCitation", async () => {
		const citation = await inlineCitation();
		const ok = await verifyCitation(citation, [{ id: 1 }]);
		expect(ok.verified).toBe(true);
		expect(ok.actual_hash).toBe(citation.result_hash);
		expect(ok.expected_hash).toBe(citation.result_hash);

		const bad = await verifyResultHash(citation.result_hash, [{ id: 999 }]);
		expect(bad.verified).toBe(false);
		expect(bad.actual_hash).not.toBe(bad.expected_hash);
	});

	it("classifies probe-certified-empty and singular vs plural record counts, and rejects invalid resultHash", async () => {
		const certified = await buildCitation({
			source,
			server: "example",
			tool: "example_lookup",
			query: { q: "none" },
			queryScope: "tool_arguments",
			result: { data: { __guard: { verified_empty: true } } },
			resultScope: "structured_content:data",
			retrievedAt: "2026-07-22T12:00:00.000Z",
			recordCount: 0,
		});
		expect(certified.negative_result).toBe(true);
		expect(certified.verification).toBe("probe-certified-empty");
		expect(certified.text).toContain("0 records");
		expect(certified.text).toContain("NEGATIVE (probe-certified empty)");

		const single = await buildCitation({
			source,
			server: "example",
			tool: "example_lookup",
			query: { q: "one" },
			queryScope: "tool_arguments",
			result: [{ id: 1 }],
			resultScope: "structured_content:data",
			retrievedAt: "2026-07-22T12:00:00.000Z",
			recordCount: 1,
		});
		expect(single.text).toContain("1 record,");
		expect(single.text).not.toContain("1 records");

		await expect(
			buildCitation({
				source,
				server: "example",
				tool: "example_lookup",
				query: {},
				queryScope: "tool_arguments",
				result: [],
				resultScope: "structured_content:data",
				retrievedAt: "2026-07-22T12:00:00.000Z",
				resultHash: "NOT-A-VALID-SHA256",
			}),
		).rejects.toThrow(TypeError);
	});

	it("rejects unsigned, malformed, and invalid-base64url signatures in verifyCitationSignature", async () => {
		const keypair = await generateCitationKeypair();
		const base = await inlineCitation();

		const unsigned = await verifyCitationSignature(base, keypair.publicKey);
		expect(unsigned).toEqual({ verified: false, reason: "unsigned" });

		const wrongAlg = await verifyCitationSignature(
			{
				...base,
				signature: {
					alg: "RS256" as "Ed25519",
					key_id: "k1",
					signed_at: "2026-07-22T12:00:01.000Z",
					sig: "AAAA",
				},
			},
			keypair.publicKey,
		);
		expect(wrongAlg).toEqual({
			verified: false,
			key_id: "k1",
			reason: "malformed",
		});

		const invalidB64 = await verifyCitationSignature(
			{
				...base,
				signature: {
					alg: "Ed25519",
					key_id: "k1",
					signed_at: "2026-07-22T12:00:01.000Z",
					sig: "!!!not-base64url!!!",
				},
			},
			keypair.publicKey,
		);
		expect(invalidB64).toEqual({
			verified: false,
			key_id: "k1",
			reason: "malformed",
		});

		// Private key imported via importCitationPrivateKey must remain non-extractable
		const privJwk = (await crypto.subtle.exportKey(
			"jwk",
			keypair.privateKey,
		)) as Parameters<typeof importCitationPrivateKey>[0];
		const importedPriv = await importCitationPrivateKey(privJwk);
		expect(importedPriv.extractable).toBe(false);
	});

	it("validates trust stores strictly, rejecting wrong versions, non-string key_ops, and private key material (d)", async () => {
		const keypair = await generateCitationKeypair();
		const pubJwk = await exportCitationPublicJwk(keypair.publicKey, "k1");

		const parsed = parseCitationTrustStore({
			version: 1,
			servers: {
				example: { require_signature: true, keys: [pubJwk] },
				optional: { require_signature: false, keys: [pubJwk] },
			},
		});
		expect(parsed).toBeDefined();
		expect(parsed?.version).toBe(1);
		expect(parsed?.servers.example.require_signature).toBe(true);
		expect(parsed?.servers.optional.require_signature).toBe(false);
		expect(parsed?.servers.example.keys[0].key_ops).toEqual(["verify"]);

		// Reject private key field `d` in trust store
		expect(
			parseCitationTrustStore({
				version: 1,
				servers: {
					example: {
						require_signature: true,
						keys: [{ ...pubJwk, d: "SECRET_PRIVATE_KEY" }],
					},
				},
			}),
		).toBeUndefined();

		// Reject invalid version or non-record servers
		expect(
			parseCitationTrustStore({ version: 2, servers: {} }),
		).toBeUndefined();
		expect(
			parseCitationTrustStore({ version: 1, servers: [] }),
		).toBeUndefined();

		// Drops key_ops when any element is not a string
		const badOps = parseCitationTrustStore({
			version: 1,
			servers: {
				example: {
					require_signature: true,
					keys: [{ ...pubJwk, key_ops: ["verify", 123] }],
				},
			},
		});
		expect(badOps?.servers.example.keys[0].key_ops).toBeUndefined();
	});

	it("enforces missing required signatures, root_without_meta scope, unavailable scopes, and missingCitationMetrics", async () => {
		const keypair = await generateCitationKeypair();
		const pubJwk = await exportCitationPublicJwk(keypair.publicKey, "k1");
		const trustStore = {
			version: 1 as const,
			servers: { example: { require_signature: true, keys: [pubJwk] } },
		};

		// Unsigned citation when issuer requires signature must quarantine
		const unsignedCitation = await inlineCitation();
		const missingSig = await verifyCitationEnvelope({
			citation: unsignedCitation,
			toolArguments: { a: 1, b: 2 },
			structuredContent: { data: [{ id: 1 }] },
			trustStore,
		});
		expect(missingSig.verification).toMatchObject({
			status: "failed",
			signature: "missing_required",
			reason: "signature_failure",
			quarantined: true,
		});
		expect(missingSig.metrics.signature_failure).toBe(1);

		// root_without_meta scope strips _meta before hashing
		const rootPayload = { items: [1, 2], total: 2 };
		const rootCitation = await buildCitation({
			source,
			server: "example",
			tool: "example_root",
			query: "SELECT 1",
			queryScope: "tool_argument:code",
			result: rootPayload,
			resultScope: "structured_content:root_without_meta",
			retrievedAt: "2026-07-22T12:00:00.000Z",
		});
		expect(
			resolveResultScope("structured_content:root_without_meta", {
				...rootPayload,
				_meta: { citation: rootCitation },
			}),
		).toEqual({ available: true, value: rootPayload });
		expect(resolveResultScope("structured_content:data", null)).toEqual({
			available: false,
		});
		expect(resolveResultScope("structured_content:data", { other: 1 })).toEqual({
			available: false,
		});
		expect(resolveQueryScope("tool_argument:code", { other: 1 })).toEqual({
			available: false,
		});

		const rootOk = await verifyCitationEnvelope({
			citation: rootCitation,
			toolArguments: { code: "SELECT 1" },
			structuredContent: { ...rootPayload, _meta: { citation: rootCitation } },
		});
		expect(rootOk.verification.status).toBe("verified");

		// Missing required code argument on tool_argument:code must quarantine
		const missingCode = await verifyCitationEnvelope({
			citation: rootCitation,
			toolArguments: { other: "no-code" },
			structuredContent: { ...rootPayload, _meta: { citation: rootCitation } },
		});
		expect(missingCode.verification).toMatchObject({
			status: "failed",
			query: "unavailable",
			reason: "malformed_citation",
			quarantined: true,
		});

		expect(missingCitationMetrics()).toEqual({
			citation_present: 0,
			verified: 0,
			staged_partial: 0,
			malformed: 0,
			mismatch: 0,
			signature_failure: 0,
		});
	});
});
