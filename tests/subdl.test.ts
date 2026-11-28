import { describe, expect, it, mock } from "bun:test";
import zlib from "node:zlib";
import {
  fetchSubdlSubtitles,
  normalizeSubdlLang,
  subdlToCandidates,
  isSubdlSubtitleUrl,
  extractSubtitleFromZip,
} from "../src/utils/subdl";

describe("isSubdlSubtitleUrl", () => {
  it("identifies Subdl download links correctly", () => {
    expect(
      isSubdlSubtitleUrl("https://dl.subdl.com/subtitle/123-456.zip?api_key=subdl_test"),
    ).toBe(true);
    expect(
      isSubdlSubtitleUrl("https://example.com/sub.zip?api_key=subdl_123"),
    ).toBe(true);
    expect(
      isSubdlSubtitleUrl("https://sub.wyzie.io/c/123/id/456"),
    ).toBe(false);
  });
});

const sampleSubdlJson = {
  status: true,
  subtitles: [
    {
      release_name: "Show.S03E04.1080p.x265",
      lang: "English",
      language: "EN",
      url: "/subtitle/1-ep4.zip?api_key=key",
      season: 3,
      episode: 4,
      full_season: false,
    },
    {
      release_name: "Show.S03.Pack",
      lang: "English",
      language: "EN",
      url: "/subtitle/2-pack.zip?api_key=key",
      season: 3,
      episode: null,
      full_season: true,
    },
    {
      release_name: "Show.S03E04.Vi",
      lang: "Vietnamese",
      language: "VI",
      url: "/subtitle/3-vi.zip?api_key=key",
      season: 3,
      episode: 4,
      full_season: false,
    },
  ],
};

describe("fetchSubdlSubtitles", () => {
  it("queries Subdl API and prioritizes exact episode match", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(new Response(JSON.stringify(sampleSubdlJson), { status: 200 })),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const res = await fetchSubdlSubtitles("subdl_test_key", {
        tmdbId: "94997",
        season: 3,
        episode: 4,
        languages: ["vi", "en"],
      });

      expect(res.ok).toBe(true);
      expect(res.subtitles.length).toBe(2);
      const en = res.subtitles.find((s) => s.language === "en");
      const vi = res.subtitles.find((s) => s.language === "vi");
      expect(en).toBeDefined();
      expect(vi).toBeDefined();
      expect(en!.url).toContain("1-ep4.zip");
      expect(en!.url).toContain("target_ep=4");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles empty key and errors safely", async () => {
    const res = await fetchSubdlSubtitles("", {
      tmdbId: "123",
      languages: ["en"],
    });
    expect(res.ok).toBe(false);
    expect(res.subtitles).toEqual([]);
  });
});

describe("subdlToCandidates", () => {
  it("converts Subdl subtitles to RawSubtitleCandidate", () => {
    const subs = [
      {
        url: "https://dl.subdl.com/subtitle/1.zip?target_ep=4",
        language: "vi",
        format: "zip",
        release: "Rel.1",
        episode: 4,
      },
    ];
    const candidates = subdlToCandidates(subs);
    expect(candidates).toEqual([
      {
        url: "https://dl.subdl.com/subtitle/1.zip?target_ep=4",
        language: "vi",
        format: "srt",
        isDefault: false,
      },
    ]);
  });
});

function createZipBuffer(files: { name: string; content: string }[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const compressed = zlib.deflateRawSync(Buffer.from(f.content, "utf8"));
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    header.writeUInt16LE(20, 4); // version
    header.writeUInt16LE(0, 6); // flags
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(0, 10); // mtime
    header.writeUInt16LE(0, 12); // mdate
    header.writeUInt32LE(0, 14); // crc32
    header.writeUInt32LE(compressed.length, 18); // compSize
    header.writeUInt32LE(Buffer.byteLength(f.content), 22); // uncompSize
    header.writeUInt16LE(nameBuf.length, 26); // nameLen
    header.writeUInt16LE(0, 28); // extraLen
    parts.push(header, nameBuf, compressed);
  }
  return Buffer.concat(parts);
}

