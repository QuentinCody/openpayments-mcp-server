import { describe, it, expect } from "vitest";
import { SchemaValidator, type SchemaValidationResult } from "./schema-validator";
import type { InferredSchema } from "./schema-to-ddl";

const testSchema: InferredSchema = {
	tables: [
		{
			name: "variants",
			columns: [
				{ name: "gene", type: "TEXT" },
				{ name: "clinical_status", type: "TEXT" },
				{ name: "position", type: "INTEGER" },
				{ name: "score", type: "REAL" },
			],
			indexes: [],
		},
		{
			name: "studies",
			columns: [
				{ name: "id", type: "TEXT" },
				{ name: "title", type: "TEXT" },
				{ name: "status", type: "TEXT" },
				{ name: "enrollment", type: "INTEGER" },
			],
			indexes: [],
		},
	],
};

describe("SchemaValidator", () => {
	const validator = new SchemaValidator(testSchema);

	describe("valid queries", () => {
		it("passes valid SELECT with known columns", () => {
			const result = validator.validate(
				"SELECT gene, clinical_status FROM variants LIMIT 10",
			);
			expect(result.valid).toBe(true);
			expect(result.diagnostics).toHaveLength(0);
		});

		it("passes SELECT * queries", () => {
			const result = validator.validate("SELECT * FROM variants");
			expect(result.valid).toBe(true);
		});

		it("passes queries with known table names", () => {
			const result = validator.validate(
				"SELECT title FROM studies WHERE status = 'active'",
			);
			expect(result.valid).toBe(true);
		});

		it("passes queries referencing id column", () => {
			const result = validator.validate(
				"SELECT id, gene FROM variants LIMIT 5",
			);
			expect(result.valid).toBe(true);
		});
	});

	describe("column typo detection", () => {
		it("catches misspelled column name with suggestion", () => {
			const result = validator.validate(
				"SELECT clincal_status FROM variants",
			);
			expect(result.valid).toBe(false);
			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].message).toBe(
				"unknown column 'clincal_status'",
			);
			expect(result.diagnostics[0].help).toBe(
				"did you mean 'clinical_status'?",
			);
			expect(result.diagnostics[0].kind).toBe("unknown_column");
		});

		it("catches another column typo", () => {
			const result = validator.validate(
				"SELECT gen FROM variants",
			);
			expect(result.valid).toBe(false);
			expect(result.diagnostics[0].help).toContain("gene");
		});

		it("catches column typo in WHERE clause", () => {
			const result = validator.validate(
				"SELECT * FROM variants WHERE clincal_status = 'active'",
			);
			expect(result.valid).toBe(false);
			expect(result.diagnostics[0].help).toContain("clinical_status");
		});
	});

	describe("table typo detection", () => {
		it("catches misspelled table name with suggestion", () => {
			const result = validator.validate(
				"SELECT * FROM varients",
			);
			expect(result.valid).toBe(false);
			expect(result.diagnostics[0].message).toBe(
				"unknown table 'varients'",
			);
			expect(result.diagnostics[0].help).toBe(
				"did you mean 'variants'?",
			);
			expect(result.diagnostics[0].kind).toBe("unknown_table");
		});

		it("catches misspelled second table in a multi-table JOIN and lowercase FROM/JOIN", () => {
			const result = validator.validate(
				"select v.gene from variants v join studys s on s.id = v.id",
			);
			expect(result.valid).toBe(false);
			expect(result.diagnostics).toEqual([
				expect.objectContaining({
					kind: "unknown_table",
					message: "unknown table 'studys'",
					help: "did you mean 'studies'?",
				}),
			]);
		});

		it("strips multiple string literals and comments without misreporting typos inside them", () => {
			const result = validator.validate(
				"SELECT gene, score FROM variants /* varients */ WHERE gene = 'gen' AND clinical_status = 'clincal_status' /* studys */ -- gen\n-- clincal_status",
			);
			expect(result.valid).toBe(true);
		});

		it("does not misreport a valid table name that is close to a column name", () => {
			const closeValidator = new SchemaValidator({
				tables: [
					{
						name: "genes",
						columns: [{ name: "gene", type: "TEXT" }],
						indexes: [],
					},
				],
			});
			expect(closeValidator.validate("SELECT gene FROM genes").valid).toBe(true);
		});

		it("picks the closest Levenshtein match when multiple candidates are within threshold", () => {
			const multiValidator = new SchemaValidator({
				tables: [
					{
						name: "items",
						columns: [
							{ name: "alpha_name", type: "TEXT" },
							{ name: "score", type: "REAL" },
							{ name: "scope", type: "TEXT" },
							{ name: "scorn", type: "TEXT" },
						],
						indexes: [],
					},
				],
			});
			const res = multiValidator.validate("SELECT scorx FROM items WHERE scor = 1");
			expect(res.valid).toBe(false);
			// "scor" is edit distance 1 from "score" (and 2 from "scope"/"scorn")
			expect(res.diagnostics.some((d) => d.help === "did you mean 'score'?")).toBe(true);
		});
	});

	describe("no false positives", () => {
		it("accepts implicit table aliases while still checking qualified column typos", () => {
			expect(validator.validate("SELECT v.gene, s.title FROM variants v JOIN studies s ON s.id=v.id").valid).toBe(true);
			expect(validator.validate('SELECT v.gene FROM "variants" v').valid).toBe(true);
			expect(validator.validate("SELECT v.gen FROM variants v").diagnostics).toEqual([
				expect.objectContaining({kind: "unknown_column", message: "unknown column 'gen'"}),
			]);
			expect(validator.validate("SELECT gene FROM variants WHERE gen='x'").valid).toBe(false);
		});

		it("does not flag aliases", () => {
			const result = validator.validate(
				"SELECT COUNT(*) as total FROM variants",
			);
			// 'total' is an alias — should not be flagged since no close match
			expect(result.valid).toBe(true);
		});

		it("does not flag SQL functions", () => {
			const result = validator.validate(
				"SELECT COUNT(gene), MAX(score) FROM variants",
			);
			expect(result.valid).toBe(true);
		});

		it("does not flag string literals", () => {
			const result = validator.validate(
				"SELECT * FROM variants WHERE gene = 'BRCA1'",
			);
			expect(result.valid).toBe(true);
		});
	});

	describe("formatErrorMessage", () => {
		it("formats single error with help", () => {
			const result: SchemaValidationResult = {
				valid: false,
				diagnostics: [
					{
						severity: "error",
						message: "unknown column 'nme'",
						help: "did you mean 'name'?",
						kind: "unknown_column",
					},
				],
			};
			expect(SchemaValidator.formatErrorMessage(result)).toBe(
				"unknown column 'nme' (did you mean 'name'?)",
			);
		});

		it("joins multiple diagnostics", () => {
			const result: SchemaValidationResult = {
				valid: false,
				diagnostics: [
					{
						severity: "error",
						message: "unknown table 'usr'",
						kind: "unknown_table",
					},
					{
						severity: "error",
						message: "unknown column 'nme'",
						help: "did you mean 'name'?",
						kind: "unknown_column",
					},
				],
			};
			expect(SchemaValidator.formatErrorMessage(result)).toBe(
				"unknown table 'usr'; unknown column 'nme' (did you mean 'name'?)",
			);
		});

		it("returns empty for valid result", () => {
			expect(
				SchemaValidator.formatErrorMessage({ valid: true, diagnostics: [] }),
			).toBe("");
		});
	});
});
