import { TrackError } from "./tracks.ts";
import { timeoutSignal } from "./timeouts.ts";

// Spotify's Web API, for reading what a Spotify link stands for. The track
// itself is then matched on YouTube Music, as a search is: Spotify never
// allows its audio to be downloaded, so a link only names the songs.
const tokenUrl = "https://accounts.spotify.com/api/token";
const apiUrl = "https://api.spotify.com/v1";
const requestTimeoutMs = 10_000;
// A Spotify id, in every link shape there is: 22 base-62 characters.
const idPattern = /^[0-9A-Za-z]{22}$/;
// How many tracks an album or playlist is read to. Every one of them costs a
// YouTube Music search, and the queue has its own limit, so a collection
// stops here.
const maxCollectionTracks = 100;

/** What kind of thing a Spotify link points at. */
export type SpotifyLinkKind = "track" | "album" | "playlist" | "artist";

/** The parts of a Spotify link that say which item it is. */
export type SpotifyLink = {
  kind: SpotifyLinkKind;
  id: string;
};

const linkKinds = new Set<SpotifyLinkKind>([
  "track",
  "album",
  "playlist",
  "artist",
]);

/**
 * Reads a link copied from Spotify, such as
 * `https://open.spotify.com/track/…?si=…`, its `spotify:track:…` URI, or an
 * `open.spotify.com/intl-de/…` or `/embed/…` share of the same. Spotify's own
 * `spotify.link/…` shortener is resolved separately, over the network, by
 * `resolveSpotifyShortLink`.
 */
export function parseSpotifyLink(input: string): SpotifyLink | undefined {
  const trimmed = input.trim();
  const uri = /^spotify:([a-z]+):([0-9A-Za-z]+)$/i.exec(trimmed);
  if (uri) {
    const kind = uri[1]!.toLowerCase() as SpotifyLinkKind;
    return linkKinds.has(kind) && idPattern.test(uri[2]!)
      ? { kind, id: uri[2]! }
      : undefined;
  }
  const url = URL.parse(trimmed);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return;
  if (url.hostname.toLowerCase() !== "open.spotify.com") return;
  // Share links carry a locale segment (`intl-de`) and embeds an `embed` one;
  // the item's own segments follow them.
  const segments = url.pathname
    .split("/")
    .filter(
      (segment) =>
        segment && !/^intl-[a-z-]+$/i.test(segment) && segment !== "embed",
    );
  const kind = segments[0]?.toLowerCase() as SpotifyLinkKind | undefined;
  const id = segments[1];
  // Just the kind and the id: anything after them is not a share link.
  return kind &&
    linkKinds.has(kind) &&
    id &&
    segments.length === 2 &&
    idPattern.test(id)
    ? { kind, id }
    : undefined;
}

/** Whether a URL is one of Spotify's `spotify.link/…` short links. */
export function isSpotifyShortLink(url: URL) {
  return (
    url.protocol === "https:" && url.hostname.toLowerCase() === "spotify.link"
  );
}

/**
 * Follows a `spotify.link/…` short link to the `open.spotify.com` link it
 * redirects to, and reads that. The redirect is followed by hand so the
 * answer stops at Spotify's own pages.
 */
