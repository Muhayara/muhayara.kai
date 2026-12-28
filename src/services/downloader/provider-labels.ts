// Only fixed labels enter the rolling history. Never retain arguments, errors or payloads.
export const routes = new Map<string, string>([
  ["mf-prexzy", "Prexzy"], ["mf-david", "DavidCyrilTech"], ["mf-btch", "BTCH"], ["mf-jere", "JereXD"],
  ["fx", "FxTwitter"], ["vx", "VxTwitter"], ["tikwm", "TikWM"],
  ["reddit", "Reddit JSON"], ["reddit-auth", "Reddit login"], ["reddit-proxy", "Proxy"],
  ["ig-v1", "Instagram V1"],
  ["instagram-looter2.p.rapidapi.com", "RapidAPI Looter2"],
  ["instagram-downloader-download-instagram-stories-videos4.p.rapidapi.com", "RapidAPI Stories"],
  ["instagram-post-reels-stories-downloader-api.p.rapidapi.com", "RapidAPI Reels"],
  ["yt-public", "yt-dlp publik"], ["yt-alt", "yt-dlp alternatif"], ["yt-auth", "yt-dlp login"],
  ["fb", "yt-dlp"], ["capcut", "yt-dlp"], ["yt-dlp", "yt-dlp"], ["cookies", "yt-dlp login"],
  ["compatible", "yt-dlp H.264"], ["attachment", "yt-dlp lampiran"],
]);
for (const path of ["instagram", "savefromins", "tiktok", "facebook", "pin", "pinterest-downloader",
  "threadsv2", "sssthreads", "threads", "capcut", "spotify", "play", "ytmp4"]) {
  routes.set(`/api/downloader/${path}`, `JereXD ${path}`);
}
