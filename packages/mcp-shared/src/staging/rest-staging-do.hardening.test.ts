/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
}));
import { RestStagingDO } from "./rest-staging-do";
import { storeRawPayload } from "./payload-store";
import { inferSchema, materializeSchema, type SchemaHints } from "./schema-inference";

function makeRealSqliteEnv() {
	const db = new DatabaseSync(":memory:");
	const exec = (sql: string, ...values: unknown[]) => {
		const stmt = db.prepare(sql);
		const rows =
			(stmt as unknown as { columns(): unknown[] }).columns().length > 0
				? stmt.all(...(values as never[]))
				: (stmt.run(...(values as never[])), []);
		const iter = rows[Symbol.iterator]();
		return {
			toArray: () => rows,
			one: () => rows[0],
			next: () => iter.next(),
			[Symbol.iterator]: () => iter,
		};
	};
	const transactionSync = <T>(run: () => T) => {
		db.exec("BEGIN");
		try {
			const res = run();
			db.exec("COMMIT");
			return res;
		} catch (err) {
			db.exec("ROLLBACK");
			throw err;
		}
	};
	return { db, exec, transactionSync };
}

class HintedTestDO extends RestStagingDO {
	protected override getSchemaHints(): SchemaHints {
		return {
			tableName: "locations",
			indexes: ["name", "country", "latitude", "longitude"],
		};
	}
}

class FailingMaterializeDO extends RestStagingDO {
	protected override getSchemaHints(): SchemaHints {
		return {
			tableName: "broken_table",
		};
	}
}

