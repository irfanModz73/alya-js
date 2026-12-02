export const SEARCH_VIDEO_TYPES: Readonly<{
    YOUTUBE: 1;
    TIKTOK: 2;
    SPOTIFY: 3;
}>;
export function searchVideo(query: string, type?: number, options?: {
    timeout?: number;
    headers?: Record<string, string>;
}): Promise<{
    status: string;
    author: "irfan";
    data: any;
}>;
