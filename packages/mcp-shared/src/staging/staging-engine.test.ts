import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { hasNestedEntities, stageData } from "./staging-engine";
import type { SqlExec } from "./types";
import { storeWithVirtualColumns } from "./virtual-columns";

// isEntity (standard mode): has id/_id, or >=2 fields with a name/title/
// description/type marker. Fixtures below carry an id to be unambiguous.
const entity = (over: Record<string, unknown> = {}) => ({
	id: 7,
	name: "x",
	...over,
});

describe("hasNestedEntities", () => {
	it("rejects non-objects, arrays, and non-entities", () => {
		expect(hasNestedEntities(null)).toBe(false);
		expect(hasNestedEntities("str")).toBe(false);
		expect(hasNestedEntities([entity()])).toBe(false);
		expect(hasNestedEntities({ name: "no id, single field" })).toBe(false);
	});

	it("detects a direct array of child entities (and only entities)", () => {
		expect(hasNestedEntities(entity({ tags: [entity({ id: 1 })] }))).toBe(true);
		expect(hasNestedEntities(entity({ tags: ["scalar"] }))).toBe(false);
		expect(hasNestedEntities(entity({ tags: [] }))).toBe(false);
	});

	it("detects entities behind nodes / edges / rows wrappers", () => {
		expect(hasNestedEntities(entity({ kids: { nodes: [entity()] } }))).toBe(
			true,
		);
		expect(
			hasNestedEntities(entity({ kids: { edges: [{ node: entity() }] } })),
		).toBe(true);
		expect(hasNestedEntities(entity({ kids: { rows: [entity()] } }))).toBe(
			true,
		);
		expect(
			hasNestedEntities(entity({ kids: { nodes: [], edges: [], rows: [] } })),
		).toBe(false);
	});

	it("still finds rows when the first edge has no node (wrapper checks are independent)", () => {
		expect(
			hasNestedEntities(entity({ kids: { edges: [{}], rows: [entity()] } })),
		).toBe(true);
	});

	it("recurses into 1:1 nested entities", () => {
		const inner = entity({ children: [entity({ id: 2 })] });
		expect(hasNestedEntities(entity({ profile: inner }))).toBe(true);
		expect(hasNestedEntities(entity({ profile: entity() }))).toBe(false);
	});

	it("ignores scalar and plain-object properties", () => {
		expect(hasNestedEntities(entity({ count: 3, meta: { note: "hi" } }))).toBe(
			false,
		);
	});
});

// A SqlExec stub that throws on the Nth CREATE TABLE (to simulate a SQLite
// limit such as "too many columns"), records every payloads INSERT, and answers
// COUNT(*) from those records. Exercises the T5.3 never-fail-to-zero path.
const failingCreateSql = (failOnCreateNumber: number) => {
	let creates = 0;
	const payloadInserts: unknown[][] = [];
	const sql = {
		exec(query: string, ...bindings: unknown[]) {
			if (/create\s+table/i.test(query)) {
				creates++;
				if (creates === failOnCreateNumber) {
					throw new Error("too many columns on table foo (SQLITE_ERROR)");
				}
			}
			if (/insert\s+into\s+payloads/i.test(query)) payloadInserts.push(bindings);
			if (/count/i.test(query)) {
				const row = { c: payloadInserts.length };
				return { toArray: () => [row], one: () => row };
			}
			return { toArray: () => [], one: () => undefined };
		},
	};
	return { sql: sql as unknown as SqlExec, payloadInserts };
};

describe("stageData — T5.3 never hard-fail to zero", () => {
	it("falls back to a raw JSON payload when structured materialization throws", () => {
		// The first CREATE TABLE (the data table) throws; storeFallbackPayload's
		// own CREATE/INSERT (creates #2) must still succeed.
		const { sql, payloadInserts } = failingCreateSql(1);
		const data = { items: [{ a: 1 }, { a: 2 }] };

		const result = stageData(data, sql);

		expect(result.success).toBe(true);
		expect(result.tablesCreated).toEqual(["payloads"]);
		expect(result.totalRows).toBe(1);
		// The whole response is preserved as the queryable blob.
		expect(payloadInserts).toHaveLength(1);
		expect(payloadInserts[0]?.[0]).toBe(JSON.stringify(data));
		// The failure reason is surfaced, not swallowed.
		expect(result.error).toMatch(/structured staging failed/i);
		expect(result.error).toMatch(/too many columns/i);
	});

	it("does not stamp an error on the ordinary no-array payload fallback", () => {
		const { sql, payloadInserts } = failingCreateSql(999); // never throws
		const result = stageData({ scalar: "no arrays here" }, sql);

		expect(result.success).toBe(true);
		expect(result.tablesCreated).toEqual(["payloads"]);
		expect(result.error).toBeUndefined();
		expect(payloadInserts).toHaveLength(1);
	});
});

