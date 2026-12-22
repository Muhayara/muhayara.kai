export type DownloadPlatform =
  | "ig"
  | "yt"
  | "x"
  | "reddit"
  | "tiktok"
  | "fb"
  | "threads"
  | "pin"
  | "capcut"
  | "spotify"
  | "soundcloud";

export const PLATFORM_LABELS: Record<DownloadPlatform, string> = {
  ig: "Instagram",
  yt: "YouTube",
  x: "Twitter/X",
  reddit: "Reddit",
  tiktok: "TikTok",
  fb: "Facebook",
  threads: "Threads",
  pin: "Pinterest",
  capcut: "CapCut",
  spotify: "Spotify",
  soundcloud: "SoundCloud",
};

export interface AlbumSource {
  readonly url: string;
  readonly kind: "image" | "video";
  readonly sourceIndex: number;
  readonly referer?: "https://www.tiktok.com/" | "https://www.tikwm.com/";
}

export interface AlbumPlan {
  readonly requested: number; // Items selected after applying the platform cap.
  readonly skipped: number;
  readonly incompleteExtra?: boolean;
}

export interface DownloadedMediaFile {
  readonly sourceIndex?: number; // One-based position before transfer and normalization.
  readonly filePath: string;
  readonly kind: "image" | "video" | "audio";
  readonly sizeBytes?: number;
  readonly documentMime?: string;
  readonly isGif?: boolean;
  readonly fileName?: string;
  readonly title?: string;
}

export interface DownloadOutcome {
  readonly album?: AlbumPlan;
  readonly sources?: readonly AlbumSource[];
  readonly files: readonly DownloadedMediaFile[];
  readonly errors: readonly string[];
  readonly queueFull?: boolean;
  readonly youtubeAlternative?: { readonly file: DownloadedMediaFile; readonly height: number };
  cleanup(): Promise<void>;
}

export interface YoutubeQualityOption {
  readonly key: string; // "360" | "480" | "720" | "1080" | "audio"
  readonly label: string; // "720p" | "Audio MP3"
  readonly estimatedBytes: number | null;
}

export interface YoutubeVideoInfo {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly uploader: string;
  readonly durationSec: number;
  readonly options: readonly YoutubeQualityOption[];
}
