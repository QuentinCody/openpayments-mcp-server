import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { detectArrays, inferSchema, materializeSchema } from "./schema-inference";

const tableOf = (rows: unknown[], hints?: Parameters<typeof inferSchema>[1]) =>
	inferSchema([{ key: "items", rows }], hints).tables;

/** Present a node:sqlite DB through the DO `exec(query, ...bindings)` surface,
 *  then round-trip JSON through detectArrays → inferSchema → materializeSchema. */
function materializeRoundTrip(data: unknown) {
	const db = new DatabaseSync(":memory:");
	const sql = {
		exec(query: string, ...bindings: unknown[]) {
			const stmt = db.prepare(query);
			if (/^\s*(select|with|pragma)/i.test(query)) {
				const rows = stmt.all(...(bindings as never[]));
				return { toArray: () => rows, one: () => rows[0] };
			}
			stmt.run(...(bindings as never[]));
			return { toArray: () => [], one: () => undefined };
		},
	};
	const arrays = detectArrays(data);
	const schema = inferSchema(arrays);
	const rows = new Map<string, unknown[]>();
	for (const t of schema.tables.filter((t) => !t.childOf)) {
		rows.set(t.name, (arrays.find((a) => a.key === t.name) ?? arrays[0])?.rows ?? []);
	}
	const result = materializeSchema(schema, rows, sql);
	return { db, sql, result };
}

