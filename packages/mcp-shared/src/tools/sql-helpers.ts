import type { SqlTaggedTemplate } from "../registry/types";
import { blankQuotedLiterals, endOfQuoted } from "../staging/sql-lex";

const READ_ONLY_PRAGMA_NO_ARG = new Set([
	"TABLE_LIST",
	"DATABASE_LIST",
	"PAGE_COUNT",
	"PAGE_SIZE",
	"FREELIST_COUNT",
	"COMPILE_OPTIONS",
	"DATA_VERSION",
	"SCHEMA_VERSION",
	"USER_VERSION",
	"APPLICATION_ID",
	"ENCODING",
	"FOREIGN_KEYS",
	"JOURNAL_MODE",
	"INTEGRITY_CHECK",
	"QUICK_CHECK",
	"FOREIGN_KEY_CHECK",
]);

const READ_ONLY_PRAGMA_WITH_ARG = new Set([
	"TABLE_INFO",
	"TABLE_XINFO",
	"INDEX_LIST",
	"INDEX_INFO",
	"INDEX_XINFO",
	"FOREIGN_KEY_LIST",
	"TABLE_LIST",
]);

const WRITE_KEYWORD_RE =
	/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|VACUUM|REINDEX|PRAGMA)\b(?!\s*\()/;
const BLOCKED_STATEMENT_RE = /\b(?:ATTACH|DETACH|LOAD_EXTENSION)\b/;

/**
 * Strip `--` line comments and `/* ... *\/` block comments outside quoted
 * literals/identifiers, BEFORE collapsing whitespace so a leading `--` line
 * comment cannot swallow subsequent lines.
 */
function stripCommentsPreservingStrings(query: string): string {
	let out = "";
	let i = 0;
	while (i < query.length) {
		const ch = query[i];
		if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
			const end = endOfQuoted(query, i);
			out += query.slice(i, end);
			i = end;
			continue;
		}
		if (ch === "-" && query[i + 1] === "-") {
			while (i < query.length && query[i] !== "\n") i++;
			out += " ";
			continue;
		}
		if (ch === "/" && query[i + 1] === "*") {
			const closeIdx = query.indexOf("*/", i + 2);
			if (closeIdx === -1) {
				out += " ";
				break;
			}
			out += " ";
			i = closeIdx + 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

function normalizeCode(query: string): string {
	const stripped = stripCommentsPreservingStrings(query);
	return blankQuotedLiterals(stripped).trim().replace(/\s+/g, " ").toUpperCase();
}

function isSafeReadOnlyPragma(upper: string): boolean {
	// Reject any PRAGMA assignment (e.g. PRAGMA writable_schema = ON)
	if (upper.includes("=")) {
		return false;
	}
	const match = /^PRAGMA\s+(?:[A-Z0-9_]+\s*\.\s*)?([A-Z0-9_]+)(?:\s*\(([^()]*)\))?$/.exec(
		upper,
	);
	if (!match) {
		return false;
	}
	const name = match[1];
	const arg = match[2];
	if (arg === undefined) {
		return READ_ONLY_PRAGMA_NO_ARG.has(name);
	}
	return arg.trim().length > 0 && READ_ONLY_PRAGMA_WITH_ARG.has(name);
}

export function isReadOnly(query: string): boolean {
	const upper = normalizeCode(query);
	if (!upper) {
		return false;
	}
	// Reject multi-statement queries (semicolon anywhere in code prevents injection via chained statements)
	if (upper.includes(";")) {
		return false;
	}
	if (BLOCKED_STATEMENT_RE.test(upper)) {
		return false;
	}
	if (/^PRAGMA\b/.test(upper)) {
		return isSafeReadOnlyPragma(upper);
	}
	if (!/^(?:SELECT|WITH|EXPLAIN)\b/.test(upper)) {
		return false;
	}
	return !WRITE_KEYWORD_RE.test(upper);
}

export function isBlocked(query: string): boolean {
	const upper = normalizeCode(query);
	// Reject multi-statement queries to prevent chaining a blocked statement after an allowed one
	if (upper.includes(";")) {
		return true;
	}
	return BLOCKED_STATEMENT_RE.test(upper);
}

/**
 * Execute a SQL query with optional parameters using the tagged template literal.
 * Builds a proper tagged template call to ensure parameterized execution.
 */
export function executeSql<
	T = Record<string, string | number | boolean | null>,
>(
	sql: SqlTaggedTemplate,
	query: string,
	params?: (string | number | boolean | null)[],
): T[] {
	if (!params || params.length === 0) {
		const strings = Object.assign([query], {
			raw: [query],
		}) as unknown as TemplateStringsArray;
		return sql<T>(strings);
	}

	const parts = query.split("?");
	if (parts.length !== params.length + 1) {
		throw new Error(
			`Parameter count mismatch: query has ${parts.length - 1} placeholders but ${params.length} params were provided`,
		);
	}

	const strings = Object.assign(parts, {
		raw: parts,
	}) as unknown as TemplateStringsArray;
	return sql<T>(strings, ...params);
}
