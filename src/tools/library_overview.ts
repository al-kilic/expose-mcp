import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getLibraryOverviewStats, getVisionCounts } from "../db/queries.js";
import { checkVisionAvailability } from "../media/vision.js";
import { isRootOnline } from "../safety/paths.js";
import { jsonTextResult, type ToolContext } from "./context.js";

function buildSuggestedQuestions(stats: ReturnType<typeof getLibraryOverviewStats>): string[] {
  const suggestions: string[] = [];

  if (stats.counts.total === 0) {
    return ["Index my photo library so we can browse trips, gear, and content."];
  }

  const topTrip = [...stats.trips].sort(
    (a, b) => b.photo_count + b.video_count - (a.photo_count + a.video_count)
  )[0];
  const genericLabels = new Set([
    "outdoor",
    "indoor",
    "sky",
    "structure",
    "material",
    "land",
    "liquid",
    "plant",
    "adult",
    "object",
    "container",
    "water_body",
  ]);
  const specificLabels = stats.top_labels.filter((l) => !genericLabels.has(l.label));
  const topLabel = specificLabels[0] ?? stats.top_labels[0];
  const secondLabel = specificLabels[1] ?? stats.top_labels[1];

  if (topTrip && topLabel) {
    const labelText = topLabel.label.replace(/_/g, " ");
    suggestions.push(`Show me the strongest ${labelText} photos from ${topTrip.name}.`);
  } else if (topTrip) {
    suggestions.push(`Browse my ${topTrip.name} trip and show a 3x3 contact sheet of highlights.`);
  }

  if (stats.counts.rated === 0 && stats.counts.total > 0) {
    if (topTrip) {
      suggestions.push(`Help me cull and rate my ${topTrip.name} RAW photos.`);
    } else {
      suggestions.push("Help me cull my unrated photos and pick the strongest shots.");
    }
  } else if (stats.counts.picks > 0 || stats.counts.rated > 0) {
    suggestions.push("Show my highest rated or picked photos as a contact sheet.");
  }

  if (stats.top_lenses.length > 0) {
    suggestions.push(`Find my best portrait shots taken with the ${stats.top_lenses[0].lens}.`);
  }

  if (secondLabel) {
    const second = secondLabel.label.replace(/_/g, " ");
    suggestions.push(`Search the library for "${second}" photos.`);
  } else if (stats.busiest_months.length > 0) {
    suggestions.push(`What did I shoot in ${stats.busiest_months[0].month}?`);
  }

  return suggestions.slice(0, 4);
}

export function registerLibraryOverviewTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "library_overview",
    {
      description:
        "Get a compact first summary of the photo library (under ~1,500 tokens): trips with counts and date ranges, top cameras and lenses, busiest months, rating and pick totals, top content labels, and suggested next questions. Call this first when exploring a library before narrowing down with search_photos.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const canonicalRoot = ctx.indexer.getCanonicalRoot();
      const [driveOnline, vision] = await Promise.all([
        isRootOnline(canonicalRoot),
        checkVisionAvailability(),
      ]);

      const stats = getLibraryOverviewStats(ctx.db);
      const visionCounts = getVisionCounts(ctx.db);
      const maxTrips = 15;
      const tripsShown = stats.trips.slice(0, maxTrips).map((t) => ({
        trip_id: t.trip_id,
        name: t.name,
        photos: t.photo_count,
        videos: t.video_count,
        first_date: t.first_date ? t.first_date.slice(0, 10) : null,
        last_date: t.last_date ? t.last_date.slice(0, 10) : null,
      }));

      const payload: Record<string, unknown> = {
        library: {
          root: canonicalRoot,
          drive_online: driveOnline,
          permission: ctx.config.permission,
          total: stats.counts.total,
          photos: stats.counts.raw + stats.counts.jpeg + stats.counts.heic,
          videos: stats.counts.video,
          raw: stats.counts.raw,
          jpeg: stats.counts.jpeg,
          heic: stats.counts.heic,
          thumbs_ready: stats.counts.thumbs_ready,
          labeled_photos: visionCounts.labeled_photos,
          date_range: stats.date_range,
        },
        culling: {
          picks: stats.counts.picks,
          rejects: stats.rejects,
          unflagged: stats.unflagged,
          rated_total: stats.counts.rated,
          by_rating: stats.by_rating,
        },
        trips_total: stats.trips.length,
        trips: tripsShown,
        top_cameras: stats.top_cameras,
        top_lenses: stats.top_lenses,
        busiest_months: stats.busiest_months,
        content_labels: {
          vision_available: vision.available,
          total_distinct: stats.total_distinct_labels,
          top: stats.top_labels,
          ...(vision.available || stats.top_labels.length > 0 ? {} : { note: vision.reason }),
        },
        collections: stats.collections.slice(0, 10).map((c) => ({
          slug: c.slug,
          name: c.name,
          count: c.count,
        })),
        suggested_questions: buildSuggestedQuestions(stats),
      };

      if (stats.counts.total === 0) {
        payload.note = "Library index is empty. Call index_library first to scan your photos.";
      }

      return jsonTextResult(payload);
    }
  );
}