describe("materializeSchema — value coercion & identifiers", () => {
	it("stores a boolean as 0/1 instead of silently dropping the row", () => {
		// SQLite's binder rejects a JS boolean; the whole INSERT used to throw and
		// the record vanished (failedRows++). The record must survive.
		const { sql, result } = materializeRoundTrip({
			data: [{ gene: "BRCA1", pathogenic: true, benign: false }],
		});
		expect(result.totalRows).toBe(1);
		expect(result.failedRows).toBe(0);
		const [row] = sql.exec("SELECT gene, pathogenic, benign FROM data").toArray() as Array<
			Record<string, unknown>
		>;
		expect(row).toMatchObject({ gene: "BRCA1", pathogenic: 1, benign: 0 });
	});

	it("does not crash on case-colliding JSON keys (SQLite is case-insensitive)", () => {
		// `{id, ID}` in one record made CREATE TABLE throw "duplicate column name"
		// and lose the WHOLE table. Now it materializes (keeping the first).
		const { sql, result } = materializeRoundTrip({
			data: [{ id: 1, ID: "GENE1", symbol: "BRCA1" }],
		});
		expect(result.totalRows).toBe(1);
		const rows = sql.exec("SELECT * FROM data").toArray() as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(1);
		expect(rows[0].symbol).toBe("BRCA1"); // the distinct field survives
	});

	it("stages nested-only parent rows with 0 scalar columns via DEFAULT VALUES and preserves all child FKs", () => {
		// Wave 6 Cellosaurus fields="dr" shape: every parent property is an object
		// array extracted into a child table, leaving 0 inferred scalar columns on
		// the parent table (only synthetic `_rowid INTEGER PRIMARY KEY AUTOINCREMENT`).
		const xrefs = Array.from({ length: 500 }, (_, i) => ({
			database: i % 2 === 0 ? "CLO" : "DepMap",
			category: "Cell line ontologies",
			accession: `ACC_${String(i + 1).padStart(4, "0")}`,
		}));
		const payload = {
			Cellosaurus: {
				"cell-line-list": [{ "xref-list": xrefs }],
			},
		};
		const db = new DatabaseSync(":memory:");
		try {
			const sql = {
				exec(query: string, ...bindings: unknown[]) {
					const stmt = db.prepare(query);
					if (/^\s*(select|with|pragma)/i.test(query)) {
						const rows = stmt.all(...(bindings as never[]));
						return { toArray: () => rows, one: () => rows[0] };
					}
					stmt.run(...(bindings as never[]));
					return { toArray: () => [], one: () => undefined };
				},
			};
			const arrays = detectArrays(payload.Cellosaurus);
			const schema = inferSchema(arrays, { tableName: "cell_lines" });
			expect(schema.tables[0]).toMatchObject({ name: "cell_lines", columns: [] });
			expect(schema.tables[1].name).toBe("cell_lines_xref-list");

			const rows = new Map<string, unknown[]>([["cell_lines", arrays[0].rows]]);
			const result = materializeSchema(schema, rows, sql);
			expect(result.failedRows).toBe(0);
			expect(result.warnings).toEqual([]);
			expect(result.totalRows).toBe(501);
			expect(result.tableRowCounts).toEqual({
				cell_lines: 1,
				"cell_lines_xref-list": 500,
			});

			const parents = sql.exec("SELECT _rowid FROM cell_lines").toArray();
			expect(parents).toEqual([{ _rowid: 1 }]);
			const joinedCount = sql
				.exec(
					'SELECT COUNT(*) AS n FROM cell_lines p JOIN "cell_lines_xref-list" c ON c.parent_id = p._rowid',
				)
				.one();
			expect(joinedCount).toEqual({ n: 500 });

			// Appending a second batch keeps parent_id aligned with AUTOINCREMENT _rowid.
			const batch2 = [{ "xref-list": [{ database: "BTO", category: "Anatomy", accession: "BTO_9" }] }];
			const result2 = materializeSchema(
				schema,
				new Map<string, unknown[]>([["cell_lines", batch2]]),
				sql,
			);
			expect(result2.failedRows).toBe(0);
			const byParent = sql
				.exec(
					'SELECT parent_id, COUNT(*) AS n FROM "cell_lines_xref-list" GROUP BY parent_id ORDER BY parent_id',
				)
				.toArray();
			expect(byParent).toEqual([
				{ parent_id: 1, n: 500 },
				{ parent_id: 2, n: 1 },
			]);
		} finally {
			db.close();
		}
	});

	it("stages 3-level nested-only hierarchy (0-scalar parent -> child -> grandchild) and 0-column child schemas cleanly", () => {
		// Cellosaurus fields="st" shape: parent only has str-list.marker-list -> marker-data-list
		const { sql, result } = materializeRoundTrip({
			Cellosaurus: {
				"cell-line-list": [
					{
						"str-list": {
							"marker-list": [
								{
									id: "TH01",
									"marker-data-list": [
										{ "marker-alleles": "9.3" },
										{ "marker-alleles": "6,9.3" },
									],
								},
							],
						},
					},
				],
			},
		});
		expect(result.failedRows).toBe(0);
		expect(result.warnings).toEqual([]);
		expect(result.tableRowCounts).toEqual({
			cell_line_list: 1,
			"cell_line_list_str-list_marker-list": 1,
			"cell_line_list_str-list_marker-list_marker-data-list": 2,
		});
		const alleles = sql
			.exec(
				'SELECT g."marker-alleles" FROM cell_line_list p JOIN "cell_line_list_str-list_marker-list" c ON c.parent_id = p._rowid JOIN "cell_line_list_str-list_marker-list_marker-data-list" g ON g.parent_id = c._rowid ORDER BY g._rowid',
			)
			.toArray();
		expect(alleles).toEqual([
			{ "marker-alleles": "9.3" },
			{ "marker-alleles": "6,9.3" },
		]);

		// Defensive: hand-crafted schema where a child table also has 0 columns.
		const db = new DatabaseSync(":memory:");
		try {
			const exec = (query: string, ...bindings: unknown[]) => {
				const stmt = db.prepare(query);
				if (/^\s*(select|with|pragma)/i.test(query)) {
					const rows = stmt.all(...(bindings as never[]));
					return { toArray: () => rows, one: () => rows[0] };
				}
				stmt.run(...(bindings as never[]));
				return { toArray: () => [], one: () => undefined };
			};
			const customRes = materializeSchema(
				{
					tables: [
						{ name: "p", columns: [], indexes: [] },
						{
							name: "p_kids",
							columns: [],
							indexes: [],
							childOf: { parentTable: "p", fkColumn: "parent_id", sourceColumn: "kids" },
						},
					],
				},
				new Map([["p", [{ kids: [{}] }]]]),
				{ exec },
			);
			expect(customRes.failedRows).toBe(0);
			expect(customRes.tableRowCounts).toEqual({ p: 1, p_kids: 1 });
		} finally {
			db.close();
		}
	});
});

