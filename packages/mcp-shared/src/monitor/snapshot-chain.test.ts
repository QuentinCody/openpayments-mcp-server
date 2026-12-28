import { describe, expect, it } from "vitest";
import {
	appendSnapshot,
	buildSnapshotRow,
	GENESIS_HASH,
	type SnapshotRow,
	type SqlRunner,
	verifyChainRows,
} from "./snapshot-chain";

const INPUT = {
	subscriptionId: "sub_1",
	queryDescriptorHash: "qd",
	contentHash: "ch",
	payloadJson: '{"x":1}',
};
const TS = "2026-06-19T00:00:00.000Z";

async function chain(n: number): Promise<SnapshotRow[]> {
	const rows: SnapshotRow[] = [];
	let prevSeq = 0;
	let prevHash = GENESIS_HASH;
	for (let i = 0; i < n; i++) {
		const row = await buildSnapshotRow(
			prevSeq,
			prevHash,
			{ ...INPUT, contentHash: `ch${i}`, payloadJson: `{"x":${i}}` },
			{ createdAt: TS },
		);
		rows.push(row);
		prevSeq = row.seq;
		prevHash = row.entry_hash;
	}
	return rows;
}

describe("buildSnapshotRow", () => {
	it("assigns seq=prev+1, links prev_hash, and hashes payload + entry", async () => {
		const r = await buildSnapshotRow(0, GENESIS_HASH, INPUT, { createdAt: TS });
		expect(r.seq).toBe(1);
		expect(r.prev_hash).toBe(GENESIS_HASH);
		expect(r.entry_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(r.payload_hash).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("verifyChainRows", () => {
	it("accepts an intact chain and returns the head hash", async () => {
		const rows = await chain(3);
		const v = await verifyChainRows(rows);
		expect(v.valid).toBe(true);
		expect(v.count).toBe(3);
		expect(v.head).toBe(rows[2].entry_hash);
	});

	it("detects payload tampering", async () => {
		const rows = await chain(2);
		rows[1].payload_json = '{"x":999}';
		const v = await verifyChainRows(rows);
		expect(v.valid).toBe(false);
		expect(v.brokenSeq).toBe(2);
	});

	it("detects a deleted row as a sequence break", async () => {
		const rows = await chain(3);
		const v = await verifyChainRows([rows[0], rows[2]]);
		expect(v.valid).toBe(false);
		expect(v.brokenSeq).toBe(3);
	});

	it("detects metadata tampering (content_hash is covered by entry_hash)", async () => {
		const rows = await chain(2);
		rows[1].content_hash = "tampered";
		const v = await verifyChainRows(rows);
		expect(v.valid).toBe(false);
		expect(v.brokenSeq).toBe(2);
	});
});

describe("appendSnapshot per-scope locking (LH-6)", () => {
	function makeInMemorySql(): { sql: SqlRunner; rows: SnapshotRow[] } {
		const rows: SnapshotRow[] = [];
		const sql: SqlRunner = <T = Record<string, unknown>>(
			strings: TemplateStringsArray,
			...values: unknown[]
		): T[] => {
			const query = strings.join("?").trim();
			if (query.startsWith("SELECT seq, entry_hash")) {
				const subId = values[0] as string;
				const matching = rows
					.filter((r) => r.subscription_id === subId)
					.sort((a, b) => b.seq - a.seq);
				return (
					matching.length > 0
						? [{ seq: matching[0].seq, entry_hash: matching[0].entry_hash }]
						: []
				) as T[];
			}
			if (query.startsWith("INSERT INTO monitor_snapshot")) {
				rows.push({
					seq: values[0] as number,
					subscription_id: values[1] as string,
					query_descriptor_hash: values[2] as string,
					content_hash: values[3] as string,
					payload_json: values[4] as string,
					payload_hash: values[5] as string,
					diff_json: (values[6] as string | null) ?? null,
					prev_hash: values[7] as string,
					entry_hash: values[8] as string,
					created_at: values[9] as string,
				});
				return [] as T[];
			}
			return [] as T[];
		};
		return { sql, rows };
	}

	it("serializes concurrent appends for the same subscription into a valid chain", async () => {
		const { sql, rows } = makeInMemorySql();
		const [r1, r2, r3] = await Promise.all([
			appendSnapshot(sql, { ...INPUT, subscriptionId: "sub_same", payloadJson: '{"i":1}' }),
			appendSnapshot(sql, { ...INPUT, subscriptionId: "sub_same", payloadJson: '{"i":2}' }),
			appendSnapshot(sql, { ...INPUT, subscriptionId: "sub_same", payloadJson: '{"i":3}' }),
		]);
		expect([r1.seq, r2.seq, r3.seq]).toEqual([1, 2, 3]);
		const verified = await verifyChainRows(rows);
		expect(verified.valid).toBe(true);
		expect(verified.count).toBe(3);
	});

	it("does not head-of-line block unrelated subscriptions/DOs", async () => {
		const { sql: sqlA } = makeInMemorySql();
		const { sql: sqlB } = makeInMemorySql();
		const order: string[] = [];

		// Slow down crypto.subtle.digest only for subscription A's payload
		const origDigest = crypto.subtle.digest.bind(crypto.subtle);
		let releaseA!: () => void;
		const gateA = new Promise<void>((r) => {
			releaseA = r;
		});
		let hitA = false;
		const digestSpy = (
			algorithm: AlgorithmIdentifier,
			data: BufferSource,
		): Promise<ArrayBuffer> => {
			const text = new TextDecoder().decode(data);
			if (text.includes("slow-sub-A") && !hitA) {
				hitA = true;
				order.push("A-entered");
				return gateA.then(() => origDigest(algorithm, data));
			}
			return origDigest(algorithm, data);
		};
		const prevDigest = crypto.subtle.digest;
		crypto.subtle.digest = digestSpy as typeof crypto.subtle.digest;
		try {
			const pA = appendSnapshot(sqlA, {
				...INPUT,
				subscriptionId: "sub_A",
				payloadJson: '{"tag":"slow-sub-A"}',
			}).then((res) => {
				order.push("A-done");
				return res;
			});

			// Wait a tick for A to enter its async hash step
			await Promise.resolve();
			const pB = appendSnapshot(sqlB, {
				...INPUT,
				subscriptionId: "sub_B",
				payloadJson: '{"tag":"fast-sub-B"}',
			}).then((res) => {
				order.push("B-done");
				return res;
			});

			// B MUST finish while A is still blocked!
			const resB = await pB;
			expect(resB.seq).toBe(1);
			expect(order).toEqual(["A-entered", "B-done"]);

			releaseA();
			const resA = await pA;
			expect(resA.seq).toBe(1);
			expect(order).toEqual(["A-entered", "B-done", "A-done"]);
		} finally {
			crypto.subtle.digest = prevDigest;
		}
	});
});
