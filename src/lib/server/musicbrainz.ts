/**
 * No API key needed, but two hard requirements from their usage policy:
 *   1. Rate limit is 1 request/second — stricter than Tenrai's 3/sec. Their
 *      rate-limit response is 503, not 429.
 *   2. Every request MUST send a descriptive User-Agent identifying the
 *      app and a contact point, or you risk being blocked outright.
 *      Replace the placeholder URL below with your actual deployed URL
 *      (or an email) before shipping to production.
 *
 * track_count / duration_seconds are left null at album-import time
 * (a release-level lookup is a second API call beyond what's needed for the album itself)
 * but get filled in lazily by importAlbumTracks() the first time someone actually browses the track list - see that function for details.
 * Label is fetched eagerly at import time via fetchFirstLabel().
 */

import { eq } from "drizzle-orm";
import { db } from "#lib/server/db/index.ts";
import { type MusicMetadata, mediaExternalIds, mediaItems, mediaMetadata } from "#lib/server/db/schema.ts";
import { buildSlug, findExistingMediaId, linkGenres } from "#lib/server/media-import.ts";
import { createPart, findFlatParts } from "#lib/server/parts.ts";
import { abortableDelay, createThrottle } from "./rate-limit";

const MB_BASE = "https://musicbrainz.org/ws/2";
const COVER_ART_BASE = "https://coverartarchive.org";

const USER_AGENT = "Omnilog/0.1 (gitclavesi@gmail.com)";

/**
 * MusicBrainz can return partial dates like "1979-12" (year-month) or "1979"
 * (year-only) when the exact day isn't known — but Postgres's `date` column
 * requires a full YYYY-MM-DD string. Pad to the first day of the month (or
 * Jan 1 for year-only) rather than dropping the date entirely, so at least
 * the year/month are preserved for browsing and sorting.
 */
function normalizeDate(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const parts = raw.split("-");
	if (parts.length === 3) return raw; // already YYYY-MM-DD
	if (parts.length === 2) return `${parts[0]}-${parts[1]}-01`; // YYYY-MM → YYYY-MM-01
	if (parts.length === 1 && parts[0].length === 4) return `${parts[0]}-01-01`; // YYYY → YYYY-01-01
	return null; // unrecognized format — better null than a bad date
}

const throttled = createThrottle(1100); // just over 1/sec, matches MB's stated limit

async function mbFetch<T>(path: string, signal?: AbortSignal, retriesLeft = 2): Promise<T> {
	return throttled(async () => {
		const res = await fetch(`${MB_BASE}${path}`, {
			headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
			signal,
		});

		if (res.status === 503) {
			if (retriesLeft <= 0) {
				throw new Error(`MusicBrainz ${path} failed: rate limited, retries exhausted`);
			}
			await abortableDelay(1500, signal);
			return mbFetch<T>(path, signal, retriesLeft - 1);
		}

		if (!res.ok) {
			throw new Error(`MusicBrainz ${path} failed: ${res.status} ${res.statusText}`);
		}
		return res.json() as Promise<T>;
	}, signal);
}

// ============================================================================
// Raw response shapes (only the fields we use)
// ============================================================================

type MbArtistCredit = { name: string; artist: { name: string } };

type MbReleaseGroupSearchRaw = {
	id: string; // MBID, a UUID string — not an integer like other sources
	title: string;
	score?: number | string; // Lucene relevance, 0-100; MB serialises it as a string
	count?: number | string; // number of releases (pressings/reissues) in the group
	releases?: { id: string }[];
	"primary-type"?: string; // "Album", "EP", "Single", "Compilation"
	"secondary-types"?: string[]; // "Compilation", "Live", "Remix", "Soundtrack", ...
	"first-release-date"?: string;
	"artist-credit"?: MbArtistCredit[];
};

type MbLabelInfo = { label?: { name: string } };
type MbRelease = { id: string; "label-info"?: MbLabelInfo[] };

type MbReleaseGroupDetailRaw = {
	id: string;
	title: string;
	"primary-type"?: string;
	"first-release-date"?: string;
	"artist-credit"?: MbArtistCredit[];
	genres?: { name: string; count: number }[];
};

type MbCoverArtResponse = {
	images: { image: string; thumbnails: { large?: string; small?: string } }[];
};

// ============================================================================
// Public: search hit type
// ============================================================================

import type { MusicBrainzSearchHit, MusicPrimaryType } from "#lib/types/search.ts";

// ============================================================================
// Public: search
// ============================================================================

