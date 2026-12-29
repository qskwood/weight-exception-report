import { env } from "cloudflare:workers";
import { buildReport, isReportTime, nextMonth, previousMonth } from "./report.ts";
import { dailyReadings, ensureSchema, localDate, localIso } from "./store.ts";

const MAX_BODY_BYTES = 1_000_000;
/** Waits between tries of the scheduled report, which nobody is watching. */
const RETRY_DELAYS_MS = [2000, 10_000];

interface Row {
	id: string;
	date: string;
	measured_at: number;
	kg: number;
}

export default {
	async fetch(request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/ingest") {
			if (request.method !== "POST") {
				return postOnly();
			}
			const token = request.headers.get("x-api-key");
			if (!(await matches(token, env.INGEST_TOKEN))) {
				return error(401, "unauthorized");
			}
			return ingest(request);
		}

		// Emails a report now: this month's, or ?month=YYYY-MM.
		if (url.pathname === "/report") {
			if (request.method !== "POST") {
				return postOnly();
			}
			if (!(await matches(request.headers.get("x-api-key"), env.INGEST_TOKEN))) {
				return error(401, "unauthorized");
			}
			const month = url.searchParams.get("month") ?? localDate(new Date()).slice(0, 7);
			if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
				return error(400, "month must look like 2026-12");
			}
			try {
				return json({ sent: await sendReport(month) });
			} catch (error_) {
				// Only the token holder gets this far, so it's safe to say what went wrong.
				return json({ error: "report failed", reason: describe(error_) }, 502);
			}
		}

		return error(404, "not found");
	},

	// The cron fires at two UTC times so that one is 6:30 local, with or without DST.
	async scheduled(controller): Promise<void> {
		const now = new Date(controller.scheduledTime);
		if (isReportTime(localIso(now))) {
			await sendWithRetries(previousMonth(localDate(now).slice(0, 7)));
		}
	},
} satisfies ExportedHandler;

async function sendWithRetries(month: string): Promise<void> {
	for (const delay of RETRY_DELAYS_MS) {
		try {
			await sendReport(month);
			return;
		} catch (error_) {
			console.warn(JSON.stringify({ event: "report_retry", month, reason: describe(error_) }));
			await scheduler.wait(delay);
		}
	}
	// The last try. If it fails too, the run is recorded as failed.
	await sendReport(month);
}

/** An error's message, with Cloudflare's error code when it has one. */
function describe(cause: unknown): string {
	if (!(cause instanceof Error)) {
		return String(cause);
	}
	return "code" in cause && typeof cause.code === "string"
		? `${cause.code}: ${cause.message}`
		: cause.message;
}

async function sendReport(month: string): Promise<string> {
	// The reported month and the one before it, for the baseline.
	const readings = await dailyReadings(`${previousMonth(month)}-01`, `${nextMonth(month)}-01`);
	const { subject, text } = buildReport(readings, month);
	await env.EMAIL.send({ from: env.REPORT_FROM, to: env.REPORT_TO, subject, text });
	console.log(JSON.stringify({ event: "report", month }));
	return subject;
}

async function ingest(request: Request): Promise<Response> {
	if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
		return error(413, "payload too large");
	}
	const text = await request.text();
	if (text.length > MAX_BODY_BYTES) {
		return error(413, "payload too large");
	}

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return error(400, "body is not JSON");
	}
	if (!isObject(body)) {
		return error(400, "body is not a JSON object");
	}

	// HC Webhook omits a data type when it has nothing new for it.
	// Anything else in these fields means the format changed, so fail rather than drop data.
	const records = body.weight ?? [];
	const removals = body.deleted ?? [];
	if (!Array.isArray(records) || !Array.isArray(removals)) {
		return error(400, "weight and deleted must be lists");
	}
	const rows = records.map(toRow).filter((row) => row !== null);
	const deleted = removals.flatMap((entry) =>
		isObject(entry) && entry.type === "weight" && typeof entry.id === "string"
			? [entry.id.trim()]
			: [],
	);

	await ensureSchema();

	// json_each keeps this to one query each, however many records arrive.
	const [upserted, removed] = await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO weights (id, date, measured_at, weight_kg)
			 SELECT value ->> 'id', value ->> 'date', value ->> 'measured_at', value ->> 'kg'
			 FROM json_each(?1) WHERE true
			 ON CONFLICT (id) DO UPDATE SET
			   date = excluded.date,
			   measured_at = excluded.measured_at,
			   weight_kg = excluded.weight_kg
			 WHERE weights.date IS NOT excluded.date
			    OR weights.measured_at IS NOT excluded.measured_at
			    OR weights.weight_kg IS NOT excluded.weight_kg`,
		).bind(JSON.stringify(rows)),
		env.DB.prepare("DELETE FROM weights WHERE id IN (SELECT value FROM json_each(?1))").bind(
			JSON.stringify(deleted),
		),
	]);

	const saved = upserted?.meta.changes ?? 0;
	const dropped = removed?.meta.changes ?? 0;

	const skipped = records.length - rows.length;
	console.log(JSON.stringify({ event: "ingest", saved, deleted: dropped, skipped }));
	return json({ saved, deleted: dropped, skipped });
}

function toRow(record: unknown): Row | null {
	if (!isObject(record)) {
		return null;
	}
	const { kilograms, time, metadata } = record;
	if (typeof kilograms !== "number" || !Number.isFinite(kilograms) || kilograms <= 0) {
		return null;
	}
	if (typeof time !== "string") {
		return null;
	}
	const measured = new Date(time);
	if (Number.isNaN(measured.getTime())) {
		return null;
	}

	// The Health Connect record id lets later edits and deletions find this row.
	// Without one, the instant itself is the id, however the time was written.
	const given = isObject(metadata) && typeof metadata.id === "string" ? metadata.id.trim() : "";
	const id = given || measured.toISOString();
	return { id, date: localDate(measured), measured_at: measured.getTime(), kg: kilograms };
}

async function matches(given: string | null, expected: string): Promise<boolean> {
	if (!given || !expected) {
		return false;
	}
	// Hashing first gives both sides the same length for the constant-time compare.
	return crypto.subtle.timingSafeEqual(await sha256(given), await sha256(expected));
}

function sha256(value: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** The fields this Worker reads from HC Webhook's JSON. Each is checked before use. */
interface Payload {
	weight?: unknown;
	deleted?: unknown;
	type?: unknown;
	id?: unknown;
	kilograms?: unknown;
	time?: unknown;
	metadata?: unknown;
}

function isObject(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(data: unknown, status = 200): Response {
	return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

function postOnly(): Response {
	const response = error(405, "use POST");
	response.headers.set("allow", "POST");
	return response;
}

function error(status: number, message: string): Response {
	return json({ error: message }, status);
}
