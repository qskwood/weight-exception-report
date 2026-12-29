import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { buildReport, isReportTime } from "../src/report.ts";
import worker from "../src/index.ts";
import { dailyReadings } from "../src/store.ts";

const post = (body: unknown, token = "test-ingest") =>
	exports.default.fetch("https://example.com/ingest", {
		method: "POST",
		headers: { "x-api-key": token },
		body: JSON.stringify(body),
	});

const record = (id: string, time: string, kilograms: number) => ({
	time,
	kilograms,
	metadata: { id },
});

afterEach(() => {
	vi.restoreAllMocks();
});

// Storage carries over between tests in a file, so start each one empty.
beforeEach(async () => {
	await env.DB.batch([env.DB.prepare("DROP TABLE IF EXISTS weights")]);
});

const readings = async () => dailyReadings();

it("rejects wrong tokens", async () => {
	expect((await post({}, "nope")).status).toBe(401);
});

it("no longer serves a feed", async () => {
	const response = await exports.default.fetch("https://example.com/weight");
	expect(response.status).toBe(404);
});

it("accepts a payload with no weight data", async () => {
	expect((await post({ steps: [] })).status).toBe(200);
});

it("keeps the first weigh-in of each local day, in pounds", async () => {
	await post({
		weight: [
			record("late", "2026-12-28T20:00:00-06:00", 70),
			record("early", "2026-12-28T07:00:00-06:00", 68),
			// 04:00 UTC on the 28th is still the 27th in Chicago.
			record("utc", "2026-12-28T04:00:00Z", 68.1),
		],
	});
	expect(await readings()).toEqual([
		{ date: "2026-12-27", weight: 150.1 },
		{ date: "2026-12-28", weight: 149.9 },
	]);
});

it("applies edits and deletions", async () => {
	await post({
		weight: [
			record("a", "2026-12-28T07:00:00-06:00", 68),
			record("b", "2026-12-28T08:00:00-06:00", 69),
		],
	});
	await post({ weight: [record("a", "2026-12-28T07:00:00-06:00", 68.5)] });
	expect(await readings()).toEqual([{ date: "2026-12-28", weight: 151 }]);

	await post({ deleted: [{ type: "weight", id: "a" }] });
	expect(await readings()).toEqual([{ date: "2026-12-28", weight: 152.1 }]);
});

const days = (month: string, count: number, weight: number) =>
	Array.from({ length: count }, (_, i) => ({
		date: `${month}-${String(i + 1).padStart(2, "0")}`,
		weight,
	}));

it("uses last month's median when it has enough data", () => {
	const report = buildReport([...days("2027-01", 20, 150), ...days("2027-02", 10, 155)], "2027-02");
	expect(report.subject).toBe("Weight report 2027-02: outside 3%");
	expect(report.text).toContain("150.0 lb, the median of 2027-01");
});

it("otherwise uses this month's median", () => {
	const report = buildReport([...days("2026-11", 3, 140), ...days("2026-12", 20, 150)], "2026-12");
	expect(report.subject).toBe("Weight report 2026-12: within 3%");
	expect(report.text).toContain("the median of 2026-12");
	expect(buildReport([], "2026-12").subject).toContain("no data");
});

it("reports only in the 6 AM hour on the 1st", () => {
	expect(isReportTime("2027-01-01T06:30:00-06:00")).toBe(true);
	expect(isReportTime("2027-07-01T06:30:00-05:00")).toBe(true);
	expect(isReportTime("2026-12-31T06:30:00-06:00")).toBe(false);
	expect(isReportTime("2027-01-01T05:30:00-06:00")).toBe(false);
	expect(isReportTime("2027-07-01T07:30:00-05:00")).toBe(false);
});

it("agrees with the printed range at the 3% limit", () => {
	const report = buildReport(
		[...days("2027-01", 20, 149), ...days("2027-02", 20, 153.5)],
		"2027-02",
	);
	expect(report.text).toContain("144.5 to 153.5 lb");
	expect(report.subject).toContain("within");
});

const fire = (time: string) =>
	worker.scheduled(createScheduledController({ scheduledTime: new Date(time) }));

it("emails last month's report when the schedule fires", async () => {
	const send = vi.spyOn(env.EMAIL, "send");
	await post({ weight: [record("dec", "2026-12-15T07:00:00-06:00", 68)] });

	await fire("2027-01-01T11:30:00Z");
	expect(send).not.toHaveBeenCalled();

	await fire("2027-01-01T12:30:00Z");
	expect(send).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			to: "test@example.com",
			subject: "Weight report 2026-12: not enough data",
		}),
	);
});

