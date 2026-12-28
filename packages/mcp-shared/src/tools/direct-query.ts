/**
 * Direct SQL query tool for V8 isolates.
 *
 * Provides a fast read-only SQL path (`__query`, `__query_batch`) that
 * bypasses full tool dispatch overhead. Hidden from MCP clients —
 * only callable from coordination scripts via the codemode proxy.
 *
 * Security layers:
 *   1. Read-only enforcement (SELECT/WITH only, no write keywords, no semicolons)
 *   2. Table deny list (system tables, sensitive tables)
 *   3. Sensitive column redaction
 *   4. Lossless row-count and result-size gates (reject whole results; never trim)
 */

import { z } from "zod";
import type { ToolEntry } from "../registry/types";
import { blankQuotedLiterals, endOfQuoted } from "../staging/sql-lex";
import { executeSql } from "./sql-helpers";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const MAX_ROWS = 500;
const MAX_RESULT_BYTES = 1_000_000; // 1 MB
const MAX_BATCH_QUERIES = 20;

/**
 * Tables that should never be accessible via direct query.
 * Extend this set for tables containing secrets or PII.
 */
export const DENIED_TABLES = new Set([
	// SQLite system tables
	"sqlite_master",
	"sqlite_schema",
	"sqlite_sequence",
	"sqlite_stat1",
	"sqlite_stat4",
]);

/**
 * Column names whose values are replaced with "[REDACTED]" in results.
 * Applied globally across all tables (SQLite JOINs return flat column names).
 */
export const REDACTED_COLUMNS = new Set([
	"credential_hash",
	"session_token",
	"identity_email",
]);

// ---------------------------------------------------------------------------
// Security validation
// ---------------------------------------------------------------------------

const BLOCKED_KEYWORDS = [
	/\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT)\b/i,
	/\b(CREATE|DROP|ALTER|RENAME)\b/i,
	/\b(ATTACH|DETACH|LOAD_EXTENSION)\b/i,
	/\b(PRAGMA)\b/i,
	/\b(VACUUM|REINDEX)\b/i,
	/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i,
];

/**
 * Strip all SQL comments (single-line `--` and block comments) outside quoted
 * literals/identifiers. Applied before keyword checks to prevent bypass via
 * comment injection.
 */
export function stripComments(sql: string): string {
	let out = "";
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
			const end = endOfQuoted(sql, i);
			out += sql.slice(i, end);
			i = end;
			continue;
		}
		if (ch === "-" && sql[i + 1] === "-") {
			while (i < sql.length && sql[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && sql[i + 1] === "*") {
			const closeIdx = sql.indexOf("*/", i + 2);
			const end = closeIdx === -1 ? sql.length : closeIdx + 2;
			const prev = out.length > 0 ? out[out.length - 1] : " ";
			const next = end < sql.length ? sql[end] : " ";
			// Preserve token boundary if the comment separated two adjacent non-whitespace chars
			if (/\S/.test(prev) && /\S/.test(next)) {
				out += " ";
			}
			i = end;
			continue;
		}
		out += ch;
		i++;
	}
	return out.trim();
}

/**
 * Strict read-only validation for direct queries.
 * More restrictive than `isReadOnly()` in sql-helpers — blocks PRAGMA and EXPLAIN,
 * enforces SELECT/WITH prefix, and scans for all write keywords.
 */
export function isStrictReadOnly(sql: string): {
	valid: boolean;
	error?: string;
} {
	const stripped = stripComments(sql);

	if (!stripped) {
		return { valid: false, error: "Empty query" };
	}

	const code = blankQuotedLiterals(stripped);

	// Reject multi-statement queries
	if (code.includes(";")) {
		return { valid: false, error: "Multi-statement queries are not allowed" };
	}

	// Must start with SELECT or WITH (for CTEs)
	if (!/^(SELECT|WITH)\b/i.test(code)) {
		return { valid: false, error: "Query must start with SELECT or WITH" };
	}

	for (const pattern of BLOCKED_KEYWORDS) {
		if (pattern.test(code)) {
			return { valid: false, error: "Query contains blocked keyword" };
		}
	}

	return { valid: true };
}

