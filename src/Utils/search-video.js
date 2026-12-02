import { Boom } from '@hapi/boom';

export const SEARCH_VIDEO_TYPES = Object.freeze({
    YOUTUBE: 1,
    TIKTOK: 2,
    SPOTIFY: 3
});

const API_BASE = 'https://api.kyyinfinite.my.id/api/v1';
const ENDPOINTS = {
    [SEARCH_VIDEO_TYPES.YOUTUBE]: `${API_BASE}/youtube/search`,
    [SEARCH_VIDEO_TYPES.TIKTOK]: `${API_BASE}/search/tiktok`,
    [SEARCH_VIDEO_TYPES.SPOTIFY]: `${API_BASE}/search/spotify`
};

const mapYoutube = data => ({
    title: data.title ?? '',
    duration: data.duration ?? '',
    view: data.views ?? '',
    uploadTime: data.uploadedAt ?? '',
    thumbnail: data.thumbnail ?? '',
    video: data.sourceUrl ?? ''
});

const mapTiktok = results => (results ?? []).map(item => ({
    title: item.title ?? '',
    region: item.region ?? '',
    durasi: item.duration ?? '',
    cover: item.cover ?? '',
    video: item.data ?? '',
    music_info: {
        title: item.music_info?.title ?? '',
        author: item.music_info?.album ?? '',
        duration: item.music_info?.duration ?? '',
        musicUrl: item.music_info?.url ?? ''
    }
}));

const mapSpotify = results => (results ?? []).map(item => ({
    title: item.title ?? '',
    album: item.album ?? '',
    artist: item.artist ?? '',
    duration: item.duration ?? '',
    thumbnail: item.thumbnail ?? '',
    musicUrl: item.url ?? ''
}));

export const searchVideo = async (query, type = SEARCH_VIDEO_TYPES.YOUTUBE, options = {}) => {
    const endpoint = ENDPOINTS[type];
    if (!endpoint) {
        throw new Boom('searchVideo type must be 1 (youtube), 2 (tiktok) or 3 (spotify)', {
            statusCode: 400,
            data: { type }
        });
    }
    if (typeof query !== 'string' || !query.trim()) {
        throw new Boom('searchVideo needs a non-empty query', { statusCode: 400 });
    }

    const url = `${endpoint}?q=${encodeURIComponent(query.trim())}`;
    let response;
    try {
        response = await fetch(url, {
            headers: { accept: 'application/json', ...(options.headers ?? {}) },
            signal: AbortSignal.timeout(options.timeout ?? 30000)
        });
    } catch (error) {
        throw new Boom(`searchVideo request failed: ${error.message}`, { statusCode: 502, data: { url } });
    }
    if (!response.ok) {
        throw new Boom(`searchVideo request failed: HTTP ${response.status}`, { statusCode: 502, data: { url } });
    }

    let json;
    try {
        json = await response.json();
    } catch (error) {
        throw new Boom(`searchVideo returned invalid JSON: ${error.message}`, { statusCode: 502 });
    }
    if (json.status !== 'success') {
        throw new Boom(json.message ?? 'searchVideo API error', { statusCode: 502, data: json });
    }

    const data = json.data ?? {};
    let result;
    if (type === SEARCH_VIDEO_TYPES.YOUTUBE) {
        result = mapYoutube(data);
    } else if (type === SEARCH_VIDEO_TYPES.TIKTOK) {
        result = mapTiktok(data.result);
    } else {
        result = mapSpotify(data.result);
    }

    return {
        status: json.status,
        author: 'irfan',
        data: result
    };
};
