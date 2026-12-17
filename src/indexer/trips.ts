import type { PhotoRow, TripRow } from "../db/queries.js";

const GENERIC_FOLDER_RE = /^(?:\d{4}|\d{4}[-_]\d{2}|\d{4}[-_]\d{2}[-_]\d{2}|dcim|\d{3}[a-z0-9]{4,5}|raw|raws|jpg|jpeg|jpegs|photos|images|videos|media|import|imports|export|exports)$/i;

export function cleanTripName(folderName: string): string {
  let name = folderName.normalize("NFC").trim();
  // Strip leading ISO date prefix: "2026-04-12_Kyoto" or "2026-04-12 Kyoto"
  const datePrefix = name.match(/^\d{4}[-_]\d{2}[-_]\d{2}[_\-\s]+(.+)$/);
  if (datePrefix) {
    name = datePrefix[1];
  } else {
    // Strip leading sort number prefix: "17 Patagonia" or "01.2 Oman"
    const numPrefix = name.match(/^[\d.]+\s+(.+)$/);
    if (numPrefix) {
      name = numPrefix[1];
    }
  }
  // Remove common camera body suffixes from folder names (e.g. a7cii)
  name = name.replace(/\s*[αa]7c?ii\s*/gi, " ");
  name = name.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return name || folderName.normalize("NFC");
}

function isGenericFolder(topFolder: string): boolean {
  if (!topFolder) return true;
  return GENERIC_FOLDER_RE.test(topFolder.trim());
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseIsoMs(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso.endsWith("Z") ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : null;
}

export interface DetectedTrips {
  trips: TripRow[];
  assignments: Array<{ id: string; trip_id: string }>;
}

export function detectTrips(photos: PhotoRow[], tripGapHours = 36): DetectedTrips {
  if (photos.length === 0) {
    return { trips: [], assignments: [] };
  }

  // Determine whether meaningful top-level subfolders exist
  const topFolders = new Set<string>();
  for (const p of photos) {
    if (p.folder) {
      const top = p.folder.split("/")[0];
      if (top && !isGenericFolder(top)) {
        topFolders.add(top);
      }
    }
  }

  const useFolderTrips = topFolders.size > 0;
  const tripMap = new Map<
    string,
    {
      trip_id: string;
      name: string;
      source: "folder" | "date_gap";
      first_date: string | null;
      last_date: string | null;
      photo_count: number;
      video_count: number;
    }
  >();
  const assignments: Array<{ id: string; trip_id: string }> = [];

  const addToTrip = (
    tripId: string,
    name: string,
    source: "folder" | "date_gap",
    photo: PhotoRow
  ) => {
    let t = tripMap.get(tripId);
    if (!t) {
      t = {
        trip_id: tripId,
        name,
        source,
        first_date: null,
        last_date: null,
        photo_count: 0,
        video_count: 0,
      };
      tripMap.set(tripId, t);
    }
    if (photo.kind === "video") t.video_count++;
    else t.photo_count++;

    const dateOnly = photo.taken_at ? photo.taken_at.slice(0, 10) : null;
    if (dateOnly) {
      if (!t.first_date || dateOnly < t.first_date) t.first_date = dateOnly;
      if (!t.last_date || dateOnly > t.last_date) t.last_date = dateOnly;
    }
    assignments.push({ id: photo.id, trip_id: tripId });
  };

  if (useFolderTrips) {
    const loosePhotos: PhotoRow[] = [];
    for (const p of photos) {
      const top = p.folder ? p.folder.split("/")[0] : "";
      if (top && !isGenericFolder(top)) {
        addToTrip(top, cleanTripName(top), "folder", p);
      } else {
        loosePhotos.push(p);
      }
    }
    if (loosePhotos.length > 0) {
      clusterByDateGap(loosePhotos, tripGapHours, addToTrip);
    }
  } else {
    clusterByDateGap(photos, tripGapHours, addToTrip);
  }

  const trips = Array.from(tripMap.values()).sort((a, b) =>
    (b.last_date || "0000").localeCompare(a.last_date || "0000") || a.name.localeCompare(b.name)
  );
  return { trips, assignments };
}

function clusterByDateGap(
  photos: PhotoRow[],
  tripGapHours: number,
  addToTrip: (tripId: string, name: string, source: "folder" | "date_gap", photo: PhotoRow) => void
): void {
  const dated: Array<{ photo: PhotoRow; ms: number }> = [];
  const undated: PhotoRow[] = [];

  for (const p of photos) {
    const ms = parseIsoMs(p.taken_at);
    if (ms !== null) dated.push({ photo: p, ms });
    else undated.push(p);
  }

  dated.sort((a, b) => a.ms - b.ms || a.photo.id.localeCompare(b.photo.id));

  const gapMs = tripGapHours * 3600 * 1000;
  const clusters: PhotoRow[][] = [];
  let current: PhotoRow[] = [];
  let prevMs: number | null = null;
  let prevGps: { lat: number; lon: number } | null = null;

  for (const item of dated) {
    const { photo, ms } = item;
    let startNew = false;
    if (current.length > 0 && prevMs !== null) {
      if (ms - prevMs > gapMs) {
        startNew = true;
      } else if (
        prevGps &&
        photo.gps_lat !== null &&
        photo.gps_lon !== null &&
        haversineKm(prevGps.lat, prevGps.lon, photo.gps_lat, photo.gps_lon) > 50
      ) {
        startNew = true;
      }
    }
    if (startNew) {
      clusters.push(current);
      current = [];
      prevGps = null;
    }
    current.push(photo);
    prevMs = ms;
    if (photo.gps_lat !== null && photo.gps_lon !== null) {
      prevGps = { lat: photo.gps_lat, lon: photo.gps_lon };
    }
  }
  if (current.length > 0) clusters.push(current);

  const usedIds = new Set<string>();
  for (const cluster of clusters) {
    const firstDate = cluster[0].taken_at!.slice(0, 10);
    const lastDate = cluster[cluster.length - 1].taken_at!.slice(0, 10);
    let tripId = `gap-${firstDate}`;
    let suffix = 2;
    while (usedIds.has(tripId)) {
      tripId = `gap-${firstDate}-${suffix++}`;
    }
    usedIds.add(tripId);
    const name = firstDate === lastDate ? firstDate : `${firstDate} to ${lastDate}`;
    for (const p of cluster) {
      addToTrip(tripId, name, "date_gap", p);
    }
  }

  for (const p of undated) {
    addToTrip("undated", "Undated", "date_gap", p);
  }
}