const FROM_CLAUSE_STOP_KEYWORDS = new Set([
	"WHERE",
	"JOIN",
	"INNER",
	"LEFT",
	"RIGHT",
	"FULL",
	"CROSS",
	"NATURAL",
	"ON",
	"USING",
	"GROUP",
	"HAVING",
	"ORDER",
	"LIMIT",
	"OFFSET",
	"UNION",
	"INTERSECT",
	"EXCEPT",
	"WINDOW",
	"VALUES",
	"SET",
	"SELECT",
	"FROM",
]);

function blankSingleQuotedStrings(sql: string): string {
	let out = "";
	let i = 0;
	while (i < sql.length) {
		if (sql[i] === "'") {
			const end = endOfQuoted(sql, i);
			out += " ".repeat(end - i);
			i = end;
			continue;
		}
		if (sql[i] === '"' || sql[i] === "`" || sql[i] === "[") {
			const end = endOfQuoted(sql, i);
			out += sql.slice(i, end);
			i = end;
			continue;
		}
		out += sql[i];
		i++;
	}
	return out;
}

function skipWs(s: string, pos: number): number {
	let i = pos;
	while (i < s.length && /\s/.test(s[i])) i++;
	return i;
}

function skipBalancedParens(s: string, pos: number): number {
	if (s[pos] !== "(") return pos;
	let depth = 0;
	let i = pos;
	while (i < s.length) {
		const ch = s[i];
		if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
			i = endOfQuoted(s, i);
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return i;
}

function readSqlIdentifier(
	s: string,
	pos: number,
): { name: string; next: number } | null {
	const i = skipWs(s, pos);
	if (i >= s.length) return null;
	const ch = s[i];
	if (ch === '"' || ch === "`") {
		const end = endOfQuoted(s, i);
		const inner =
			end > i + 1 && s[end - 1] === ch
				? s.slice(i + 1, end - 1).replaceAll(ch + ch, ch)
				: s.slice(i + 1, end);
		return { name: inner.toLowerCase(), next: end };
	}
	if (ch === "[") {
		const end = endOfQuoted(s, i);
		const inner =
			end > i + 1 && s[end - 1] === "]"
				? s.slice(i + 1, end - 1)
				: s.slice(i + 1, end);
		return { name: inner.toLowerCase(), next: end };
	}
	const m = /^[A-Za-z_]\w*/.exec(s.slice(i));
	if (!m) return null;
	return { name: m[0].toLowerCase(), next: i + m[0].length };
}

function readTableReference(
	s: string,
	pos: number,
	tables: Set<string>,
): number {
	const first = readSqlIdentifier(s, pos);
	if (!first) return pos;
	tables.add(first.name);
	let i = skipWs(s, first.next);
	if (s[i] === ".") {
		const second = readSqlIdentifier(s, i + 1);
		if (second) {
			tables.add(second.name);
			i = second.next;
		}
	}
	return i;
}

/**
 * Extract all table names referenced in a SQL query.
 * Matches tables after FROM (including comma-separated table lists) and JOIN
 * keywords across all SQLite identifier quoting styles (`"..."`, `[...]`,
 * `` `...` ``, and bare identifiers), including schema-qualified names.
 */
export function extractTableNames(sql: string): Set<string> {
	const stripped = blankSingleQuotedStrings(stripComments(sql));
	const tables = new Set<string>();

	for (const match of stripped.matchAll(/\b(FROM|JOIN)\b/gi)) {
		const kw = match[1].toUpperCase();
		let i = (match.index ?? 0) + match[0].length;
		if (kw === "JOIN") {
			i = skipWs(stripped, i);
			if (stripped[i] !== "(") {
				readTableReference(stripped, i, tables);
			}
			continue;
		}

		// Parse FROM clause, including comma-separated tables (e.g. FROM a, [sqlite_master])
		while (i < stripped.length) {
			i = skipWs(stripped, i);
			if (i >= stripped.length || stripped[i] === ")") break;

			if (stripped[i] === "(") {
				i = skipBalancedParens(stripped, i);
			} else {
				const next = readTableReference(stripped, i, tables);
				if (next === i) break;
				i = skipWs(stripped, next);
				if (stripped[i] === "(") {
					// Table-valued function arguments
					i = skipBalancedParens(stripped, i);
				}
			}

			// Optional alias (`AS alias` or bare `alias`) before comma or next clause
			i = skipWs(stripped, i);
			const asMatch = /^AS\b/i.exec(stripped.slice(i));
			if (asMatch) {
				const alias = readSqlIdentifier(stripped, i + asMatch[0].length);
				if (alias) i = alias.next;
			} else if (i < stripped.length && stripped[i] !== "," && stripped[i] !== ")") {
				const peek = readSqlIdentifier(stripped, i);
				if (peek && !FROM_CLAUSE_STOP_KEYWORDS.has(peek.name.toUpperCase())) {
					i = peek.next;
				}
			}

			i = skipWs(stripped, i);
			if (stripped[i] === ",") {
				i++;
				continue;
			}
			break;
		}
	}
	return tables;
}

/**
 * Validate that all referenced tables are allowed.
 */
export function validateTableAccess(
	tables: Set<string>,
	deniedTables: Set<string> = DENIED_TABLES,
): { valid: boolean; error?: string } {
	for (const table of tables) {
		if (deniedTables.has(table)) {
			return { valid: false, error: `Access denied to table: ${table}` };
		}
	}
	return { valid: true };
}

/**
 * Replace sensitive column values with "[REDACTED]" (case-insensitive).
 */
export function redactRow(
	row: Record<string, unknown>,
	redactedColumns: Set<string> = REDACTED_COLUMNS,
): Record<string, unknown> {
	const redactedLower = new Set(
		Array.from(redactedColumns, (c) => c.toLowerCase()),
	);
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row)) {
		result[key] = redactedLower.has(key.toLowerCase()) ? "[REDACTED]" : value;
	}
	return result;
}

