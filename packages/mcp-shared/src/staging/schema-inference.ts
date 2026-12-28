/**
 * Universal Schema Inference Engine — JSON → SQLite converter for REST API responses.
 *
 * Deterministic: same input always produces same schema.
 *
 * Improvements over v1:
 *   1. Large strings (>4KB) → TEXT (not JSON)
 *   2. Arrays of scalars → pipe-delimited TEXT columns
 *   3. Arrays of objects → child tables with parent_id FK
 *   4. Remaining JSON columns carry jsonShape metadata
 *
 * v3 improvements:
 *   5. Transaction boundaries for INSERT batches (10-50x perf gain)
 *   6. Two-pass column discovery — scans beyond sample for sparse columns
 *   7. Biological identifier auto-indexing (gene_symbol, rsid, etc.)
 *   8. Composite index support via SchemaHints
 *   9. Cached column classification (avoids redundant scans)
 *  10. Deduplicated table creation logic
 */

export interface SchemaHints {
	tableName?: string;
	columnTypes?: Record<string, string>;
	indexes?: string[];
	flatten?: Record<string, number>;
	exclude?: string[];
	/** Columns to NOT extract as child tables — keep as JSON blobs */
	skipChildTables?: string[];
	/** Max depth for recursive child table extraction (default 2: parent → child → grandchild) */
	maxRecursionDepth?: number;
	/** Multi-column indexes, e.g. [["gene_symbol", "clinical_significance"]] */
	compositeIndexes?: string[][];
}

export interface InferredColumn {
	name: string;
	type: "TEXT" | "INTEGER" | "REAL" | "JSON";
	/** Shape description for JSON columns (e.g., "{version: number, flags: object}") */
	jsonShape?: string;
	/** True for TEXT columns that contain pipe-delimited scalar arrays (searchable with LIKE) */
	pipeDelimited?: boolean;
}

/** Reference from a child table back to its parent */
export interface ChildTableRef {
	parentTable: string;
	fkColumn: string; // column name in child table, always "parent_id"
	sourceColumn: string; // column name in parent that contained the array
}

export interface InferredTable {
	name: string;
	columns: InferredColumn[];
	indexes: string[];
	/** Multi-column indexes */
	compositeIndexes?: string[][];
	/** Set on child tables extracted from arrays of objects */
	childOf?: ChildTableRef;
}

export interface InferredSchema {
	tables: InferredTable[];
}

const KNOWN_ARRAY_KEYS = [
	"data",
	"results",
	"items",
	"records",
	"hits",
	"entries",
	"rows",
	// JSON-LD / ENCODE portal search wrapper — must be recognized so that
	// secondary arrays on the same envelope (facets, columns, etc.) don't
	// compete for the primary table slot.
	"@graph",
];
const ID_PATTERN = /^(id|.*_id|.*Id)$/;
const MAX_SCAN_ROWS = 100;
/** Scan up to this many rows for column name discovery (beyond MAX_SCAN_ROWS) */
const MAX_DISCOVERY_ROWS = 1000;
/** SQLite max columns safety limit — child tables exceeding this stay as JSON */
const MAX_CHILD_TABLE_COLUMNS = 100;
/** Parent table column cap — excess columns are folded into a single _overflow JSON column */
const MAX_TABLE_COLUMNS = 200;
/** Default max recursion depth for child table extraction (parent=0 → child=1 → grandchild=2) */
const DEFAULT_MAX_RECURSION_DEPTH = 2;

/**
 * Common biological identifier patterns that benefit from automatic indexing.
 * These are queried frequently across gnomAD, ClinVar, PharmGKB, FAERS, etc.
 */
const BIO_INDEX_PATTERNS = [
	/^(gene_symbol|gene_name|gene_id|gene_label|entrez_id|ensembl_id)$/,
	/^(rsid|variant_id|hgvs_c|hgvs_p|hgvs_g)$/,
	/^(clinical_significance|classification_label|outcome_label|review_status|pathogenicity)$/,
	/^(chromosome|chrom|chr)$/,
	/^(drug_name|compound_name|medication_name|medicinalproduct)$/,
	/^(disease_name|condition|condition_label|phenotype)$/,
	/^(transcript_id|protein_id|uniprot_id)$/,
];

/** Check if a column name should be auto-indexed (ID patterns + biological identifiers). */
function shouldAutoIndex(colName: string): boolean {
	if (ID_PATTERN.test(colName)) return true;
	return BIO_INDEX_PATTERNS.some((p) => p.test(colName));
}

/**
 * Find the array(s) in a JSON response that should become tables.
 */