describe("inferSchema", () => {
	it("skips empty arrays and sanitizes table names", () => {
		expect(inferSchema([{ key: "items", rows: [] }]).tables).toEqual([]);
		const [table] = inferSchema([
			{ key: "My-Items!", rows: [{ a: 1 }] },
		]).tables;
		expect(table.name).toBe("my_items");
	});

	it("infers scalar column types and flattens nested objects", () => {
		const [table] = tableOf([
			{ name: "x", count: 2, ratio: 0.5, user: { name: "u" } },
		]);
		const byName = Object.fromEntries(
			table.columns.map((c) => [c.name, c.type]),
		);
		expect(byName.name).toBe("TEXT");
		expect(byName.count).toBe("INTEGER");
		expect(byName.ratio).toBe("REAL");
		expect(byName.user_name).toBe("TEXT");
	});

	it("emits one table per fixed tableName hint even with multiple arrays", () => {
		const result = inferSchema(
			[
				{ key: "alpha", rows: [{ a: 1 }] },
				{ key: "beta", rows: [{ b: 2 }] },
			],
			{ tableName: "fixed" },
		);
		expect(result.tables.map((t) => t.name)).toEqual(["fixed"]);
		expect(result.tables[0].columns.map((c) => c.name)).toEqual(["a"]);
	});

	it("honors exclude and columnTypes hints", () => {
		const [table] = tableOf([{ keep: "x", drop: "y" }], {
			exclude: ["drop"],
			columnTypes: { keep: "INTEGER" },
		});
		expect(table.columns).toEqual([{ name: "keep", type: "INTEGER" }]);
	});

	it("accepts only the engine's own column types from a hint, so a hint cannot add SQL", () => {
		// A client sends schema_hints; the type goes into CREATE TABLE without quotes.
		const [table] = tableOf([{ a: 1, b: "x", c: 2 }], {
			columnTypes: { a: " real ", b: "TEXT); DROP TABLE payloads; --", c: 7 as never },
		});
		expect(table.columns).toEqual([
			{ name: "a", type: "REAL" },
			{ name: "b", type: "TEXT" },
			{ name: "c", type: "INTEGER" },
		]);
	});

	it("keeps a BLOB hint, which servers use to store mixed native values unchanged", () => {
		// medical-coding stages add_dt as "20050101" (text) and 20050101 (number) in one column.
		const [table] = tableOf([{ add_dt: "20050101" }, { add_dt: 20050101 }], { columnTypes: { add_dt: "blob" } });
		expect(table.columns).toEqual([{ name: "add_dt", type: "BLOB" }]);
	});

	it("marks scalar-array columns as pipe-delimited TEXT", () => {
		const [table] = tableOf([{ tags: ["a", "b"] }, { tags: ["c"] }]);
		expect(table.columns[0]).toMatchObject({
			name: "tags",
			type: "TEXT",
			pipeDelimited: true,
		});
	});

	it("extracts object arrays into child tables with childOf metadata", () => {
		const tables = tableOf([
			{ id: 1, entries: [{ sku: "x", qty: 1 }] },
			{ id: 2, entries: [{ sku: "y", qty: 2 }] },
		]);
		expect(tables).toHaveLength(2);
		const child = tables[1];
		expect(child.childOf).toMatchObject({
			parentTable: "items",
			fkColumn: "parent_id",
			sourceColumn: "entries",
		});
		// the source column no longer appears on the parent
		expect(tables[0].columns.some((c) => c.name === "entries")).toBe(false);
	});

	it("keeps a column as JSON when listed in skipChildTables", () => {
		const tables = tableOf(
			[
				{ id: 1, entries: [{ sku: "x" }] },
				{ id: 2, entries: [{ sku: "y" }] },
			],
			{ skipChildTables: ["entries"] },
		);
		expect(tables).toHaveLength(1);
		const entries = tables[0].columns.find((c) => c.name === "entries");
		expect(entries?.type).toBe("JSON");
	});

	it("keeps only composite indexes whose columns all exist", () => {
		const [table] = tableOf([{ a: 1, b: 2 }], {
			compositeIndexes: [
				["a", "b"],
				["a", "missing"],
			],
		});
		expect(table.compositeIndexes).toEqual([["a", "b"]]);
	});

	it("auto-indexes identifier-like columns", () => {
		const [table] = tableOf([{ gene_id: "ENSG1", label: "x" }]);
		expect(table.indexes).toContain("gene_id");
	});

	it("caps wide tables by demoting extra columns into _overflow JSON", () => {
		// 210 columns -> 199 kept + _overflow; 11 demoted names, shape shows 5 + "+6 more"
		const wide = Object.fromEntries(
			Array.from({ length: 210 }, (_, i) => [`c${i}`, i]),
		);
		const [table] = tableOf([wide]);
		expect(table.columns.length).toBe(200);
		const overflow = table.columns[table.columns.length - 1];
		expect(overflow.name).toBe("_overflow");
		expect(overflow.type).toBe("JSON");
		expect(overflow.jsonShape).toContain("c199");
		expect(overflow.jsonShape).toContain("+6 more");
	});
});
