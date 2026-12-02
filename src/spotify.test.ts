import { expect, test } from "bun:test";
import {
  isSpotifyShortLink,
  parseSpotifyLink,
  resolveSpotifyShortLink,
  SpotifyClient,
  type SpotifyTrack,
} from "./spotify.ts";
import { TrackError, TrackCatalog } from "./tracks.ts";

const trackId = "4uLU6hMCjMI75M1A2tKUQa";
const albumId = "1oW3v5Har9mv9IUgbGqwBb";
const playlistId = "37i9dQZF1DXcBWIGoYBM5T";
const artistId = "6vWDO969PvNqNYHIOW5v0d";

test("reads track, album, playlist and artist links", () => {
  expect(
    parseSpotifyLink(
      `https://open.spotify.com/track/${trackId}?si=abc123&utm_source=copy-link`,
    ),
  ).toEqual({ kind: "track", id: trackId });
  expect(parseSpotifyLink(`https://open.spotify.com/album/${albumId}`)).toEqual(
    { kind: "album", id: albumId },
  );
  expect(
    parseSpotifyLink(`https://open.spotify.com/playlist/${playlistId}/`),
  ).toEqual({ kind: "playlist", id: playlistId });
  expect(
    parseSpotifyLink(`https://open.spotify.com/artist/${artistId}`),
  ).toEqual({ kind: "artist", id: artistId });
  // Share links with a locale, embeds, and spotify: URIs.
  expect(
    parseSpotifyLink(`https://open.spotify.com/intl-de/track/${trackId}`),
  ).toEqual({ kind: "track", id: trackId });
  expect(
    parseSpotifyLink(`https://open.spotify.com/embed/album/${albumId}`),
  ).toEqual({ kind: "album", id: albumId });
  expect(parseSpotifyLink(`spotify:track:${trackId}`)).toEqual({
    kind: "track",
    id: trackId,
  });
  expect(parseSpotifyLink(`spotify:playlist:${playlistId}`)).toEqual({
    kind: "playlist",
    id: playlistId,
  });
});

test("turns down what is not a Spotify item link", () => {
  for (const link of [
    "https://open.spotify.com/show/abc",
    "https://open.spotify.com/track/short",
    `https://open.spotify.com/track/${trackId}/extra`,
    "https://open.spotify.com/",
    "https://spotify.link/abc123",
    "https://www.youtube.com/watch?v=aaaaaaaaaaa",
    "spotify:track:short",
    "spotify:episode:abcdef",
    "not a link",
    "",
  ])
    expect(parseSpotifyLink(link)).toBeUndefined();
});

test("spots Spotify's own short links", () => {
  expect(isSpotifyShortLink(new URL("https://spotify.link/abc123"))).toBeTrue();
  expect(
    isSpotifyShortLink(new URL(`https://open.spotify.com/track/${trackId}`)),
  ).toBeFalse();
});

test("follows a short link to the open.spotify.com link it points at", async () => {
  const fetcher = (async (url: string) => {
    expect(url).toBe("https://spotify.link/abc123");
    return new Response(null, {
      status: 302,
      headers: { location: `https://open.spotify.com/track/${trackId}?si=x` },
    });
  }) as unknown as typeof fetch;
  expect(
    await resolveSpotifyShortLink(
      new URL("https://spotify.link/abc123"),
      fetcher,
    ),
  ).toEqual({ kind: "track", id: trackId });
});

test("does not follow a short link off Spotify", async () => {
  const fetcher = (async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://evil.example.com/track/x" },
    })) as unknown as typeof fetch;
  expect(
    await resolveSpotifyShortLink(
      new URL("https://spotify.link/abc123"),
      fetcher,
    ),
  ).toBeUndefined();
  const failing = (async () => {
    throw new Error("down");
  }) as unknown as typeof fetch;
  expect(
    await resolveSpotifyShortLink(
      new URL("https://spotify.link/abc123"),
      failing,
    ),
  ).toBeUndefined();
});