export function detectArrays(
	data: unknown,
): Array<{ key: string; rows: unknown[] }> {
	if (Array.isArray(data)) {
		return [{ key: "data", rows: data }];
	}

	if (typeof data !== "object" || data === null) return [];

	const obj = data as Record<string, unknown>;
	const found: Array<{ key: string; rows: unknown[] }> = [];

	// Check known wrapper keys first
	for (const key of KNOWN_ARRAY_KEYS) {
		if (Array.isArray(obj[key])) {
			found.push({ key, rows: obj[key] as unknown[] });
		}
	}

	if (found.length > 0) return found;

	// HAL+JSON: { _embedded: { studies: [...], associations: [...] } }
	// Common in EBI/Spring HATEOAS APIs. Traverse into _embedded to find arrays.
	const embedded = obj._embedded;
	if (embedded && typeof embedded === "object" && !Array.isArray(embedded)) {
		const embeddedObj = embedded as Record<string, unknown>;
		for (const [key, value] of Object.entries(embeddedObj)) {
			if (Array.isArray(value) && value.length > 0) {
				found.push({ key, rows: value });
			}
		}
		if (found.length > 0) return found;
	}

	// Handle single-key wrapper objects (common in GraphQL responses)
	// e.g., { entry: { struct: {...}, exptl: [...] } } → unwrap and recurse
	// Also handles nested wrappers like { genes: { nodes: [...] } }
	const keys = Object.keys(obj);
	if (keys.length === 1) {
		const inner = obj[keys[0]];
		if (Array.isArray(inner) && inner.length > 0) {
			return [{ key: keys[0], rows: inner }];
		}
		if (inner && typeof inner === "object" && !Array.isArray(inner)) {
			// Recurse to unwrap nested wrappers (e.g., { genes: { nodes: [...] } })
			const innerResult = detectArrays(inner);
			if (innerResult.length > 0) return innerResult;
			// Single object response — wrap in array for single-row table
			return [{ key: keys[0], rows: [inner] }];
		}
	}

	// Fall back to any top-level array property
	for (const [key, value] of Object.entries(obj)) {
		if (Array.isArray(value) && value.length > 0) {
			found.push({ key, rows: value });
		}
	}

	return found;
}

/**
 * Flatten an object's keys with `_` separator up to a given depth.
 */
export function flattenObject(
	obj: Record<string, unknown>,
	maxDepth: number,
	depthOverrides?: Record<string, number>,
	prefix: string = "",
	currentDepth: number = 0,
): Record<string, unknown> {
	const result: Record<string, unknown> = {};

	for (const [key, value] of Object.entries(obj)) {
		const fullKey = prefix ? `${prefix}_${key}` : key;
		const effectiveMaxDepth = depthOverrides?.[key] ?? maxDepth;

		if (
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			currentDepth < effectiveMaxDepth
		) {
			Object.assign(
				result,
				flattenObject(
					value as Record<string, unknown>,
					maxDepth,
					depthOverrides,
					fullKey,
					currentDepth + 1,
				),
			);
		} else {
			result[fullKey] = value;
		}
	}

	return result;
}

// ---------------------------------------------------------------------------
// Column type classification
// ---------------------------------------------------------------------------

/** Check if all non-null items in an array are scalars (not objects/arrays). */
function isScalarArray(arr: unknown[]): boolean {
	for (const item of arr) {
		if (item === null || item === undefined) continue;
		if (typeof item === "object") return false;
	}
	return true;
}

/** Check if all non-null items in an array are objects (not arrays/scalars). */
function isObjectArray(arr: unknown[]): boolean {
	let hasObject = false;
	for (const item of arr) {
		if (item === null || item === undefined) continue;
		if (typeof item !== "object" || Array.isArray(item)) return false;
		hasObject = true;
	}
	return hasObject;
}

/**
 * Classify a column's values into one of:
 *   - "scalar_array" — array of primitives → will become pipe-delimited TEXT
 *   - "object_array" — array of objects → will become a child table
 *   - "plain" — not an array column, use normal type inference
 */
type ArrayClassification = "scalar_array" | "object_array" | "plain";

function classifyColumn(values: unknown[]): ArrayClassification {
	const nonNull = values.filter((v) => v !== null && v !== undefined);
	if (nonNull.length === 0) return "plain";

	const arrayValues = nonNull.filter((v) => Array.isArray(v));
	// At least 75% of non-null values must be arrays to classify as array column
	if (arrayValues.length < nonNull.length * 0.75) return "plain";

	// Sample from the first non-empty array
	const sampleArr = arrayValues.find((a) => (a as unknown[]).length > 0) as
		| unknown[]
		| undefined;
	if (!sampleArr || sampleArr.length === 0) return "scalar_array"; // all empty arrays

	if (isObjectArray(sampleArr)) return "object_array";
	if (isScalarArray(sampleArr)) return "scalar_array";
	return "plain"; // mixed or nested arrays — keep as JSON
}

