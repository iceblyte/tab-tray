/**
 * H5 — a small ring buffer behind "Copy debug info".
 *
 * No telemetry: this is only ever read when the user explicitly asks for it, and
 * it is dumped into the clipboard rather than sent anywhere. That is the whole
 * point — a report like "the row stopped collapsing" is unanswerable without the
 * probe result and the host version.
 */

const MAX_LINES = 200;

const lines: string[] = [];

function stringify(value: unknown): string {
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

export function logLine(message: string, ...args: unknown[]): void {
	const text = [message, ...args.map(stringify)].join(' ').trim();
	if (text.length === 0) return;

	lines.push(text);
	if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

export function recentLogs(count = 30): string[] {
	if (count <= 0) return [];
	return lines.slice(-count);
}

/** Test seam: the buffer is module state, so suites need a way to reset it. */
export function clearLogs(): void {
	lines.length = 0;
}
