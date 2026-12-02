import { Boom } from '@hapi/boom';

const downloadImage = async (url, options = {}) => {
    let response;
    try {
        response = await fetch(url, {
            headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,*/*', ...(options.headers ?? {}) },
            signal: AbortSignal.timeout(options.timeout ?? 30000)
        });
    } catch (error) {
        throw new Boom(`image download failed: ${error.message}`, { statusCode: 502, data: { url } });
    }
    if (!response.ok) {
        throw new Boom(`image download failed: HTTP ${response.status}`, { statusCode: 502, data: { url } });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) {
        throw new Boom('image download returned an empty buffer', { statusCode: 502, data: { url } });
    }
    return buffer;
};

export const makeIqcBuffer = async (input = {}, options = {}) => {
    const source = typeof input === 'string' ? { text: input } : (input ?? {});
    const time = source.time ?? '';
    const battery = source.baterry ?? source.battery ?? '';
    const carrier = source.carrier ?? '';
    const text = source.text ?? source.messageText ?? '';
    const url = 'https://brat.siputzx.my.id/iphone-quoted'
        + `?time=${encodeURIComponent(time)}`
        + `&batteryPercentage=${encodeURIComponent(battery)}`
        + `&carrierName=${encodeURIComponent(carrier)}`
        + `&messageText=${encodeURIComponent(text)}`
        + '&emojiStyle=apple';
    return downloadImage(url, options);
};

export const bratBuffer = async (text, options = {}) => {
    const url = `https://api.kyyinfinite.my.id/api/v1/maker/brathd?text=${encodeURIComponent(text ?? '')}`;
    return downloadImage(url, options);
};