/**
 * Infer the SQLite column type from sampled values.
 * Fix: large strings are TEXT, not JSON. Only actual objects get JSON type.
 */
function inferColumnType(
	values: unknown[],
): "TEXT" | "INTEGER" | "REAL" | "JSON" {
	let hasInteger = false;
	let hasReal = false;
	let hasObject = false;

	for (const v of values) {
		if (v === null || v === undefined) continue;
		if (typeof v === "number") {
			if (Number.isInteger(v)) hasInteger = true;
			else hasReal = true;
		} else if (typeof v === "boolean") {
			hasInteger = true;
		} else if (typeof v === "object") {
			hasObject = true;
		}
		// Large strings are just TEXT — no special JSON classification
	}

	if (hasObject) return "JSON";
	if (hasReal) return "REAL";
	if (hasInteger && !hasReal) return "INTEGER";
	return "TEXT";
}

/**
 * Build a jsonShape descriptor from sampled object values.
 * Returns a compact representation like "{version: number, flags: object}".
 */
function buildJsonShape(values: unknown[]): string | undefined {
	const objectValues = values.filter(
		(v) => v !== null && typeof v === "object" && !Array.isArray(v),
	) as Record<string, unknown>[];
	if (objectValues.length === 0) return undefined;

	// Union keys from all sampled objects
	const keyTypes = new Map<string, Set<string>>();
	for (const obj of objectValues.slice(0, 10)) {
		for (const [k, v] of Object.entries(obj)) {
			let types = keyTypes.get(k);
			if (!types) {
				types = new Set();
				keyTypes.set(k, types);
			}
			if (v === null || v === undefined) types.add("null");
			else if (Array.isArray(v)) types.add("array");
			else types.add(typeof v);
		}
	}

	const parts: string[] = [];
	for (const [k, types] of keyTypes) {
		const typeStr = [...types].join("|");
		parts.push(`${k}: ${typeStr}`);
	}
	return `{${parts.join(", ")}}`;
}

/**
 * Infer a child table schema from sampled array-of-object values.
 *
 * Recursively extracts grandchild tables when child columns contain object arrays,
 * up to `maxRecursionDepth` levels deep.
 *
 * @param depth Current recursion depth (0 = top-level child, 1 = grandchild, etc.)
 * @param maxRecursionDepth Max depth for recursive extraction (default DEFAULT_MAX_RECURSION_DEPTH)
 * @returns Array of InferredTable — the child table plus any grandchild tables
 */
/** The object items of every array in a column's values, in order. */
function objectItemsOf(values: unknown[]): Record<string, unknown>[] {
	return values
		.filter(Array.isArray)
		.flat()
		.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item));
}

function inferChildTableSchema(
	parentTableName: string,
	sourceColumn: string,
	values: unknown[],
	depth = 0,
	maxRecursionDepth = DEFAULT_MAX_RECURSION_DEPTH,
): InferredTable[] {
	const childTableName = `${parentTableName}_${sourceColumn}`;

	// Both callers run this only for an `object_array` column, so there is at least one object item.
	const allItems = objectItemsOf(values);

	// Flatten child items to depth 1 (no deep nesting in child tables)
	const sampleItems = allItems.slice(0, MAX_SCAN_ROWS);
	const flatItems = sampleItems.map((item) => flattenObject(item, 1));

	// Collect column values
	const columnValues = new Map<string, unknown[]>();
	for (const flat of flatItems) {
		for (const [col, val] of Object.entries(flat)) {
			let arr = columnValues.get(col);
			if (!arr) {
				arr = [];
				columnValues.set(col, arr);
			}
			arr.push(val);
		}
	}

	// Build child columns — parent_id first
	const columns: InferredColumn[] = [{ name: "parent_id", type: "INTEGER" }];
	const indexes: string[] = ["parent_id"];
	const grandchildTables: InferredTable[] = [];

	for (const [rawColName, colValues] of columnValues) {
		// Rename source columns that collide (case-insensitively) with the synthetic parent_id FK
		const colName =
			rawColName.toLowerCase() === "parent_id"
				? "source_parent_id"
				: rawColName;

		const classification = classifyColumn(colValues);

		// Recurse into object arrays if we haven't hit the depth limit
		if (classification === "object_array" && depth + 1 < maxRecursionDepth) {
			const grandchildResults = inferChildTableSchema(
				childTableName,
				colName,
				colValues,
				depth + 1,
				maxRecursionDepth,
			);
			// Check column count safety valve on the immediate grandchild table
			const immediateGrandchild = grandchildResults[0];
			if (immediateGrandchild.columns.length <= MAX_CHILD_TABLE_COLUMNS) {
				grandchildTables.push(...grandchildResults);
				continue; // Don't add this column to the child table
			}
			// Falls through to add as JSON column if too many columns
		}

		let type: InferredColumn["type"];
		let jsonShape: string | undefined;
		let isPipeDelimited = false;

		if (classification === "scalar_array") {
			type = "TEXT";
			isPipeDelimited = true;
		} else {
			type = inferColumnType(colValues);
			if (type === "JSON") {
				jsonShape = buildJsonShape(colValues);
			}
		}

		columns.push({
			name: colName,
			type,
			...(jsonShape ? { jsonShape } : {}),
			...(isPipeDelimited ? { pipeDelimited: true } : {}),
		});

		if (shouldAutoIndex(colName) && !indexes.includes(colName)) {
			indexes.push(colName);
		}
	}

	const childTable: InferredTable = {
		name: childTableName,
		columns,
		indexes,
		childOf: {
			parentTable: parentTableName,
			fkColumn: "parent_id",
			sourceColumn,
		},
	};

	return [childTable, ...grandchildTables];
}