/**
 * Append a LIMIT clause if the query doesn't already have one.
 * Uses MAX_ROWS + 1 so we can detect truncation.
 *
 * Operates on comment-stripped SQL to prevent bypass via trailing comments
 * (which would swallow the appended clause). Also detects parameterized
 * limits (`LIMIT ?`) to avoid appending a conflicting second LIMIT.
 */
export function ensureLimit(sql: string, maxRows: number = MAX_ROWS): string {
	const stripped = stripComments(sql);
	if (/\bLIMIT\s+(\d+|\?)/i.test(stripped)) {
		return stripped;
	}
	return `${stripped} LIMIT ${maxRows + 1}`;
}

function rowBoundError(actualRows: number): Record<string, unknown> {
	return {
		error:
			`Query crossed the ${MAX_ROWS}-row safety bound. No partial rows were returned. ` +
			"Add an explicit LIMIT or a narrower predicate to request an intentional complete view.",
		error_code: "LOSSLESS_QUERY_BOUND_REQUIRED",
		observed_rows: actualRows,
		returned_rows: 0,
	};
}

function resultSizeError(actualBytes: number): Record<string, unknown> {
	return {
		error:
			`Query result is ${actualBytes} bytes, over the ${MAX_RESULT_BYTES}-byte direct-query limit. ` +
			"No partial rows were returned; narrow the query or use staged workspace access.",
		error_code: "QUERY_TOO_LARGE",
		observed_bytes: actualBytes,
		returned_rows: 0,
	};
}

// ---------------------------------------------------------------------------
// Tool entries
// ---------------------------------------------------------------------------