/**
 * Only DISPLAY results are shown, but MusicBrainz scores every exact title
 * match identically — searching "Rumours" returns a wall of tied hits and the
 * famous one isn't necessarily among the first ten. Over-fetch, re-rank, then
 * slice.
 */
const MB_SEARCH_FETCH_LIMIT = 25;
const MB_SEARCH_DISPLAY_LIMIT = 10;

/**
 * Secondary types that describe a repackaging rather than an original
 * release. Demoted rather than excluded — people do log live albums and
 * soundtracks, they just shouldn't outrank the studio album someone is
 * almost certainly looking for.
 */
const DEMOTED_SECONDARY_TYPES = new Set(["Compilation", "Live", "Remix", "DJ-mix", "Mixtape/Street", "Demo"]);

const SECONDARY_TYPE_PENALTY = 25;

/**
 * Singles are included so the type filter has something to show, but they're
 * a large share of what a bare title search returns and rarely what someone
 * means. Penalised more lightly than a repackaging — an exact single match
 * still beats a loose album match.
 */
const SINGLE_PENALTY = 12;

/** Maps our filter values onto MusicBrainz's `primarytype` field. */
const PRIMARY_TYPE_QUERY: Record<Exclude<MusicPrimaryType, "all">, string> = {
	album: "Album",
	ep: "EP",
	single: "Single",
};

const ALL_PRIMARY_TYPES = "Album OR EP OR Single";

/**
 * Escape characters with meaning in Lucene, which is what MusicBrainz's
 * search server parses. Their docs are explicit that a literal search
 * requires this on top of URL encoding.
 *
 * Without it, "AC/DC" opens a regex, and a stray ":" or "-" silently changes
 * the query's meaning. Returns null when nothing usable survives.
 */
function escapeLucene(query: string): string | null {
	const trimmed = query.trim();
	if (!trimmed) return null;
	// Single pass — escaping in two passes would re-escape the backslashes
	// added by the first. `&` and `|` are escaped individually rather than as
	// the `&&`/`||` operators, which is equivalent and avoids the ordering
	// problem entirely.
	const escaped = trimmed.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&");
	return escaped.trim().length > 0 ? escaped : null;
}

/**
 * How many releases (pressings, reissues, regional editions) belong to this
 * group. MusicBrainz has no popularity metric, but this is a decent proxy:
 * Fleetwood Mac's "Rumours" has been pressed dozens of times, an obscure
 * album of the same name once. Serves the role total_rating_count does for
 * games.
 */
function releaseCount(g: MbReleaseGroupSearchRaw): number {
	const declared = Number(g.count ?? 0) || 0;
	return declared > 0 ? declared : (g.releases?.length ?? 0);
}

/**
 * Relevance with type penalties applied. MusicBrainz's own score dominates;
 * the penalties only reorder things it considered equally good.
 */
function rankScore(g: MbReleaseGroupSearchRaw): number {
	// MusicBrainz serialises `score` as a string; coerce rather than trust it.
	const base = Number(g.score ?? 0) || 0;
	const secondary = g["secondary-types"] ?? [];
	const repackaged = secondary.some((t) => DEMOTED_SECONDARY_TYPES.has(t));
	const isSingle = g["primary-type"] === "Single";
	return base - (repackaged ? SECONDARY_TYPE_PENALTY : 0) - (isSingle ? SINGLE_PENALTY : 0);
}

/**
 * Rank, then break ties on release count.
 *
 * The tiebreak is the important half: MusicBrainz hands back a pile of
 * identical 100s for any well-known title, and release count is what
 * separates the famous album from everything else sharing its name.
 */
function compareByRelevance(a: MbReleaseGroupSearchRaw, b: MbReleaseGroupSearchRaw): number {
	const byScore = rankScore(b) - rankScore(a);
	if (byScore !== 0) return byScore;
	return releaseCount(b) - releaseCount(a);
}

/**
 * Match the query against the title *or* the artist, so both "rumours" and
 * "fleetwood mac" work, and "rumours fleetwood mac" ranks the right album
 * highest — Lucene ORs the terms, so the release group matching all three
 * scores above ones matching only some.
 */
function buildSearchQuery(escaped: string, primaryType: MusicPrimaryType): string {
	const types = primaryType === "all" ? ALL_PRIMARY_TYPES : PRIMARY_TYPE_QUERY[primaryType];
	return `(releasegroup:(${escaped}) OR artist:(${escaped})) AND primarytype:(${types})`;
}