// ---------------------------------------------------------------------------
// Schema inference
// ---------------------------------------------------------------------------

/** Infer a complete schema from detected arrays. Each phase lives in a helper below. */
export function inferSchema(
	arrays: Array<{ key: string; rows: unknown[] }>,
	hints?: SchemaHints,
): InferredSchema {
	const tables: InferredTable[] = [];
	const exclude = new Set(hints?.exclude ?? []);
	const skipChildTables = new Set(hints?.skipChildTables ?? []);
	// Track which table names we've already emitted to prevent duplicates when
	// detectArrays finds multiple top-level arrays and hints.tableName is fixed.
	// Single-object / object-lookup responses (ENCODE `/experiments/{id}/` with
	// frame=embedded) fan out into 10-20 array properties, each of which would
	// otherwise produce a duplicate `encode_object` table definition and 16×
	// duplicate entries in tables_created. Keep only the first occurrence.
	const seenNames = new Set<string>();

	for (const { key, rows } of arrays) {
		if (rows.length === 0) continue;

		const tableName = hints?.tableName ?? sanitizeTableName(key);
		if (seenNames.has(tableName)) continue;
		seenNames.add(tableName);

		const columnValues = collectColumnValues(rows, exclude, hints?.flatten);
		const classificationCache = new Map<string, ArrayClassification>();
		const { childTables, childSourceColumns } = extractChildTables(
			tableName,
			columnValues,
			skipChildTables,
			hints?.maxRecursionDepth ?? DEFAULT_MAX_RECURSION_DEPTH,
			classificationCache,
		);
		const { columns, indexes } = buildParentColumns(
			columnValues,
			childSourceColumns,
			classificationCache,
			hints,
		);
		const cappedColumns = capTableColumns(columns, indexes);
		const presentColNamesCI = new Set(
			dedupeColumnsByNameCI(cappedColumns).map((c) => c.name.toLowerCase()),
		);
		const seenIndexesCI = new Set<string>();
		const validIndexes: string[] = [];
		for (const idx of indexes) {
			const lower = idx.toLowerCase();
			if (presentColNamesCI.has(lower) && !seenIndexesCI.has(lower)) {
				seenIndexesCI.add(lower);
				validIndexes.push(idx);
			}
		}
		const compositeIndexes = selectCompositeIndexes(cappedColumns, hints);

		tables.push({
			name: tableName,
			columns: cappedColumns,
			indexes: validIndexes,
			...(compositeIndexes.length > 0 ? { compositeIndexes } : {}),
		});
		// Append child tables after parent
		tables.push(...childTables);
	}

	return { tables };
}

// Two-pass column-value collection: pass 1 flattens up to MAX_SCAN_ROWS for type
// inference; pass 2 scans up to MAX_DISCOVERY_ROWS for sparse columns, collecting
// values only for newly discovered columns so pass-1 thresholds stay intact.
function collectColumnValues(
	rows: unknown[],
	exclude: Set<string>,
	flatten?: SchemaHints["flatten"],
): Map<string, unknown[]> {
	const flattenedSample = rows.slice(0, MAX_SCAN_ROWS).map((row) => {
		if (typeof row !== "object" || row === null) return { value: row };
		return flattenObject(row as Record<string, unknown>, 2, flatten);
	});

	const columnValues = new Map<string, unknown[]>();
	for (const row of flattenedSample) {
		for (const [col, val] of Object.entries(row)) {
			if (exclude.has(col)) continue;
			let arr = columnValues.get(col);
			if (!arr) {
				arr = [];
				columnValues.set(col, arr);
			}
			arr.push(val);
		}
	}

	if (rows.length > MAX_SCAN_ROWS) {
		const discoveryEnd = Math.min(rows.length, MAX_DISCOVERY_ROWS);
		const newColumns = new Set<string>();
		for (let i = MAX_SCAN_ROWS; i < discoveryEnd; i++) {
			const row = rows[i];
			if (typeof row !== "object" || row === null) continue;
			const flat = flattenObject(row as Record<string, unknown>, 2, flatten);
			for (const [col, val] of Object.entries(flat)) {
				if (exclude.has(col)) continue;
				if (!columnValues.has(col)) {
					columnValues.set(col, []);
					newColumns.add(col);
				}
				if (newColumns.has(col)) {
					columnValues.get(col)?.push(val);
				}
			}
		}
	}

	return columnValues;
}