const sqlParam = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const directQueryTools: ToolEntry[] = [
	{
		name: "__query",
		description:
			"Execute a read-only SQL query against the database. Internal — only callable from V8 isolates.",
		hidden: true,
		schema: {
			sql: z.string().describe("SQL SELECT statement with ? placeholders"),
			params: z
				.array(sqlParam)
				.optional()
				.describe("Parameter values for ? placeholders"),
		},
		handler: async (input, ctx) => {
			const { sql: querySql, params } = input as {
				sql: string;
				params?: (string | number | boolean | null)[];
			};

			// 1. Validate read-only
			const readCheck = isStrictReadOnly(querySql);
			if (!readCheck.valid) {
				return { error: readCheck.error, error_code: "QUERY_BLOCKED" };
			}

			// 2. Validate table access
			const tables = extractTableNames(querySql);
			const tableCheck = validateTableAccess(tables);
			if (!tableCheck.valid) {
				return { error: tableCheck.error, error_code: "QUERY_BLOCKED" };
			}

			// 3. Ensure row limit
			const limitedSql = ensureLimit(querySql);

			// 4. Execute
			try {
				const rows = executeSql<Record<string, unknown>>(
					ctx.sql,
					limitedSql,
					params,
				);

				if (rows.length > MAX_ROWS) return rowBoundError(rows.length);

				// 5. Redact sensitive columns
				const redacted = rows.map((row) => redactRow(row));

				// 6. Check result size
				const serialized = JSON.stringify(redacted);
				if (serialized.length > MAX_RESULT_BYTES)
					return resultSizeError(serialized.length);

				return { rows: redacted, count: redacted.length, complete_view: true };
			} catch (e: unknown) {
				const error = e instanceof Error ? e.message : String(e);
				return { error, error_code: "QUERY_ERROR" };
			}
		},
	},
	{
		name: "__query_batch",
		description:
			"Execute multiple read-only SQL queries in a single round-trip. Internal — only callable from V8 isolates.",
		hidden: true,
		schema: {
			queries: z
				.array(
					z.object({
						sql: z
							.string()
							.describe("SQL SELECT statement with ? placeholders"),
						params: z
							.array(sqlParam)
							.optional()
							.describe("Parameter values for ? placeholders"),
					}),
				)
				.describe(
					"Array of queries to execute sequentially in a single round-trip.",
				),
		},
		handler: async (input, ctx) => {
			const { queries } = input as {
				queries: {
					sql: string;
					params?: (string | number | boolean | null)[];
				}[];
			};

			if (queries.length > MAX_BATCH_QUERIES) {
				return {
					error: `Maximum ${MAX_BATCH_QUERIES} queries per batch`,
					error_code: "QUERY_BLOCKED",
				};
			}

			const results: unknown[] = [];

			for (const q of queries) {
				// Validate read-only
				const readCheck = isStrictReadOnly(q.sql);
				if (!readCheck.valid) {
					results.push({ error: readCheck.error, error_code: "QUERY_BLOCKED" });
					continue;
				}

				// Validate table access
				const tables = extractTableNames(q.sql);
				const tableCheck = validateTableAccess(tables);
				if (!tableCheck.valid) {
					results.push({
						error: tableCheck.error,
						error_code: "QUERY_BLOCKED",
					});
					continue;
				}

				const limitedSql = ensureLimit(q.sql);

				try {
					const rows = executeSql<Record<string, unknown>>(
						ctx.sql,
						limitedSql,
						q.params,
					);
					if (rows.length > MAX_ROWS) {
						results.push(rowBoundError(rows.length));
						continue;
					}
					const redacted = rows.map((row) => redactRow(row));
					const serialized = JSON.stringify(redacted);
					if (serialized.length > MAX_RESULT_BYTES) {
						results.push(resultSizeError(serialized.length));
						continue;
					}
					results.push(redacted);
				} catch (e: unknown) {
					const error = e instanceof Error ? e.message : String(e);
					results.push({ error, error_code: "QUERY_ERROR" });
				}
			}

			return { results };
		},
	},
];