export async function resolveSpotifyShortLink(
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<SpotifyLink | undefined> {
  let current = url;
  for (let hop = 0; hop < 3; hop++) {
    if (current.hostname.toLowerCase() === "open.spotify.com")
      return parseSpotifyLink(current.href);
    // A short link that points anywhere else is not followed.
    if (current.hostname.toLowerCase() !== "spotify.link") return undefined;
    let response: Response;
    try {
      response = await fetcher(current.href, {
        method: "GET",
        redirect: "manual",
        signal: timeoutSignal("spotify.shortLink", requestTimeoutMs),
      });
    } catch {
      return undefined;
    }
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    if (!location || response.status >= 400) return undefined;
    const next = URL.parse(location, current.href);
    if (!next) return undefined;
    current = next;
  }
  return undefined;
}

/** A song on Spotify, as an album, playlist or track link names it. */
export type SpotifyTrack = {
  title: string;
  artists: string[];
  album?: string;
  /** How long the song runs, when Spotify knows. */
  durationMs?: number;
};

/**
 * An album or playlist: its own name, whose it is, how many tracks Spotify
 * says it holds, and its songs, read up to `maxCollectionTracks`.
 */
export type SpotifyCollection = {
  name: string;
  owner?: string;
  total: number;
  tracks: SpotifyTrack[];
};

/** A track row as playlists and album track lists wrap one. */
type SpotifyApiTrack = {
  type?: string;
  name?: string;
  is_local?: boolean;
  duration_ms?: number;
  artists?: { name?: string }[];
  album?: { name?: string } | null;
};

function apiTrack(track: SpotifyApiTrack): SpotifyTrack | undefined {
  if (track.type && track.type !== "track") return;
  // A playlist row is empty for a song taken off Spotify or one the owner
  // has as a local file; neither can be handed to YouTube Music.
  if (track.is_local) return;
  const title = track.name?.trim();
  const artists = (track.artists ?? [])
    .map((artist) => artist.name?.trim())
    .filter(Boolean) as string[];
  if (!title || !artists.length) return;
  return {
    title,
    artists,
    ...(track.album?.name ? { album: track.album.name } : {}),
    ...(track.duration_ms ? { durationMs: track.duration_ms } : {}),
  };
}

/**
 * Spotify's Web API with client credentials, which read any public playlist,
 * album or track. The client id and secret come from an app registered at
 * <https://developer.spotify.com/dashboard>; a private playlist stays private,
 * whatever account it belongs to.
 */
export class SpotifyClient {
  private token?: { value: string; expiresAt: number };

  constructor(
    private options: {
      clientId: string;
      clientSecret: string;
      fetch?: typeof fetch;
    },
  ) {}

  private async authorization() {
    if (!this.token || this.token.expiresAt <= Date.now()) {
      const basic = Buffer.from(
        `${this.options.clientId}:${this.options.clientSecret}`,
      ).toString("base64");
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(tokenUrl, {
          method: "POST",
          headers: {
            authorization: `Basic ${basic}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "grant_type=client_credentials",
          signal: timeoutSignal("spotify.token", requestTimeoutMs),
        });
      } catch (error) {
        throw new TrackError("Spotify didn’t answer", {
          expected: false,
          detail: String(error),
        });
      }
      // A 400 from the token route is the client id and secret.
      if (!response.ok)
        throw new TrackError("Spotify rejected HuddleFM’s client credentials", {
          detail: `Spotify answered ${response.status}`,
        });
      const token = (await response.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!token.access_token)
        throw new TrackError("Spotify sent something unreadable", {
          expected: false,
          detail: "The token response had no access_token",
        });
      // Renewed comfortably before it lapses.
      this.token = {
        value: token.access_token,
        expiresAt:
          Date.now() + Math.max(0, (token.expires_in ?? 3600) - 60) * 1000,
      };
    }
    return { authorization: `Bearer ${this.token.value}` } as const;
  }

  private async get<T>(path: string, name: string): Promise<T> {
    const headers = {
      accept: "application/json",
      ...(await this.authorization()),
    };
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(`${apiUrl}${path}`, {
        headers,
        signal: timeoutSignal("spotify.request", requestTimeoutMs),
      });
      // An expired token is the one failure worth one retry for.
      if (response.status === 401) {
        this.token = undefined;
        await response.body?.cancel().catch(() => {});
        response = await (this.options.fetch ?? fetch)(`${apiUrl}${path}`, {
          headers: {
            accept: "application/json",
            ...(await this.authorization()),
          },
          signal: timeoutSignal("spotify.retry", requestTimeoutMs),
        });
      }
    } catch (error) {
      throw new TrackError("Spotify didn’t answer", {
        expected: false,
        detail: String(error),
      });
    }
    if (!response.ok) {
      const detail = `Spotify answered ${response.status}`;
      await response.body?.cancel().catch(() => {});
      if (response.status === 404)
        throw new TrackError(
          name === "playlist"
            ? "That playlist is private or doesn’t exist on Spotify anymore"
            : `That ${name} doesn’t exist on Spotify anymore`,
        );
      if (response.status === 403)
        throw new TrackError(
          name === "playlist"
            ? "That playlist is private, so HuddleFM can’t read it"
            : `Spotify refused to share that ${name}`,
        );
      if (response.status === 429)
        throw new TrackError(
          "Spotify is rate limiting HuddleFM; try again in a minute",
          { detail },
        );
      throw new TrackError("Spotify answered with an error", {
        expected: false,
        detail,
      });
    }
    const text = await response.text();
    try {
      return (text ? JSON.parse(text) : undefined) as T;
    } catch {
      throw new TrackError("Spotify sent something unreadable", {
        expected: false,
        detail: `Could not read Spotify's ${name} answer`,
      });
    }
  }

  /** The song a track link points at. */
  async track(id: string): Promise<SpotifyTrack> {
    const found = await this.get<SpotifyApiTrack>(`/tracks/${id}`, "track");
    const track = apiTrack(found ?? {});
    if (!track)
      throw new TrackError("That track isn’t available on Spotify anymore");
    return track;
  }

  /** An album, its artist, and its songs. */
  async album(id: string): Promise<SpotifyCollection> {
    const found = await this.get<{
      name?: string;
      artists?: { name?: string }[];
      tracks?: {
        total?: number;
        items?: SpotifyApiTrack[];
        next?: string | null;
      };
    }>(`/albums/${id}`, "album");
    return this.collection(
      found,
      "album",
      "That album doesn’t exist on Spotify anymore",
    );
  }

  /** A playlist, whose it is, and its songs. */
  async playlist(id: string): Promise<SpotifyCollection> {
    const found = await this.get<{
      name?: string;
      owner?: { display_name?: string };
      tracks?: {
        total?: number;
        items?: ({ track?: SpotifyApiTrack | null } | null)[];
        next?: string | null;
      };
    }>(`/playlists/${id}`, "playlist");
    return this.collection(
      found,
      "playlist",
      "That playlist is private or doesn’t exist on Spotify anymore",
    );
  }

  // Reads an album's or playlist's own first page, then the pages after it,
  // up to the collection's cap. An album wraps its tracks plainly and a
  // playlist one level deeper.
  private async collection(
    found: {
      name?: string;
      artists?: { name?: string }[];
      owner?: { display_name?: string };
      tracks?: {
        total?: number;
        items?: unknown[];
        next?: string | null;
      };
    },
    kind: "album" | "playlist",
    missing: string,
  ): Promise<SpotifyCollection> {
    const title = found.name?.trim();
    if (!title) throw new TrackError(missing);
    const total = found.tracks?.total ?? 0;
    const unwrap = (row: unknown) =>
      kind === "playlist" ? record(row).track : row;
    const firstPage = (found.tracks?.items ?? []).flatMap((row) => {
      const track = apiTrack(record(unwrap(row)));
      return track ? [track] : [];
    });
    const tracks = firstPage.slice(0, maxCollectionTracks);
    // The API's own `next` link carries the next page's offset, which counts
    // rows that were skipped above, so it is followed as given rather than
    // recomputed from the tracks kept.
    let next = found.tracks?.next;
    while (next && tracks.length < maxCollectionTracks) {
      const page = await this.get<{ items?: unknown[]; next?: string | null }>(
        nextUrlPath(next),
        kind,
      );
      const rows = page.items ?? [];
      if (!rows.length) break;
      for (const row of rows) {
        if (tracks.length >= maxCollectionTracks) break;
        const track = apiTrack(record(unwrap(row)));
        if (track) tracks.push(track);
      }
      next = page.next;
    }
    // Whose it is: an album's artist, or a playlist's owner.
    const owner =
      found.artists?.[0]?.name?.trim() ||
      found.owner?.display_name?.trim() ||
      undefined;
    return { name: title, ...(owner ? { owner } : {}), total, tracks };
  }
}

/** A record read from JSON, or an empty one. */
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

// The path and query of one of the API's `next` links, so the pages after the
// first keep coming from Spotify's own API and nowhere else.
function nextUrlPath(next: string) {
  const url = URL.parse(next);
  if (!url || url.hostname !== "api.spotify.com")
    throw new TrackError("Spotify sent something unreadable", {
      expected: false,
      detail: `A ${url?.hostname ?? "missing"} host in Spotify's next page link`,
    });
  // The API's own links carry its `/v1` prefix, which the client adds itself.
  const path = url.pathname.replace(/^\/v1(?=\/|$)/, "");
  return `${path}${url.search}`;
}