/** Classify columns (filling `cache`) and extract object-array columns into child tables. */
function extractChildTables(
	tableName: string,
	columnValues: Map<string, unknown[]>,
	skipChildTables: Set<string>,
	maxRecursionDepth: number,
	cache: Map<string, ArrayClassification>,
): { childTables: InferredTable[]; childSourceColumns: Set<string> } {
	const childTables: InferredTable[] = [];
	const childSourceColumns = new Set<string>();
	for (const [colName, values] of columnValues) {
		if (skipChildTables.has(colName)) continue;
		const classification = classifyColumn(values);
		cache.set(colName, classification);
		if (classification === "object_array") {
			const childTableResults = inferChildTableSchema(
				tableName,
				colName,
				values,
				0,
				maxRecursionDepth,
			);
			if (childTableResults[0].columns.length <= MAX_CHILD_TABLE_COLUMNS) {
				childTables.push(...childTableResults);
				childSourceColumns.add(colName);
			}
		}
	}
	return { childTables, childSourceColumns };
}

/** Build parent-table columns from classified values, honoring overrides and auto-indexing. */
function buildParentColumns(
	columnValues: Map<string, unknown[]>,
	childSourceColumns: Set<string>,
	cache: Map<string, ArrayClassification>,
	hints?: SchemaHints,
): { columns: InferredColumn[]; indexes: string[] } {
	const columns: InferredColumn[] = [];
	const indexes: string[] = [...(hints?.indexes ?? [])];
	for (const [colName, values] of columnValues) {
		// Skip columns that became child tables
		if (childSourceColumns.has(colName)) continue;

		const overrideType = hintedColumnType(hints?.columnTypes?.[colName]);
		let type: InferredColumn["type"];
		let isPipeDelimited = false;
		if (overrideType) {
			type = overrideType as InferredColumn["type"];
		} else {
			const classification = cache.get(colName) ?? classifyColumn(values);
			if (classification === "scalar_array") {
				type = "TEXT";
				isPipeDelimited = true;
			} else {
				type = inferColumnType(values);
			}
		}

		const jsonShape = type === "JSON" ? buildJsonShape(values) : undefined;
		columns.push({
			name: colName,
			type,
			...(jsonShape ? { jsonShape } : {}),
			...(isPipeDelimited ? { pipeDelimited: true } : {}),
		});

		// Auto-index: ID patterns + biological identifiers
		if (shouldAutoIndex(colName) && !indexes.includes(colName)) {
			indexes.push(colName);
		}
	}
	return { columns, indexes };
}

/** Composite indexes from hints, kept only when every column exists in the table. */
function selectCompositeIndexes(
	columns: InferredColumn[],
	hints?: SchemaHints,
): string[][] {
	if (!hints?.compositeIndexes) return [];
	const colNameSetCI = new Set(columns.map((c) => c.name.toLowerCase()));
	return hints.compositeIndexes.filter((composite) =>
		composite.every((col) => colNameSetCI.has(col.toLowerCase())),
	);
}

/** Cap wide tables: indexed/early columns stay, the rest demote into one _overflow JSON column. */
function capTableColumns(
	columns: InferredColumn[],
	indexes: string[],
): InferredColumn[] {
	if (columns.length <= MAX_TABLE_COLUMNS) return columns;
	const indexedSet = new Set(indexes);
	const kept: InferredColumn[] = [];
	const overflowed: string[] = [];
	for (const col of columns) {
		if (kept.length < MAX_TABLE_COLUMNS - 1 || indexedSet.has(col.name)) {
			kept.push(col);
		} else {
			overflowed.push(col.name);
		}
	}
	kept.push({
		name: "_overflow",
		type: "JSON",
		jsonShape: `{${overflowed.slice(0, 5).join(", ")}${overflowed.length > 5 ? `, ... (+${overflowed.length - 5} more)` : ""}}`,
	});
	return kept;
}

// BLOB: SQLite keeps each value with its own type (servers such as medical-coding hint it for mixed columns).
const HINT_COLUMN_TYPES: ReadonlySet<string> = new Set(["TEXT", "INTEGER", "REAL", "JSON", "BLOB"]);

