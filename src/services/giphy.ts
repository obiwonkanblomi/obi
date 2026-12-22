// Giphy GIF search for comment/DM pickers. The key is a build-time public
// (client) key from EXPO_PUBLIC_GIPHY_KEY — get a free one at
// developers.giphy.com (Create App → API key) and set it in the frontend
// build env, then redeploy the web build. With no key, search returns [] and
// the picker shows an "unavailable" hint rather than erroring.
//
// rating=pg-13 keeps results tame, in line with the platform's posture.

const GIPHY_KEY = process.env.EXPO_PUBLIC_GIPHY_KEY || '';

export type Gif = { id: string; preview: string; url: string };

export function giphyEnabled() { return !!GIPHY_KEY; }

export async function searchGifs(q: string): Promise<Gif[]> {
  if (!GIPHY_KEY || !q.trim()) return [];
  try {
    const res = await fetch(
      `https://api.giphy.com/v1/gifs/search?api_key=${GIPHY_KEY}` +
      `&q=${encodeURIComponent(q)}&limit=24&rating=pg-13&bundle=messaging_non_clips`
    );
    const data = await res.json();
    if (!Array.isArray(data?.data)) return [];
    return data.data
      .map((g: any): Gif => ({
        id: g.id,
        preview: g.images?.fixed_height_small?.url || g.images?.fixed_height?.url || g.images?.original?.url,
        url: g.images?.fixed_height?.url || g.images?.downsized_medium?.url || g.images?.original?.url,
      }))
      .filter((g: Gif) => g.preview && g.url);
  } catch {
    return [];
  }
}