it("gives no all-clear for a sparse month, but still flags a big change", () => {
	const sparse = buildReport(days("2026-12", 1, 150), "2026-12");
	expect(sparse.subject).toBe("Weight report 2026-12: not enough data");
	expect(sparse.text).toContain("1 of 31 days");
	expect(sparse.text).toContain("Last weigh-in: 2026-12-01");

	const changed = buildReport([...days("2027-01", 20, 150), ...days("2027-02", 2, 160)], "2027-02");
	expect(changed.subject).toBe("Weight report 2027-02: outside 3%");
});

it("retries a scheduled report that fails", async () => {
	const send = vi.spyOn(env.EMAIL, "send").mockRejectedValueOnce(new Error("temporary"));
	const wait = vi.spyOn(scheduler, "wait").mockResolvedValue();
	await fire("2027-01-01T12:30:00Z");
	expect(send).toHaveBeenCalledTimes(2);
	expect(wait).toHaveBeenCalledExactlyOnceWith(2000);
});

it("fails the scheduled run after three tries", async () => {
	const send = vi.spyOn(env.EMAIL, "send").mockRejectedValue(new Error("still down"));
	const wait = vi.spyOn(scheduler, "wait").mockResolvedValue();
	await expect(fire("2027-01-01T12:30:00Z")).rejects.toThrow("still down");
	expect(send).toHaveBeenCalledTimes(3);
	expect(wait.mock.calls).toEqual([[2000], [10_000]]);
});

it("says why a requested report failed", async () => {
	const failure = Object.assign(new Error("not allowed"), { code: "E_SENDER_NOT_VERIFIED" });
	vi.spyOn(env.EMAIL, "send").mockRejectedValueOnce(failure);
	const response = await sendWith("test-ingest");
	expect(response.status).toBe(502);
	expect(await response.json()).toMatchObject({ reason: "E_SENDER_NOT_VERIFIED: not allowed" });
});

it("treats a blank id as missing", async () => {
	await post({
		weight: [
			record("", "2026-12-27T07:00:00-06:00", 68),
			record("", "2026-12-28T07:00:00-06:00", 68),
		],
	});
	expect(await readings()).toHaveLength(2);
});

const sendWith = (token: string, query = "") =>
	exports.default.fetch(`https://example.com/report${query}`, {
		method: "POST",
		headers: { "x-api-key": token },
	});

it("sends a report on request, only with the ingest token", async () => {
	expect((await sendWith("nope")).status).toBe(401);
	expect((await sendWith("test-ingest")).status).toBe(200);
	expect((await sendWith("test-ingest", "?month=2026-13")).status).toBe(400);
	expect((await sendWith("test-ingest", "?month=0000-01")).status).toBe(400);
});

it("reads only the dates asked for", async () => {
	await post({
		weight: [
			record("jan", "2027-01-31T07:00:00-06:00", 68),
			record("feb", "2027-02-01T07:00:00-06:00", 68),
		],
	});
	const found = await dailyReadings("2027-01-01", "2027-02-01");
	expect(found.map((r) => r.date)).toEqual(["2027-01-31"]);
});

const sendRaw = (body: string) =>
	exports.default.fetch("https://example.com/ingest", {
		method: "POST",
		headers: { "x-api-key": "test-ingest" },
		body,
	});

it("refuses bad or oversized input", async () => {
	for (const body of ["not json", "[]", '{"weight":{}}', '{"deleted":"a"}']) {
		expect((await sendRaw(body)).status, body).toBe(400);
	}
	expect((await sendRaw("x".repeat(1_000_001))).status).toBe(413);
});

it("says to use POST", async () => {
	for (const path of ["ingest", "report"]) {
		const response = await exports.default.fetch(`https://example.com/${path}`);
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("POST");
	}
});

it("counts the records it skips", async () => {
	const response = await post({
		weight: [record("ok", "2026-12-28T07:00:00-06:00", 68), record("bad", "not a time", 68), null],
	});
	expect(await response.json()).toEqual({ saved: 1, deleted: 0, skipped: 2 });
});

it("reports on a requested past month", async () => {
	await post({ weight: [record("old", "2026-10-15T07:00:00-05:00", 68)] });
	const response = await sendWith("test-ingest", "?month=2026-10");
	// "no data" here would mean the month's readings weren't read.
	expect(await response.json()).toEqual({ sent: "Weight report 2026-10: not enough data" });
});