/**
 * A column type from a schema hint, when it is one of the types this engine
 * writes; else undefined, and the type is inferred. A hint can come from a
 * client (`schema_hints`), and the type goes into `CREATE TABLE` without
 * quotes, so any other text would be SQL that the client wrote.
 */
function hintedColumnType(hint: unknown): InferredColumn["type"] | undefined {
	if (typeof hint !== "string") return undefined;
	const type = hint.trim().toUpperCase();
	return HINT_COLUMN_TYPES.has(type) ? (type as InferredColumn["type"]) : undefined;
}

function sanitizeTableName(key: string): string {
	return key
		.replace(/[^a-zA-Z0-9_]/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
}

export interface MaterializationWarning {
	rowIndex: number;
	table: string;
	error: string;
}

export interface MaterializationResult {
	tablesCreated: string[];
	totalRows: number;
	inputRows: number;
	failedRows: number;
	warnings: MaterializationWarning[];
	/** Row count per table — useful for reporting per-table breakdowns */
	tableRowCounts: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Column profiling — lightweight statistics computed post-materialization
// ---------------------------------------------------------------------------

// Column profiling lives in ./column-profiles (extracted to keep this file
// under the size cap); re-exported so existing import sites keep working.
export {
	type ColumnProfile,
	computeColumnProfiles,
	type TableProfile,
} from "./column-profiles";

// SQL value/identifier emission lives in ./sql-emit (mid-file import; ESM hoists it).
import { dedupeColumnsByNameCI, quoteIdent, sqlValue } from "./sql-emit";

// ---------------------------------------------------------------------------
// Table creation helper (shared by parent and child table materialization)
// ---------------------------------------------------------------------------

function createTableAndIndexes(
	table: InferredTable,
	sql: { exec: (query: string, ...bindings: unknown[]) => unknown },
): void {
	// Dedupe case-insensitively: SQLite treats `id` and `ID` as ONE column, so
	// emitting both threw "duplicate column name" and lost the whole table (rs).
	const dedupedColumns = dedupeColumnsByNameCI(table.columns);
	const colDefs = dedupedColumns
		.map((c) => `${quoteIdent(c.name)} ${c.type}`)
		.join(", ");
	const presentColNamesCI = new Set(
		dedupedColumns.map((c) => c.name.toLowerCase()),
	);
	const tbl = quoteIdent(table.name);
	// Always name the synthetic autoincrement PK `_rowid` so a child table's
	// `parent_id` FK uniformly joins to `p._rowid` across the whole fleet (#6).
	// Previously the PK was named `id` when the row data had NO natural `id`
	// field and `_rowid` when it did — so the correct join column silently
	// differed per dataset (CIViC joined on `_rowid`, RCSB on `id`), a
	// wrong-join hazard. Any natural `id` in the data is kept as an ordinary col.
	const createSql = `CREATE TABLE IF NOT EXISTS ${tbl} (_rowid INTEGER PRIMARY KEY AUTOINCREMENT${colDefs ? `, ${colDefs}` : ""})`;
	sql.exec(createSql);

	const createdIndexesCI = new Set<string>();
	for (const idx of table.indexes) {
		const lower = idx.toLowerCase();
		if (!presentColNamesCI.has(lower) || createdIndexesCI.has(lower)) continue;
		createdIndexesCI.add(lower);
		sql.exec(
			`CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${table.name}_${idx}`)} ON ${tbl}(${quoteIdent(idx)})`,
		);
	}

	// Composite indexes
	if (table.compositeIndexes) {
		for (const composite of table.compositeIndexes) {
			if (!composite.every((c) => presentColNamesCI.has(c.toLowerCase()))) {
				continue;
			}
			const idxName = `idx_${table.name}_${composite.join("_")}`;
			const colList = composite.map((c) => quoteIdent(c)).join(", ");
			sql.exec(
				`CREATE INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${tbl}(${colList})`,
			);
		}
	}
}

/**
 * Generate CREATE TABLE + INSERT statements and execute them.
 *
 * Handles parent/child/grandchild table relationships:
 * - Tables are processed in topological order (parent before child before grandchild)
 * - Each level tracks row IDs for FK resolution at the next level
 *
 * Callers should wrap this in a transaction for performance
 * (10-50x faster than implicit per-statement autocommit).
 * In Cloudflare Durable Objects, use ctx.storage.transactionSync().
 */
export function materializeSchema(
	schema: InferredSchema,
	rows: Map<string, unknown[]>,
	sql: {
		exec: (query: string, ...bindings: unknown[]) => unknown;
	},
	hints?: SchemaHints,
): MaterializationResult {
	const tablesCreated: string[] = [];
	let totalRows = 0;
	let inputRows = 0;
	let failedRows = 0;
	const warnings: MaterializationWarning[] = [];
	const tableRowCounts: Record<string, number> = {};
	const MAX_SAMPLE_ERRORS = 10;

	// Build child tables index: parentName → immediate children
	const childTablesByParent = new Map<string, InferredTable[]>();
	for (const ct of schema.tables.filter((t) => t.childOf)) {
		const parentName = ct.childOf?.parentTable;
		if (!parentName) continue;
		let children = childTablesByParent.get(parentName);
		if (!children) {
			children = [];
			childTablesByParent.set(parentName, children);
		}
		children.push(ct);
	}

	function queryExistingMaxRowId(tableName: string): number {
		let maxId = 0;
		try {
			const cursor = sql.exec(
				`SELECT COALESCE(MAX(_rowid), 0) AS max_id FROM ${quoteIdent(tableName)}`,
			) as
				| {
						one?: () => Record<string, unknown> | undefined;
						toArray?: () => Record<string, unknown>[];
				  }
				| undefined;
			const row = cursor?.one?.() ?? cursor?.toArray?.()?.[0];
			const parsed = Number(row?.max_id ?? 0);
			if (Number.isFinite(parsed) && parsed > maxId) maxId = parsed;
		} catch {
			// Minimal SQLite mocks may not implement SELECT responses
		}
		try {
			const seqCursor = sql.exec(
				`SELECT seq FROM sqlite_sequence WHERE name = ?`,
				tableName,
			) as
				| {
						one?: () => Record<string, unknown> | undefined;
						toArray?: () => Record<string, unknown>[];
				  }
				| undefined;
			const seqRow = seqCursor?.one?.() ?? seqCursor?.toArray?.()?.[0];
			const seq = Number(seqRow?.seq ?? 0);
			if (Number.isFinite(seq) && seq > maxId) maxId = seq;
		} catch {
			// sqlite_sequence may not exist yet on fresh DBs or minimal mocks
		}
		return maxId;
	}

	/**
	 * Create a table, insert rows, track IDs, then recurse into child tables.
	 *
	 * ID tracking correctness: starts from MAX(_rowid)/sqlite_sequence when
	 * child tables exist so appending a second batch into an already-populated
	 * table keeps parent_id FKs aligned with SQLite's AUTOINCREMENT _rowid.
	 */
	function materializeTable(
		table: InferredTable,
		tableRows: unknown[],
		flattenDepth: number,
	): void {
		createTableAndIndexes(table, sql);

		// Child tables of this table
		const myChildTables = childTablesByParent.get(table.name) ?? [];

		const colNames = dedupeColumnsByNameCI(table.columns).map((c) => c.name);
		// A parent table whose properties were all extracted into child tables (e.g.
		// Cellosaurus `fields=dr` with only `xref-list`) has 0 inferred columns —
		// only the synthetic `_rowid INTEGER PRIMARY KEY AUTOINCREMENT`. SQLite
		// rejects `INSERT INTO t () VALUES ()` with `near ")": syntax error`, which
		// dropped 100% of parent AND child rows. Emit `DEFAULT VALUES` instead.
		const insertSql =
			colNames.length > 0
				? `INSERT INTO ${quoteIdent(table.name)} (${colNames.map((n) => quoteIdent(n)).join(", ")}) VALUES (${colNames.map(() => "?").join(", ")})`
				: `INSERT INTO ${quoteIdent(table.name)} DEFAULT VALUES`;

		// Track IDs for FK resolution and capture child array data
		const idMap = new Map<number, number>();
		const capturedChildData = new Map<
			string,
			Array<{ parentIndex: number; items: unknown[] }>
		>();
		for (const ct of myChildTables) {
			capturedChildData.set(ct.name, []);
		}
		let nextId =
			myChildTables.length > 0 ? queryExistingMaxRowId(table.name) + 1 : 1;

		for (let i = 0; i < tableRows.length; i++) {
			const row = tableRows[i];
			const flat =
				typeof row === "object" && row !== null
					? flattenObject(
							row as Record<string, unknown>,
							flattenDepth,
							hints?.flatten,
						)
					: { value: row };

			// Capture child array data before inserting
			for (const ct of myChildTables) {
				const sourceCol = ct.childOf?.sourceColumn;
				if (!sourceCol) continue;
				const arr = (flat as Record<string, unknown>)[sourceCol];
				if (Array.isArray(arr) && arr.length > 0) {
					capturedChildData.get(ct.name)?.push({ parentIndex: i, items: arr });
				}
			}

			const values = colNames.map((col) => {
				if (col === "_overflow") {
					const colSet = new Set(colNames);
					const overflow: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(
						flat as Record<string, unknown>,
					)) {
						if (!colSet.has(k)) overflow[k] = v;
					}
					return Object.keys(overflow).length > 0
						? JSON.stringify(overflow)
						: null;
				}
				const v = (flat as Record<string, unknown>)[col];
				return sqlValue(v);
			});

			try {
				sql.exec(insertSql, ...values);
				idMap.set(i, nextId++);
				totalRows++;
				tableRowCounts[table.name] = (tableRowCounts[table.name] ?? 0) + 1;
			} catch (err) {
				failedRows++;
				if (warnings.length < MAX_SAMPLE_ERRORS) {
					warnings.push({
						rowIndex: i,
						table: table.name,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		tablesCreated.push(table.name);

		// Recurse into child tables
		for (const childTable of myChildTables) {
			materializeChildTable(
				childTable,
				capturedChildData.get(childTable.name) ?? [],
				idMap,
			);
		}
	}

	/**
	 * Create and populate a child table, then recurse into its own children (grandchild tables).
	 */
	function materializeChildTable(
		childTable: InferredTable,
		captured: Array<{ parentIndex: number; items: unknown[] }>,
		parentIdMap: Map<number, number>,
	): void {
		createTableAndIndexes(childTable, sql);

		// Grandchild tables of this child table
		const myGrandchildTables = childTablesByParent.get(childTable.name) ?? [];

		const childColNames = dedupeColumnsByNameCI(childTable.columns).map(
			(c) => c.name,
		);
		const childInsertSql =
			childColNames.length > 0
				? `INSERT INTO ${quoteIdent(childTable.name)} (${childColNames.map((n) => quoteIdent(n)).join(", ")}) VALUES (${childColNames.map(() => "?").join(", ")})`
				: `INSERT INTO ${quoteIdent(childTable.name)} DEFAULT VALUES`;

		// Track child IDs for grandchild FK resolution
		const childIdMap = new Map<number, number>();
		const capturedGrandchildData = new Map<
			string,
			Array<{ parentIndex: number; items: unknown[] }>
		>();
		for (const gct of myGrandchildTables) {
			capturedGrandchildData.set(gct.name, []);
		}
		let nextChildId =
			myGrandchildTables.length > 0
				? queryExistingMaxRowId(childTable.name) + 1
				: 1;
		let childRowIndex = 0;

		for (const { parentIndex, items } of captured) {
			const parentId = parentIdMap.get(parentIndex);
			if (parentId === undefined) continue; // parent failed to insert

			for (let j = 0; j < items.length; j++) {
				const item = items[j];
				const childFlat =
					item !== null && typeof item === "object" && !Array.isArray(item)
						? flattenObject(item as Record<string, unknown>, 1)
						: { value: item };

				// Capture grandchild array data before inserting child
				for (const gct of myGrandchildTables) {
					const sourceCol = gct.childOf?.sourceColumn;
					if (!sourceCol) continue;
					const arr = (childFlat as Record<string, unknown>)[sourceCol];
					if (Array.isArray(arr) && arr.length > 0) {
						capturedGrandchildData
							.get(gct.name)
							?.push({ parentIndex: childRowIndex, items: arr });
					}
				}

				const childValues = childColNames.map((col) => {
					if (col === "parent_id") return parentId;
					const flatRec = childFlat as Record<string, unknown>;
					// Reverse the source_parent_id rename from schema inference (case-insensitive)
					if (col === "source_parent_id") {
						if ("parent_id" in flatRec) return sqlValue(flatRec.parent_id);
						const ciKey = Object.keys(flatRec).find(
							(k) => k.toLowerCase() === "parent_id",
						);
						return sqlValue(ciKey !== undefined ? flatRec[ciKey] : undefined);
					}
					const v = flatRec[col];
					return sqlValue(v);
				});

				try {
					sql.exec(childInsertSql, ...childValues);
					childIdMap.set(childRowIndex, nextChildId++);
					totalRows++;
					tableRowCounts[childTable.name] =
						(tableRowCounts[childTable.name] ?? 0) + 1;
				} catch (err) {
					failedRows++;
					if (warnings.length < MAX_SAMPLE_ERRORS) {
						warnings.push({
							rowIndex: j,
							table: childTable.name,
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
				childRowIndex++;
			}
		}

		tablesCreated.push(childTable.name);

		// Recurse into grandchild tables
		for (const grandchildTable of myGrandchildTables) {
			materializeChildTable(
				grandchildTable,
				capturedGrandchildData.get(grandchildTable.name) ?? [],
				childIdMap,
			);
		}
	}

	// Process root (parent) tables
	const parentTables = schema.tables.filter((t) => !t.childOf);
	for (const table of parentTables) {
		const tableRows = rows.get(table.name) ?? [];
		inputRows += tableRows.length;
		materializeTable(table, tableRows, 2);
	}

	return {
		tablesCreated,
		totalRows,
		inputRows,
		failedRows,
		warnings,
		tableRowCounts,
	};
}
