/**
 * Conversions between SQLite's UTC timestamp text and ISO 8601.
 *
 * Tables such as `events` and `token_snapshots` default `created_at` to
 * `strftime('%Y-%m-%dT%H:%M:%f','now')`, which is UTC but carries no zone
 * designator. JavaScript's `Date` parses a zone-less date-time as LOCAL time,
 * so outside UTC every such timestamp was shifted by the local offset (10 hours
 * in Brisbane): the dashboard showed 2:52 AM for a 12:52 PM event and tool
 * durations came out as ~36,000,000 ms. Values are converted on read; the
 * on-disk format is unchanged so existing databases need no migration.
 */

const ZONE_SUFFIX = /(Z|[+-]\d{2}:?\d{2})$/i;
const SQLITE_UTC = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Mark a zone-less SQLite UTC timestamp as UTC. Other strings are returned unchanged. */
export function sqliteUtcToIso(value: string): string {
	if (ZONE_SUFFIX.test(value)) return value;
	if (!SQLITE_UTC.test(value)) return value;
	return `${value.replace(" ", "T")}Z`;
}

/**
 * Convert any parseable timestamp to the stored column format
 * (`YYYY-MM-DDTHH:MM:SS.SSS`, UTC, no zone) so string comparisons in SQL line
 * up with stored rows. Zone-less input is taken as UTC. Unparseable input is
 * returned unchanged.
 */
export function isoToSqliteUtc(value: string): string {
	const ms = Date.parse(sqliteUtcToIso(value));
	if (Number.isNaN(ms)) return value;
	return new Date(ms).toISOString().slice(0, -1);
}