async function fetchReleaseGroups(luceneQuery: string, signal?: AbortSignal): Promise<MbReleaseGroupSearchRaw[]> {
	const data = await mbFetch<{ "release-groups": MbReleaseGroupSearchRaw[] }>(
		`/release-group/?query=${encodeURIComponent(luceneQuery)}&fmt=json&limit=${MB_SEARCH_FETCH_LIMIT}`,
		signal,
	);
	return data["release-groups"] ?? [];
}

export async function searchAlbums(
	query: string,
	signal?: AbortSignal,
	opts: { primaryType?: MusicPrimaryType } = {},
): Promise<MusicBrainzSearchHit[]> {
	const escaped = escapeLucene(query);
	if (!escaped) return [];

	const primaryType = opts.primaryType ?? "all";

	let groups: MbReleaseGroupSearchRaw[];
	try {
		groups = await fetchReleaseGroups(buildSearchQuery(escaped, primaryType), signal);
	} catch (err) {
		if (signal?.aborted) throw err;
		// A malformed structured query shouldn't take music search down —
		// retry with the bare escaped terms, which is the older query shape.
		console.error("MusicBrainz structured search failed, falling back to plain query:", err);
		groups = await fetchReleaseGroups(escaped, signal);
	}

	// Rank before slicing, so the cover art lookups below only run for the
	// results actually being returned. Cover Art Archive has no batch
	// endpoint — each one is its own request.
	const ranked = groups.sort(compareByRelevance).slice(0, MB_SEARCH_DISPLAY_LIMIT);

	// A given release group frequently has no registered art at all — treat
	// a failure/404 here as "no cover", not an error worth surfacing.
	const withCovers = await Promise.all(
		ranked.map(async (g) => {
			const coverUrl = await fetchCoverArtUrl(g.id, signal).catch(() => null);
			return { g, coverUrl };
		}),
	);

	return withCovers.map(
		({ g, coverUrl }): MusicBrainzSearchHit => ({
			type: "music",
			id: g.id,
			title: g.title,
			artists: (g["artist-credit"] ?? []).map((a) => a.artist.name),
			year: g["first-release-date"] ? Number(g["first-release-date"].slice(0, 4)) : null,
			primaryType: g["primary-type"] ?? null,
			coverUrl,
		}),
	);
}

async function fetchCoverArtUrl(releaseGroupMbid: string, signal?: AbortSignal): Promise<string | null> {
	const res = await fetch(`${COVER_ART_BASE}/release-group/${releaseGroupMbid}`, {
		headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
		signal,
	});
	if (!res.ok) return null; // 404 is the common/expected case — no art registered
	const data = (await res.json()) as MbCoverArtResponse;
	const first = data.images?.[0];
	return first?.thumbnails?.large ?? first?.image ?? null;
}

// ============================================================================
// Public: fetch details (for import)
// ============================================================================

async function fetchAlbumDetails(mbid: string): Promise<MbReleaseGroupDetailRaw> {
	// release-group only supports artist-credits (+ genres via tag API).
	// labels is valid on /release, not here — see fetchFirstLabel().
	return mbFetch<MbReleaseGroupDetailRaw>(`/release-group/${mbid}?fmt=json&inc=artist-credits+genres`);
}

async function fetchFirstLabel(releaseGroupMbid: string): Promise<string | null> {
	const data = await mbFetch<{ releases: MbRelease[] }>(
		`/release?release-group=${releaseGroupMbid}&fmt=json&inc=labels&limit=1`,
	);
	return data.releases?.[0]?.["label-info"]?.[0]?.label?.name ?? null;
}

// ============================================================================
// Import: idempotent, mirrors the other import*() functions
// ============================================================================