describe("SQLite-in-DO staging hardening", () => {
	it("filters hints.indexes to columns that exist so missing hinted columns do not abort staging", () => {
		const { db, exec } = makeRealSqliteEnv();
		try {
			const rows = [{ id: 1, temperature: 21.5 }];
			const schema = inferSchema([{ key: "results", rows }], {
				tableName: "locations",
				indexes: ["name", "country", "id"],
			});
			const res = materializeSchema(schema, new Map([["locations", rows]]), { exec });
			expect(res.tablesCreated).toEqual(["locations"]);
			expect(res.totalRows).toBe(1);
			expect(res.failedRows).toBe(0);
		} finally {
			db.close();
		}
	});

	it("preserves case-variant PARENT_ID on child rows as source_parent_id and deduplicates CI column names in child INSERTs", () => {
		const { db, exec } = makeRealSqliteEnv();
		const executedSql: string[] = [];
		const spyingExec = (sql: string, ...values: unknown[]) => {
			executedSql.push(sql);
			return exec(sql, ...values);
		};
		try {
			const rows = [
				{
					parent_code: "P1",
					items: [{ PARENT_ID: "orig-parent", id: "lower", ID: "upper", label: "ok" }],
				},
			];
			const schema = inferSchema([{ key: "records", rows }]);
			const res = materializeSchema(schema, new Map([["records", rows]]), { exec: spyingExec });
			expect(res.failedRows).toBe(0);
			const childRows = db.prepare("SELECT * FROM records_items").all() as Array<Record<string, unknown>>;
			expect(childRows).toHaveLength(1);
			expect(childRows[0].parent_id).toBe(1);
			expect(childRows[0].source_parent_id).toBe("orig-parent");
			expect(childRows[0].id).toBe("lower");
			const childInsert = executedSql.find((s) => s.startsWith('INSERT INTO "records_items"')) ?? "";
			expect(childInsert).not.toContain('"ID"');
		} finally {
			db.close();
		}
	});

	it("preserves accurate parent_id foreign keys when appending a second batch to existing parent/child tables", () => {
		const { db, exec } = makeRealSqliteEnv();
		try {
			const batch1 = [{ code: "A", items: [{ tag: "a1" }] }];
			const batch2 = [{ code: "B", items: [{ tag: "b1" }] }];
			const schema1 = inferSchema([{ key: "orders", rows: batch1 }]);
			const schema2 = inferSchema([{ key: "orders", rows: batch2 }]);

			materializeSchema(schema1, new Map([["orders", batch1]]), { exec });
			materializeSchema(schema2, new Map([["orders", batch2]]), { exec });

			const joined = db
				.prepare(
					"SELECT o.code, i.tag FROM orders o JOIN orders_items i ON i.parent_id = o._rowid ORDER BY o.code",
				)
				.all() as Array<{ code: string; tag: string }>;
			expect(joined).toEqual([
				{ code: "A", tag: "a1" },
				{ code: "B", tag: "b1" },
			]);
		} finally {
			db.close();
		}
	});

	it("does not pollute _inferred_schema with phantom tables when materialization fails and falls back to payloads", async () => {
		const { db, exec, transactionSync } = makeRealSqliteEnv();
		let ready = Promise.resolve();
		let failFirstCreate = true;
		const wrappedExec = (sql: string, ...values: unknown[]) => {
			if (failFirstCreate && /CREATE TABLE IF NOT EXISTS "broken_table"/i.test(sql)) {
				failFirstCreate = false;
				throw new Error("simulated materialization failure");
			}
			return exec(sql, ...values);
		};
		const ctx = {
			storage: { sql: { exec: wrappedExec }, transactionSync },
			blockConcurrencyWhile: (fn: () => Promise<void>) => {
				ready = fn();
				return ready;
			},
		};
		const store = new FailingMaterializeDO(ctx as unknown as DurableObjectState, {} as never);
		await ready;

		try {
			const resp = await store.fetch(
				new Request("http://do/process", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ data: { results: [{ id: 1, v: "hello" }] } }),
				}),
			);
			const body = (await resp.json()) as { success: boolean; tables_created: string[] };
			expect(body.success).toBe(true);
			expect(body.tables_created).toEqual(["payloads"]);

			const row = db
				.prepare("SELECT schema_json FROM _inferred_schema WHERE id = 1")
				.get() as { schema_json: string } | undefined;
			expect(row).toBeUndefined();
		} finally {
			db.close();
		}
	});

	it("stages open-meteo-style payloads when hinted index columns are absent", async () => {
		const { db, exec, transactionSync } = makeRealSqliteEnv();
		let ready = Promise.resolve();
		const ctx = {
			storage: { sql: { exec }, transactionSync },
			blockConcurrencyWhile: (fn: () => Promise<void>) => {
				ready = fn();
				return ready;
			},
		};
		const store = new HintedTestDO(ctx as unknown as DurableObjectState, {} as never);
		await ready;
		try {
			const resp = await store.fetch(
				new Request("http://do/process", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ data: { results: [{ id: 1, metric: "ok" }] } }),
				}),
			);
			const body = (await resp.json()) as { success: boolean; tables_created: string[] };
			expect(body.success).toBe(true);
			expect(body.tables_created).toEqual(["locations"]);

			// /list on fresh DO returns success: true with empty list, and /register validates both fields
			const badReg1 = await store.fetch(
				new Request("http://do/register", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ session_id: "s1" }),
				}),
			);
			expect(badReg1.status).toBe(400);
			const badReg2 = await store.fetch(
				new Request("http://do/register", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ data_access_id: "d1" }),
				}),
			);
			expect(badReg2.status).toBe(400);

			const emptyDatasets = await store.fetch(new Request("http://do/list"));
			expect(await emptyDatasets.json()).toEqual({ success: true, datasets: [] });

			const unknownFs = await store.fetch(
				new Request("http://do/fs/nonexistent", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				}),
			);
			expect(unknownFs.status).toBe(404);
			expect(await unknownFs.json()).toMatchObject({ success: false });
		} finally {
			db.close();
		}
	});

	it("classifies mixed integer+float columns as REAL, deduplicates case-variant indexes, and creates payloads table on storeRawPayload", async () => {
		const schema = inferSchema(
			[
				{
					key: "scores",
					rows: [
						{ gene: "TP53", val: 1 },
						{ gene: "BRAF", val: 2.5 },
					],
				},
			],
			{ indexes: ["Gene", "gene", "nonexistent_col"] },
		);
		const valCol = schema.tables[0].columns.find((c) => c.name === "val");
		expect(valCol?.type).toBe("REAL");
		expect(schema.tables[0].indexes).toEqual(["Gene"]);

		const { db, exec } = makeRealSqliteEnv();
		try {
			// Directly passing an unfiltered schema with absent & duplicate indexes into materializeSchema must not fail
			const rawSchema = {
				...schema,
				tables: [
					{
						...schema.tables[0],
						indexes: ["gene", "GENE", "missing_col"],
					},
				],
			};
			const rowsByKey = new Map<string, unknown[]>([
				["scores", [{ gene: "TP53", val: 1 }, { gene: "BRAF", val: 2.5 }]],
			]);
			const res = materializeSchema(rawSchema, rowsByKey, { exec });
			expect(res.totalRows).toBe(2);

			// storeRawPayload on a fresh DB must create the payloads table and persist the row
			const fallback = await storeRawPayload(
				{ exec },
				{ smartJsonStringify: async (d) => JSON.stringify(d) },
				{ raw: "value" },
				"schema_error",
			);
			expect(fallback).toEqual({
				tableCount: 1,
				totalRows: 1,
				tablesCreated: ["payloads"],
				fallbackReason: "schema_error",
			});
		} finally {
			db.close();
		}
	});

	it("round-trips a 0-scalar-column parent table through /process, /schema, profiling, SchemaValidator, and /query JOIN", async () => {
		const { db, exec, transactionSync } = makeRealSqliteEnv();
		let ready = Promise.resolve();
		const ctx = {
			storage: { sql: { exec }, transactionSync },
			blockConcurrencyWhile: (fn: () => Promise<void>) => {
				ready = fn();
				return ready;
			},
		};
		const store = new RestStagingDO(ctx as unknown as DurableObjectState, {} as never);
		await ready;
		try {
			const payload = {
				Cellosaurus: {
					"cell-line-list": [
						{
							"xref-list": [
								{ database: "CLO", accession: "CLO_0001" },
								{ database: "DepMap", accession: "ACH-0001" },
							],
						},
					],
				},
			};
			const processResp = await store.fetch(
				new Request("http://do/process", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ data: payload }),
				}),
			);
			const processBody = (await processResp.json()) as Record<string, any>;
			expect(processBody.success).toBe(true);
			expect(processBody.staging_warnings).toBeUndefined();
			expect(processBody.tables_created).toEqual([
				"cell_line_list",
				"cell_line_list_xref-list",
			]);
			expect(processBody.table_row_counts).toEqual({
				cell_line_list: 1,
				"cell_line_list_xref-list": 2,
			});

			const schemaResp = await store.fetch(new Request("http://do/schema"));
			const schemaBody = (await schemaResp.json()) as Record<string, any>;
			expect(schemaBody.success).toBe(true);
			expect(schemaBody.schema.tables.cell_line_list).toEqual({
				row_count: 1,
				columns: [
					{ name: "_rowid", type: "INTEGER", not_null: false, primary_key: true },
				],
			});
			expect(schemaBody.schema.tables["cell_line_list_xref-list"].row_count).toBe(2);
			const joinSql = schemaBody.schema.relationships[0].join_sql as string;

			// Execute the exact emitted join_sql through /query (including SchemaValidator + count_total).
			const queryResp = await store.fetch(
				new Request("http://do/query", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ sql: `${joinSql} ORDER BY c._rowid`, count_total: true }),
				}),
			);
			const queryBody = (await queryResp.json()) as Record<string, any>;
			expect(queryBody.success, JSON.stringify(queryBody)).toBe(true);
			expect(queryBody.row_count).toBe(2);
			expect(queryBody.results.map((r: Record<string, unknown>) => r.accession)).toEqual([
				"CLO_0001",
				"ACH-0001",
			]);
		} finally {
			db.close();
		}
	});
});
