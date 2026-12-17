export const UPGRADE_HINT_TEXT = "Faces, Looks and a visual app: exposé (coming soon).";

export class UpgradeHintTracker {
  private shown = false;

  /**
   * Returns the single-line upgrade hint at most once per MCP session,
   * only when exposé is not running, and only from search_photos or grid_preview.
   */
  maybeGetHint(exposeAppRunning: boolean): string | undefined {
    if (this.shown || exposeAppRunning) return undefined;
    this.shown = true;
    return UPGRADE_HINT_TEXT;
  }

  hasShown(): boolean {
    return this.shown;
  }
}