describe("stageData — Tier-1 metadata parity (#8)", () => {
	const noopSql = {
		exec: () => ({ toArray: () => [], one: () => undefined }),
	} as unknown as SqlExec;

	it("surfaces the inferred schema + per-table row counts for a flat array", () => {
		const result = stageData(
			{ items: [{ a: 1, b: "x" }, { a: 2, b: "y" }] },
			noopSql,
		);
		expect(result.success).toBe(true);
		expect(result.tier).toBe(1);
		expect(result.inferredSchema?.tables.length ?? 0).toBeGreaterThan(0);
		expect(result.tableRowCounts).toBeDefined();
		expect(result.inputRows).toBe(2);
	});

	it("omits Tier-1 artifacts on the raw-JSON fallback (no arrays)", () => {
		const result = stageData({ scalar: "no arrays" }, noopSql);
		expect(result.inferredSchema).toBeUndefined();
		expect(result.tableRowCounts).toBeUndefined();
	});

	it("recovers what coded column values mean from paired label columns", () => {
		const result = stageData(
			{
				items: [
					{ id: 1, treatment_group: 1, treatment_group_label: "albuterol" },
					{ id: 2, treatment_group: 2, treatment_group_label: "azithromycin" },
				],
			},
			noopSql,
		);
		const table = result.tablesCreated[0];
		expect(result.valueDictionaries?.[table]?.treatment_group.values).toEqual({
			"1": "albuterol",
			"2": "azithromycin",
		});
	});

	it("omits value dictionaries when no column carries a code→label pairing", () => {
		const result = stageData(
			{ items: [{ a: 1, b: "x" }, { a: 2, b: "y" }] },
			noopSql,
		);
		expect(result.valueDictionaries).toBeUndefined();
	});

	it("stages nested-only 0-scalar-column parent rows cleanly across Tier 1, Tier 2 fallback, and virtual columns on real SQLite", () => {
		const db = new DatabaseSync(":memory:");
		const realSql: SqlExec = {
			exec(query: string, ...bindings: unknown[]) {
				const stmt = db.prepare(query);
				if (/^\s*(select|with|pragma)/i.test(query)) {
					const rows = stmt.all(...(bindings as never[])) as Array<
						Record<string, unknown>
					>;
					return { toArray: () => rows, one: () => rows[0] };
				}
				stmt.run(...(bindings as never[]));
				return { toArray: () => [], one: () => undefined };
			},
		};
		try {
			const payload = {
				Cellosaurus: {
					"cell-line-list": [
						{
							"xref-list": Array.from({ length: 50 }, (_, i) => ({
								database: "CLO",
								accession: `CLO_${i}`,
							})),
						},
					],
				},
			};
			const res = stageData(payload, realSql);
			expect(res.success).toBe(true);
			expect(res.tier).toBe(1);
			expect(res.failedRows).toBe(0);
			expect(res.tableRowCounts).toEqual({
				cell_line_list: 1,
				"cell_line_list_xref-list": 50,
			});

			// Tier 2 forced on an empty object must not emit `CREATE TABLE ... ()`.
			const tier2Empty = stageData({}, realSql, undefined, { tier: 2 });
			expect(tier2Empty.success).toBe(true);
			expect(tier2Empty.tablesCreated).toEqual(["root_object"]);

			// Virtual columns handles nested-only rows cleanly via _raw_json.
			const vc = storeWithVirtualColumns(
				[{ "xref-list": [{ database: "CLO", accession: "CLO_1" }] }],
				"vc_cell_lines",
				realSql,
			);
			expect(vc.errors).toEqual([]);
			expect(vc.rowCount).toBe(1);
			expect(vc.columnCount).toBe(0);
		} finally {
			db.close();
		}
	});
});