export async function importAlbum(mbid: string): Promise<string> {
	const existing = await findExistingMediaId("musicbrainz", mbid);
	if (existing) return existing;

	const album = await fetchAlbumDetails(mbid);
	const [coverUrl, label] = await Promise.all([
		fetchCoverArtUrl(mbid).catch(() => null),
		fetchFirstLabel(mbid).catch(() => null),
	]);

	const releaseDate = normalizeDate(album["first-release-date"]);
	const artists = (album["artist-credit"] ?? []).map((a) => a.artist.name);

	return db.transaction(async (tx) => {
		const [inserted] = await tx
			.insert(mediaItems)
			.values({
				slug: buildSlug(album.title, releaseDate, "music", mbid),
				mediaType: "music",
				title: album.title,
				originalTitle: null,
				description: null, // MusicBrainz doesn't provide album descriptions
				releaseDate,
				coverImageUrl: coverUrl,
				backdropImageUrl: null,
			})
			.returning({ id: mediaItems.id });

		const mediaItemId = inserted.id;

		await tx.insert(mediaExternalIds).values({
			mediaItemId,
			source: "musicbrainz",
			externalId: mbid,
			url: `https://musicbrainz.org/release-group/${mbid}`,
		});

		const metadata: MusicMetadata = {
			type: "music",
			artists,
			track_count: null, // filled in lazily by importAlbumTracks() when tracks are first browsed
			duration_seconds: null, // same
			label,
			album_type: album["primary-type"]?.toLowerCase() ?? null,
		};

		await tx.insert(mediaMetadata).values({ mediaItemId, metadata });

		if (album.genres?.length) {
			await linkGenres(tx, mediaItemId, album.genres);
		}

		return mediaItemId;
	});
}

// ============================================================================
// Import: album tracks
//
// Deferred at album-import time (see file header) — a track listing needs
// a release-level lookup beyond the release-group data used for the album
// itself, which isn't worth the extra API call for every album imported,
// most of which nobody will ever browse track-by-track.
// Lazy + cached in media_parts, same pattern as TV/anime episodes: only fetched the first time someone actually views the track list.
//
// A release-group can have multiple releases (regional variants, reissues,
// deluxe editions, etc.) with different track lists — this picks whichever
// release MusicBrainz returns first as "representative" rather than trying
// to determine a canonical one, which MusicBrainz itself doesn't expose a
// clean way to do.
// ============================================================================

type MbTrackRaw = {
	title: string;
	length: number | null; // milliseconds
};

type MbMedium = { tracks?: MbTrackRaw[] };
type MbReleaseWithMedia = { media?: MbMedium[] };

async function fetchRepresentativeReleaseId(releaseGroupMbid: string): Promise<string | null> {
	const data = await mbFetch<{ releases: { id: string }[] }>(
		`/release?release-group=${releaseGroupMbid}&fmt=json&limit=1`,
	);
	return data.releases?.[0]?.id ?? null;
}

async function fetchReleaseTracks(releaseId: string): Promise<{ title: string; lengthMs: number | null }[]> {
	const data = await mbFetch<MbReleaseWithMedia>(`/release/${releaseId}?fmt=json&inc=recordings`);

	// Flatten multi-disc releases into one sequential track list — "Disc 2
	// Track 3" style per-medium numbering would need a schema change.
	const tracks: { title: string; lengthMs: number | null }[] = [];
	for (const medium of data.media ?? []) {
		for (const t of medium.tracks ?? []) {
			tracks.push({ title: t.title, lengthMs: t.length });
		}
	}
	return tracks;
}

export async function importAlbumTracks(mediaItemId: string, mbid: string) {
	const existing = await findFlatParts(mediaItemId, "track");
	if (existing.length > 0) return existing;

	const releaseId = await fetchRepresentativeReleaseId(mbid);
	if (!releaseId) return []; // no releases registered for this release-group — nothing to import

	const tracks = await fetchReleaseTracks(releaseId);
	if (tracks.length === 0) return [];

	await db.transaction(async (tx) => {
		let position = 1;
		for (const t of tracks) {
			await createPart(tx, {
				mediaItemId,
				parentPartId: null,
				partType: "track",
				partNumber: position++,
				title: t.title,
				releaseDate: null,
				metadata: { durationMs: t.lengthMs },
			});
		}

		// Now that we have real track data, fill in the album-level
		// track_count/duration_seconds that were left null at import time.
		const [currentMeta] = await tx
			.select()
			.from(mediaMetadata)
			.where(eq(mediaMetadata.mediaItemId, mediaItemId))
			.limit(1);

		if (currentMeta && currentMeta.metadata.type === "music") {
			const knownDurations = tracks.filter((t) => t.lengthMs !== null);
			const totalMs = knownDurations.reduce((sum, t) => sum + (t.lengthMs ?? 0), 0);

			await tx
				.update(mediaMetadata)
				.set({
					metadata: {
						...currentMeta.metadata,
						track_count: tracks.length,
						// Only meaningful if every track reported a duration —
						// otherwise a partial sum would understate the runtime.
						duration_seconds: knownDurations.length === tracks.length ? Math.round(totalMs / 1000) : null,
					},
				})
				.where(eq(mediaMetadata.mediaItemId, mediaItemId));
		}
	});

	return findFlatParts(mediaItemId, "track");
}
