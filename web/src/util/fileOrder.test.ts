import { describe, expect, it } from "vitest";
import type { FileMeta } from "@/api/types";
import { entryTime, type Entry } from "./fileOrder";

const entry: Entry = {
  kind: "file",
  file: { id: "f", created_at: "2024-05-06 11:00:00" } as FileMeta,
};
const meta = {
  displayNames: { f: "IMG_20261129_120236.jpg" },
  displayCreatedAt: { f: Date.parse("2020-05-06T11:00:00Z") },
  displayCapturedAt: { f: Date.parse("2019-11-01T09:15:30.123+08:00") },
};

describe("album capture time", () => {
  it("uses the recorded EXIF instant for capture sorting and preserves file creation sorting", () => {
    expect(entryTime(entry, meta, "capturedAt")).toEqual({ time: meta.displayCapturedAt.f, label: "drive.capturedAt" });
    expect(entryTime(entry, meta, "createdAt")).toEqual({ time: meta.displayCreatedAt.f, label: "drive.createdAt" });
  });

  it("uses file creation time even for a timestamped camera filename when EXIF is missing or invalid", () => {
    for (const displayCapturedAt of [{}, { f: NaN }]) {
      expect(entryTime(entry, { ...meta, displayCapturedAt }, "capturedAt")).toEqual({
        time: meta.displayCreatedAt.f, label: "drive.createdAt",
      });
    }
  });
});