describe("extractSubtitleFromZip", () => {
  it("extracts and matches the correct episode from multi-file zip pack", () => {
    const zip = createZipBuffer([
      { name: "01 First Episode.srt", content: "Ep 1 Subtitle Text" },
      { name: "04 Tumbleton.srt", content: "Ep 4 Subtitle Text" },
      { name: "08 Final Episode.srt", content: "Ep 8 Subtitle Text" },
    ]);

    const extractedEp4 = extractSubtitleFromZip(zip, 4);
    expect(extractedEp4).toBe("Ep 4 Subtitle Text");

    const extractedEp1 = extractSubtitleFromZip(zip, 1);
    expect(extractedEp1).toBe("Ep 1 Subtitle Text");
  });

  it("extracts single movie subtitle without episode specified", () => {
    const zip = createZipBuffer([
      { name: "Movie.2024.1080p.srt", content: "Movie Subtitle Text" },
    ]);

    const extracted = extractSubtitleFromZip(zip);
    expect(extracted).toBe("Movie Subtitle Text");
  });

  it("extracts ZIP archives using Central Directory when Data Descriptor zeros local compSize", () => {
    const subContent = "1\n00:00:01,000 --> 00:00:02,000\nData Descriptor OK";
    const nameBuf = Buffer.from("Movie.srt", "utf8");
    const compressed = zlib.deflateRawSync(Buffer.from(subContent, "utf8"));

    // Local Header has flags=0x08 (Data Descriptor) and compSize=0, uncompSize=0
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x08, 6);
    localHdr.writeUInt16LE(8, 8);
    localHdr.writeUInt16LE(nameBuf.length, 26);

    const dataDesc = Buffer.alloc(16);
    dataDesc.writeUInt32LE(0x08074b50, 0);
    dataDesc.writeUInt32LE(compressed.length, 8);
    dataDesc.writeUInt32LE(Buffer.byteLength(subContent), 12);

    const cdOffset = localHdr.length + nameBuf.length + compressed.length + dataDesc.length;
    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0x08, 8);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(compressed.length, 20);
    cdHdr.writeUInt32LE(Buffer.byteLength(subContent), 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(0, 42); // localHeaderOffset

    const cdSize = cdHdr.length + nameBuf.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipWithDd = Buffer.concat([localHdr, nameBuf, compressed, dataDesc, cdHdr, nameBuf, eocd]);
    expect(extractSubtitleFromZip(zipWithDd)).toBe(subContent);
  });

  it("decodes UTF-16 LE BOM and Windows-1252 subtitles inside ZIP and caps zip-bombs", () => {
    // 1. UTF-16 LE BOM SRT stored in ZIP
    const utf16Text = "1\n00:00:01,000 --> 00:00:02,000\nXin chào UTF-16!";
    const utf16Bytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(utf16Text, "utf16le"),
    ]);
    const mkCustomZip = (compBuf: Buffer, method: number) => {
      const name = Buffer.from("sub.srt");
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(method, 8);
      h.writeUInt32LE(compBuf.length, 18);
      h.writeUInt16LE(name.length, 26);
      return Buffer.concat([h, name, compBuf]);
    };

    expect(extractSubtitleFromZip(mkCustomZip(zlib.deflateRawSync(utf16Bytes), 8))).toBe(utf16Text);

    // 2. Windows-1252 "Café — résumé" (0xe9, 0x97)
    const win1252Bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x97, 0x20, 0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9]);
    expect(extractSubtitleFromZip(mkCustomZip(zlib.deflateRawSync(win1252Bytes), 8))).toBe("Café — résumé");

    // 3. Zip-bomb (>10 MB uncompressed) safely returns null
    const hugeDeflate = zlib.deflateRawSync(Buffer.alloc(11 * 1024 * 1024));
    expect(extractSubtitleFromZip(mkCustomZip(hugeDeflate, 8))).toBeNull();
  });

  it("canonicalizes Subdl full language names cleanly", () => {
    expect(normalizeSubdlLang({ lang: "Portuguese" })).toBe("pt");
    expect(normalizeSubdlLang({ lang: "Chinese" })).toBe("zh");
    expect(normalizeSubdlLang({ lang: "Swedish" })).toBe("sv");
    expect(normalizeSubdlLang({ language: "EN-US", lang: "English" })).toBe("en");
  });

  it("ranks exact WEB-DL Subdl releases over HI/later CAM entries and picks full dialogue SRT inside movie ZIP", async () => {
    const rankedJson = {
      status: true,
      subtitles: [
        {
          release_name: "Show.S01E02.1080p.AMZN.WEB-DL",
          lang: "Vietnamese",
          language: "VI",
          url: "/subtitle/best-webdl.zip",
          episode: 2,
          full_season: false,
          hi: false,
        },
        {
          release_name: "Show.S01E02.HDCAM.Forced",
          lang: "Vietnamese",
          language: "VI",
          url: "/subtitle/worse-later-cam.zip",
          episode: 2,
          full_season: false,
          hi: false,
        },
        {
          release_name: "Show.S01E02.1080p.WEB-DL.SDH",
          lang: "Vietnamese",
          language: "VI",
          url: "/subtitle/second-hi.zip",
          episode: 2,
          full_season: false,
          hi: true,
        },
      ],
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response(JSON.stringify(rankedJson), { status: 200 })),
    ) as any;
    try {
      const res = await fetchSubdlSubtitles("subdl_key", {
        tmdbId: "555",
        season: 1,
        episode: 2,
        languages: ["vi"],
      });
      expect(res.ok).toBe(true);
      expect(res.subtitles.length).toBe(1);
      // Should keep best WEB-DL instead of overwriting with later CAM entry
      expect(res.subtitles[0]!.url).toContain("best-webdl.zip");
      expect(res.subtitles[0]!.backupUrls?.length).toBe(2);
      expect(res.subtitles[0]!.backupUrls![0]).toContain("second-hi.zip");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Movie ZIP with Forced track first and full 1080p WEB-DL second
    const forcedBody = "1\n00:00:05,000 --> 00:00:07,000\nSign";
    const fullDialogue = Array.from({ length: 80 }, (_, i) => `${i + 1}\n00:00:${String(i % 50).padStart(2, "0")},000 --> 00:00:${String((i % 50) + 1).padStart(2, "0")},000\nFull movie dialogue line number ${i + 1} with substantial text`).join("\n\n");
    const multiMovieZip = createZipBuffer([
      { name: "Movie.2026.Forced.srt", content: forcedBody },
      { name: "Movie.2026.1080p.WEB-DL.srt", content: fullDialogue },
    ]);
    const extracted = extractSubtitleFromZip(multiMovieZip);
    expect(extracted).toContain("Full movie dialogue line number 1");
    expect(extracted).not.toBe(forcedBody);
  });
});