const tokenBody = { access_token: "token", expires_in: 3600 };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A Spotify API double, routing by URL, which counts token requests. */
function api(routes: Record<string, (url: string) => Response>) {
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(url);
    for (const [prefix, respond] of Object.entries(routes))
      if (url.startsWith(prefix)) return respond(url);
    return new Response(null, { status: 500 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const clientWith = (fetcher: typeof fetch) =>
  new SpotifyClient({ clientId: "id", clientSecret: "secret", fetch: fetcher });

test("reads a track with one token for every call after", async () => {
  const { fetcher, calls } = api({
    "https://accounts.spotify.com/api/token": () => json(tokenBody),
    "https://api.spotify.com/v1/tracks/": () =>
      json({
        name: "Karma Police",
        artists: [{ name: "Radiohead" }],
        album: { name: "OK Computer" },
        duration_ms: 261000,
      }),
  });
  const client = clientWith(fetcher);
  expect(await client.track(trackId)).toEqual({
    title: "Karma Police",
    artists: ["Radiohead"],
    album: "OK Computer",
    durationMs: 261000,
  });
  await client.track(trackId);
  expect(calls.filter((url) => url.includes("accounts.spotify"))).toHaveLength(
    1,
  );
});

test("an expired token is fetched again, once", async () => {
  let authorized = 0;
  const fetcher = (async (url: string) => {
    if (url.includes("accounts.spotify")) return json(tokenBody);
    return authorized++ === 0
      ? new Response(null, { status: 401 })
      : json({ name: "Song", artists: [{ name: "Band" }] });
  }) as unknown as typeof fetch;
  const track = await clientWith(fetcher).track(trackId);
  expect(track).toEqual({ title: "Song", artists: ["Band"] });
});

test("a playlist's pages are read in order, skipping what is gone", async () => {
  const paged = api({
    "https://accounts.spotify.com/api/token": () => json(tokenBody),
    // The tracks page first: it would also match the playlist's own prefix.
    [`https://api.spotify.com/v1/playlists/${playlistId}/tracks`]: () =>
      json({
        items: [
          { track: { name: "Third", artists: [{ name: "Band" }] } },
          // A song taken off Spotify, a local file, and a row with no
          // artist are all skipped.
          { track: null },
          { track: { name: "Gone", artists: [] } },
          {
            track: { is_local: true, name: "Local", artists: [{ name: "Me" }] },
          },
        ],
        next: null,
      }),
    [`https://api.spotify.com/v1/playlists/${playlistId}`]: () =>
      json({
        name: "Mix",
        owner: { display_name: "Colten" },
        tracks: {
          total: 3,
          items: [
            { track: { name: "First", artists: [{ name: "Band" }] } },
            { track: { name: "Second", artists: [{ name: "Band" }] } },
          ],
          next: `https://api.spotify.com/v1/playlists/${playlistId}/tracks?offset=2&limit=100`,
        },
      }),
  });
  expect(await clientWith(paged.fetcher).playlist(playlistId)).toEqual({
    name: "Mix",
    owner: "Colten",
    total: 3,
    tracks: [
      { title: "First", artists: ["Band"] },
      { title: "Second", artists: ["Band"] },
      { title: "Third", artists: ["Band"] },
    ],
  });
});

test("reads an album and its artist", async () => {
  const { fetcher } = api({
    "https://accounts.spotify.com/api/token": () => json(tokenBody),
    [`https://api.spotify.com/v1/albums/${albumId}`]: () =>
      json({
        name: "OK Computer",
        artists: [{ name: "Radiohead" }],
        tracks: {
          total: 1,
          items: [
            {
              name: "Karma Police",
              artists: [{ name: "Radiohead" }],
              duration_ms: 261000,
            },
          ],
          next: null,
        },
      }),
  });
  expect(await clientWith(fetcher).album(albumId)).toEqual({
    name: "OK Computer",
    owner: "Radiohead",
    total: 1,
    tracks: [
      {
        title: "Karma Police",
        artists: ["Radiohead"],
        durationMs: 261000,
      },
    ],
  });
});

test("a playlist stops at the collection cap", async () => {
  const { fetcher, calls } = api({
    "https://accounts.spotify.com/api/token": () => json(tokenBody),
    // The tracks page first: it would also match the playlist's own prefix.
    [`https://api.spotify.com/v1/playlists/${playlistId}/tracks`]: () =>
      json({
        items: Array.from({ length: 100 }, (_, i) => ({
          track: { name: `Song ${i}`, artists: [{ name: "Band" }] },
        })),
        next: "https://api.spotify.com/v1/never",
      }),
    [`https://api.spotify.com/v1/playlists/${playlistId}`]: () =>
      json({
        name: "Huge",
        tracks: {
          total: 5000,
          items: [{ track: { name: "First", artists: [{ name: "Band" }] } }],
          next: `https://api.spotify.com/v1/playlists/${playlistId}/tracks?offset=1&limit=100`,
        },
      }),
  });
  const collection = await clientWith(fetcher).playlist(playlistId);
  expect(collection.total).toBe(5000);
  expect(collection.tracks).toHaveLength(100);
  expect(collection.tracks[0]).toEqual({ title: "First", artists: ["Band"] });
  // The cap stops the paging: the third page is never read.
  expect(calls.some((url) => url.includes("/never"))).toBeFalse();
});

test("Spotify's failures say what happened", async () => {
  const failing = (status: number) =>
    api({
      "https://accounts.spotify.com/api/token": () => json(tokenBody),
      "https://api.spotify.com/v1/": () => new Response(null, { status }),
    }).fetcher;
  const missing = await clientWith(failing(404))
    .playlist(playlistId)
    .catch((error) => error);
  expect(missing).toBeInstanceOf(TrackError);
  expect(missing.message).toBe(
    "That playlist is private or doesn’t exist on Spotify anymore",
  );
  const forbidden = await clientWith(failing(403))
    .playlist(playlistId)
    .catch((error) => error);
  expect(forbidden.message).toBe(
    "That playlist is private, so HuddleFM can’t read it",
  );
  const limited = await clientWith(failing(429))
    .track(trackId)
    .catch((error) => error);
  expect(limited.message).toBe(
    "Spotify is rate limiting HuddleFM; try again in a minute",
  );
  const badCreds = api({
    "https://accounts.spotify.com/api/token": () =>
      new Response(null, { status: 400 }),
  }).fetcher;
  const rejected = await clientWith(badCreds)
    .track(trackId)
    .catch((error) => error);
  expect(rejected).toBeInstanceOf(TrackError);
  expect(rejected.message).toBe(
    "Spotify rejected HuddleFM’s client credentials",
  );
});

const testCatalog = (spotify?: { clientId: string; clientSecret: string }) =>
  new TrackCatalog({
    durationSeconds: 1_200,
    downloadBytes: 100_000_000,
    ...(spotify ? { spotify } : {}),
  });

const musicSong = (videoId: string, name: string, artist: string) => ({
  videoId,
  name,
  artist: { name: artist },
  album: { name: "OK Computer" },
  duration: 261,
  thumbnails: [{ url: "art" }],
});

/** A catalog whose Spotify client and YouTube Music answers are staged. */
function stagedCatalog(
  spotify: unknown,
  searchSongs: (query: string) => unknown[],
) {
  const catalog = testCatalog({ clientId: "id", clientSecret: "secret" });
  Reflect.set(catalog, "spotify", spotify);
  Reflect.set(catalog, "music", { searchSongs });
  return catalog;
}

test("a Spotify track link offers its YouTube Music match", async () => {
  const spotify = {
    track: async (): Promise<SpotifyTrack> => ({
      title: "Karma Police",
      artists: ["Radiohead"],
      album: "OK Computer",
      durationMs: 261_000,
    }),
  };
  const catalog = stagedCatalog(spotify, (query) => {
    expect(query).toBe("Karma Police Radiohead");
    return [musicSong("abcdefghijk", "Karma Police", "Radiohead")];
  });
  const options = await catalog.suggestions(
    `https://open.spotify.com/track/${trackId}?si=xyz`,
    { songs: true, bulk: false },
  );
  expect(options).toHaveLength(1);
  expect(options[0]!.text.text).toBe("Karma Police — Radiohead · 4:21");
  const track = await catalog.resolve(options[0]!.value);
  expect(track).toEqual({
    sourceInput: "https://music.youtube.com/watch?v=abcdefghijk",
    canonicalUrl: "https://music.youtube.com/watch?v=abcdefghijk",
    sourceId: "abcdefghijk",
    title: "Karma Police",
    artist: "Radiohead",
    album: "OK Computer",
    duration: 261,
    artwork: "art",
    kind: "song",
  });
});

test("a Spotify playlist link offers the collection to add whole", async () => {
  const spotify = {
    playlist: async () => ({
      name: "Mix",
      owner: "Colten",
      total: 2,
      tracks: [
        { title: "First Song", artists: ["Radiohead"] },
        { title: "Second Song", artists: ["Radiohead"] },
      ],
    }),
  };
  const catalog = stagedCatalog(spotify, (query) =>
    query.includes("Second")
      ? []
      : [musicSong("aaaaaaaaaaa", "First Song", "Radiohead")],
  );
  const options = await catalog.suggestions(
    `https://open.spotify.com/playlist/${playlistId}`,
    { songs: true, bulk: true },
  );
  // The collection, and the raw link as the fallback.
  expect(options).toHaveLength(2);
  expect(options[0]!.text.text).toBe("Add playlist: Mix — Colten · 2 tracks");
  // Only the song YouTube Music has comes back, in the playlist's order.
  const tracks = await catalog.resolve(options[0]!.value);
  expect(Array.isArray(tracks)).toBeTrue();
  expect((tracks as { title: string }[]).map((track) => track.title)).toEqual([
    "First Song",
  ]);
});

test("a Spotify track pasted on its own resolves to its match", async () => {
  const spotify = {
    track: async (): Promise<SpotifyTrack> => ({
      title: "Karma Police",
      artists: ["Radiohead"],
    }),
  };
  const catalog = stagedCatalog(spotify, () => [
    musicSong("abcdefghijk", "Karma Police", "Radiohead"),
  ]);
  const track = await catalog.resolveUrl(
    `https://open.spotify.com/track/${trackId}`,
  );
  expect(track.sourceId).toBe("abcdefghijk");
});

test("Spotify albums and artists pasted on their own say how to add them", async () => {
  const catalog = stagedCatalog({}, () => []);
  const album = await catalog
    .resolveUrl(`https://open.spotify.com/album/${albumId}`)
    .catch((error) => error);
  expect(album).toBeInstanceOf(TrackError);
  expect(album.message).toBe(
    "Spotify playlists and albums are added whole; paste the link into Add to queue or mention HuddleFM with it",
  );
  const artist = await catalog
    .resolveUrl(`https://open.spotify.com/artist/${artistId}`)
    .catch((error) => error);
  expect(artist.message).toBe(
    "That link is a Spotify artist; share a playlist, album or track instead",
  );
});

test("without credentials a Spotify link stays a plain link", async () => {
  const catalog = testCatalog();
  const options = await catalog.suggestions(
    `https://open.spotify.com/track/${trackId}`,
    { songs: true, bulk: true },
  );
  expect(options).toHaveLength(1);
  expect(options[0]!.text.text).toBe(
    `Link: https://open.spotify.com/track/${trackId}`,
  );
  const error = await catalog
    .resolveUrl(`https://open.spotify.com/track/${trackId}`)
    .catch((error) => error);
  expect(error).toBeInstanceOf(TrackError);
  expect(error.message).toContain("SPOTIFY_CLIENT_ID");
});
