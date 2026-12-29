/** The monthly report: pure functions, so they can be tested without Cloudflare. */

export interface Reading {
	date: string;
	weight: number;
}

const LIMIT_PERCENT = 3;
/** A month needs this many weigh-ins to be a baseline, or to be given the all-clear. */
const MIN_DAYS = 14;

/** The month `count` months after `month` (before it, if negative). Both are YYYY-MM. */
function addMonths(month: string, count: number): string {
	const date = new Date(`${month}-01T00:00:00Z`);
	date.setUTCMonth(date.getUTCMonth() + count);
	return date.toISOString().slice(0, 7);
}

export const previousMonth = (month: string): string => addMonths(month, -1);
export const nextMonth = (month: string): string => addMonths(month, 1);

/** True at 6 AM local time on the 1st of a month. `local` is an ISO time with offset. */
export function isReportTime(local: string): boolean {
	return local.slice(8, 10) === "01" && local.slice(11, 13) === "06";
}

/** Rounds to the one decimal place shown in the email. */
function tenth(value: number): number {
	return Math.round(value * 10) / 10;
}

function median(values: Array<number>): number {
	const sorted = values.toSorted((a, b) => a - b);
	const middle = sorted.length >> 1;
	const upper = sorted[middle] ?? 0;
	return sorted.length % 2 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

/** `month` is YYYY-MM; `readings` must cover that month and the one before it. */
export function buildReport(
	readings: Array<Reading>,
	month: string,
): { subject: string; text: string } {
	const current = readings.filter((r) => r.date.startsWith(month));
	const previous = readings.filter((r) => r.date.startsWith(previousMonth(month)));
	const [first] = current;
	if (!first) {
		return {
			subject: `Weight report ${month}: no data`,
			text: `No weigh-ins were recorded in ${month}. Check that HC Webhook is still syncing.`,
		};
	}

	const usePrevious = previous.length >= MIN_DAYS;
	const basis = usePrevious ? previous : current;
	const baseline = median(basis.map((r) => r.weight));
	// Rounded, so the verdict always agrees with the range printed in the email.
	const low = tenth(baseline * (1 - LIMIT_PERCENT / 100));
	const high = tenth(baseline * (1 + LIMIT_PERCENT / 100));

	let min = first;
	let max = first;
	for (const reading of current) {
		if (reading.weight < min.weight) {
			min = reading;
		}
		if (reading.weight > max.weight) {
			max = reading;
		}
	}

	const inRange = (r: Reading) => r.weight >= low && r.weight <= high;
	const line = (label: string, r: Reading) => {
		const percent = tenth(((r.weight - baseline) / baseline) * 100);
		const sign = percent >= 0 ? "+" : "";
		return `${label}: ${r.weight.toFixed(1)} lb on ${r.date} (${sign}${percent.toFixed(1)}%) - ${inRange(r) ? "within" : "OUTSIDE"}`;
	};
	// Too few weigh-ins can't show that all is well, but can show that it isn't.
	let verdict = `within ${LIMIT_PERCENT}%`;
	if (!inRange(min) || !inRange(max)) {
		verdict = `outside ${LIMIT_PERCENT}%`;
	} else if (current.length < MIN_DAYS) {
		verdict = "not enough data";
	}
	const [year, monthNumber] = month.split("-").map(Number);
	const daysInMonth = new Date(Date.UTC(year ?? 0, monthNumber ?? 0, 0)).getUTCDate();
	const latest = current
		.map((r) => r.date)
		.toSorted()
		.at(-1);

	return {
		subject: `Weight report ${month}: ${verdict}`,
		text: [
			`Baseline: ${baseline.toFixed(1)} lb, the median of ${usePrevious ? previousMonth(month) : month} (${basis.length} weigh-ins)`,
			`Allowed range: ${low.toFixed(1)} to ${high.toFixed(1)} lb`,
			"",
			line("Minimum", min),
			line("Maximum", max),
			"",
			`Weigh-ins in ${month}: ${current.length} of ${daysInMonth} days`,
			`Last weigh-in: ${latest}`,
		].join("\n"),
	};
}
