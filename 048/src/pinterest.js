// Pinterest image search using their internal API (no key needed).
const { fetch } = require('undici');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'X-Requested-With': 'XMLHttpRequest',
  'Accept': 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function searchPins(query) {
  const data = JSON.stringify({
    options: { query, scope: 'pins', no_fetch_context_on_resource: false },
    context: {},
  });

  const qs = new URLSearchParams({
    source_url: `/search/pins/?q=${query}`,
    data,
    _: Date.now().toString(),
  });

  const res = await fetch(`https://www.pinterest.com/resource/BaseSearchResource/get/?${qs}`, {
    headers: { ...HEADERS, Referer: `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}` },
  });

  if (!res.ok) throw new Error(`Pinterest HTTP ${res.status}`);
  const json = await res.json();
  const results = json?.resource_response?.data?.results ?? [];
  return results.filter((p) => p?.images?.orig?.url).map((p) => p.images.orig.url);
}

module.exports = { searchPins };
