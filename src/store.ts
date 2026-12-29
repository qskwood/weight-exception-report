import { env } from "cloudflare:workers";
import type { Reading } from "./report.ts";

const KG_PER_LB = 0.45359237;
let formatter: Intl.DateTimeFormat | undefined;

/** One reading per day from `since` up to, not including, `before` (YYYY-MM-DD), in pounds. */
export async function dailyReadings(since = "", before = "9999"): Promise<Array<Reading>> {
	await ensureSchema();

	// The day's first weigh-in; the id settles two recorded at the same instant.
	const { results } = await env.DB.prepare(
		`SELECT date, weight_kg FROM (
		   SELECT date, weight_kg,
		     ROW_NUMBER() OVER (PARTITION BY date ORDER BY measured_at, id) AS position
		   FROM weights WHERE date >= ?1 AND date < ?2
		 ) WHERE position = 1 ORDER BY date`,
	)
		.bind(since, before)
		.all<{ date: string; weight_kg: number }>();
	return results.map((row) => ({
		date: row.date,
		weight: Math.round((row.weight_kg / KG_PER_LB) * 10) / 10,
	}));
}

export async function ensureSchema(): Promise<void> {
	await env.DB.batch([
		env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS weights (
			   id TEXT PRIMARY KEY,
			   date TEXT NOT NULL,
			   measured_at INTEGER NOT NULL,
			   weight_kg REAL NOT NULL
			 )`,
		),
		env.DB.prepare("CREATE INDEX IF NOT EXISTS weights_date ON weights (date)"),
	]);
}

/** YYYY-MM-DD in the configured timezone. */
export function localDate(date: Date): string {
	return localIso(date).slice(0, 10);
}

/** ISO 8601 with the configured timezone's offset, e.g. 2026-12-29T07:15:00-06:00. */
export function localIso(date: Date): string {
	// Building a formatter is slow, so one is kept for all records.
	formatter ??= new Intl.DateTimeFormat("en-US", {
		timeZone: env.TIMEZONE,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
		timeZoneName: "longOffset",
	});
	const parts = Object.fromEntries(
		formatter.formatToParts(date).map((part) => [part.type, part.value]),
	);
	const offset = parts.timeZoneName?.replace("GMT", "") || "+00:00";
	return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}
