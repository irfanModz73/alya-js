/**
 * Instagram-style preview card renderer (pure function, no WhatsApp I/O).
 *
 * @typedef {Object} IgPreviewInput
 * @property {Buffer|Uint8Array|string|{buffer:Buffer}|{url:string}|{download:Function}} image
 *   Image shown in the post. Accepts a Buffer, a data/HTTP(S) URL, an object with
 *   `buffer`/`data`/`url`, or a message-like object exposing `download()`.
 * @property {string} [username] Post name (`nama`), alias: `name`, `nama`.
 * @property {string} [description] Line under the name (`desk`), alias: `desk`.
 * @property {string} [kata] Overlay quote (`kata`), aliases: `caption`, `overlay`, `text`.
 * @property {string} [background] Background: HTTP(S) URL, `blur` or `#hex`, aliases: `bg`, `bgUrl`.
 * @property {Buffer|Uint8Array|string|{buffer:Buffer}|{url:string}} [avatar]
 *   Profile picture; falls back to `options.getAvatar(input.sender)` then to `image`.
 * @property {string} [sender] Sender id, only forwarded to `options.getAvatar`.
 * @property {Object} [quoted] Quoted message, used for `pushName` / `download()`.
 * @property {Object} [m] Message object, same purpose as `quoted`.
 *
 * @typedef {Object} IgPreviewOptions
 * @property {string} [mediaDir] Base cache dir (default: `<cwd>/media`).
 * @property {string} [fontsDir] Font cache dir (default: `<mediaDir>/fonts`).
 * @property {Object} [emojiMap] Custom Apple emoji map (base64 values).
 * @property {Function} [getAvatar] `(sender) => Buffer|string|Promise<...>`.
 * @property {number} [timeout] Download timeout in ms (default: 15000).
 *
 * @returns {Promise<{buffer: Buffer, caption: string}>} JPEG buffer plus the original caption.
 */

import fs from 'fs';
import path from 'path';

let createCanvas, loadImage, GlobalFonts, axios;
try {
	({ createCanvas, loadImage, GlobalFonts } = await import('@napi-rs/canvas'));
	const axiosModule = await import('axios');
	axios = axiosModule.default ?? axiosModule;
} catch {
	createCanvas = null;
	loadImage = null;
	GlobalFonts = null;
	axios = null;
}

const DEFAULT_MEDIA_DIR = path.join(process.cwd(), 'media');
const DEFAULT_FONTS_DIR = path.join(DEFAULT_MEDIA_DIR, 'fonts');
const ANTON_URL = 'https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf';
const INTER_URL = 'https://github.com/google/fonts/raw/main/ofl/inter/Inter%5Bopsz%2Cwght%5D.ttf';
const ANTON_PATH = path.join(DEFAULT_FONTS_DIR, 'Anton-Regular.ttf');
const INTER_PATH = path.join(DEFAULT_FONTS_DIR, 'Inter.ttf');

const FONT_ANTON = 'Anton';
const FONT_INTER = 'Inter';
const FONT_FAMILY = FONT_INTER;

const CAPTION = '✨ *Instagram Preview Card*';

if (GlobalFonts && fs.existsSync(ANTON_PATH)) GlobalFonts.registerFromPath(ANTON_PATH, FONT_ANTON);
if (GlobalFonts && fs.existsSync(INTER_PATH)) GlobalFonts.registerFromPath(INTER_PATH, FONT_INTER);

let appleEmojiMap = null;
const emojiCache = new Map();
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

const withTimeout = (promise, ms, msg = 'Timeout') => {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(msg)), ms);
	});
	return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
};

const toBuffer = value => {
	if (!value) return null;
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) return Buffer.from(value);
	if (typeof value === 'object') {
		if (Buffer.isBuffer(value.buffer)) return value.buffer;
		if (Buffer.isBuffer(value.data)) return value.data;
		if (value.buffer instanceof Uint8Array) return Buffer.from(value.buffer);
		if (value.data instanceof Uint8Array) return Buffer.from(value.data);
	}
	return null;
};

async function fetchBuffer(url, timeout) {
	if (/^data:/i.test(url)) {
		const match = /^data:[^;]*;base64,(.*)$/is.exec(url);
		if (match) return Buffer.from(match[1], 'base64');
	}
	const res = await axios.get(url, { responseType: 'arraybuffer', timeout });
	return Buffer.from(res.data);
}

/** Resolve an image from a Buffer, URL, data URI, { buffer } or message-like download(). */
async function resolveImage(value, timeout) {
	if (!value) return null;
	if (typeof value === 'string') return fetchBuffer(value, timeout);
	const direct = toBuffer(value);
	if (direct) return direct;
	if (typeof value.url === 'string') return fetchBuffer(value.url, timeout);
	const msg = value.msg || value;
	if (typeof msg.download === 'function') {
		const downloaded = await withTimeout(Promise.resolve(msg.download()), timeout, 'Download gambar timeout');
		return toBuffer(downloaded);
	}
	return null;
}

async function ensureFonts(options) {
	const fontsDir = options.fontsDir || DEFAULT_FONTS_DIR;
	const antonPath = path.join(fontsDir, 'Anton-Regular.ttf');
	const interPath = path.join(fontsDir, 'Inter.ttf');
	if (!fs.existsSync(fontsDir)) fs.mkdirSync(fontsDir, { recursive: true });
	if (!fs.existsSync(antonPath)) {
		const res = await axios.get(ANTON_URL, { responseType: 'arraybuffer', timeout: 15000 });
		fs.writeFileSync(antonPath, Buffer.from(res.data));
	}
	if (!fs.existsSync(interPath)) {
		const res = await axios.get(INTER_URL, { responseType: 'arraybuffer', timeout: 15000 });
		fs.writeFileSync(interPath, Buffer.from(res.data));
	}
	if (!GlobalFonts.has(FONT_ANTON) && fs.existsSync(antonPath)) {
		GlobalFonts.registerFromPath(antonPath, FONT_ANTON);
	}
	if (!GlobalFonts.has(FONT_INTER) && fs.existsSync(interPath)) {
		GlobalFonts.registerFromPath(interPath, FONT_INTER);
	}
}

function getAppleEmojiMap(options) {
	if (options.emojiMap) return options.emojiMap;
	if (appleEmojiMap) return appleEmojiMap;
	const fontsDir = options.fontsDir || DEFAULT_FONTS_DIR;
	const localPath = path.join(fontsDir, 'emoji-apple-image.json');
	if (fs.existsSync(localPath)) {
		appleEmojiMap = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
		return appleEmojiMap;
	}
	return {};
}

function getEmojiBase64(grapheme, map) {
	if (!map) return null;
	if (map[grapheme]) return map[grapheme];
	const codePoints = Array.from(grapheme).map(c => c.codePointAt(0).toString(16));
	const fullKey = codePoints.join('-');
	if (map[fullKey]) return map[fullKey];
	const noFe0fKey = codePoints.filter(cp => cp !== 'fe0f').join('-');
	if (map[noFe0fKey]) return map[noFe0fKey];
	return null;
}

async function getEmojiImage(grapheme, map) {
	const key = grapheme.replace(/\uFE0F/g, '');
	if (emojiCache.has(key)) return emojiCache.get(key);
	const b64 = getEmojiBase64(grapheme, map);
	if (!b64) return null;
	try {
		const raw = b64.includes(',') ? b64.split(',')[1] : b64;
		const img = await loadImage(Buffer.from(raw, 'base64'));
		emojiCache.set(key, img);
		return img;
	} catch {
		return null;
	}
}

async function drawRichText(ctx, text, x, y, emojiSize, map, emojiOffsetY = 0) {
	let curX = x;
	for (const { segment } of graphemeSegmenter.segment(text)) {
		const emojiImg = await getEmojiImage(segment, map);
		if (emojiImg) {
			ctx.drawImage(emojiImg, curX + 1, y + emojiOffsetY, emojiSize, emojiSize);
			curX += emojiSize + 4;
		} else {
			ctx.fillText(segment, curX, y);
			curX += ctx.measureText(segment).width;
		}
	}
}

function drawRoundedRect(ctx, x, y, w, h, r) {
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.arcTo(x + w, y, x + w, y + h, r);
	ctx.arcTo(x + w, y + h, x, y + h, r);
	ctx.arcTo(x, y + h, x, y, r);
	ctx.arcTo(x, y, x + w, y, r);
	ctx.closePath();
}

function drawCoverImage(ctx, img, x, y, w, h) {
	const imgRatio = img.width / img.height;
	const boxRatio = w / h;
	let sx = 0, sy = 0, sw = img.width, sh = img.height;
	if (imgRatio > boxRatio) {
		sw = img.height * boxRatio;
		sx = (img.width - sw) / 2;
	} else {
		sh = img.width / boxRatio;
		sy = (img.height - sh) / 2;
	}
	ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function wrapText(ctx, text, maxWidth) {
	const paragraphs = text.split(/\r?\n/);
	const lines = [];
	for (const para of paragraphs) {
		const words = para.trim().split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			lines.push('');
			continue;
		}
		let current = '';
		for (const word of words) {
			const test = current ? `${current} ${word}` : word;
			if (ctx.measureText(test).width > maxWidth && current) {
				lines.push(current);
				current = word;
			} else {
				current = test;
			}
		}
		if (current) lines.push(current);
	}
	return lines;
}

function drawCollageBackground(ctx, W, H) {
	ctx.fillStyle = '#c9ccd6';
	ctx.fillRect(0, 0, W, H);

	const cols = 3;
	const rows = 5;
	const cellW = W / cols;
	const cellH = H / rows;
	const labels = [
		'hidup', 'bagemara pun hsaingki kamu', 'tl bea',
		'tips', '', 'hidup',
		'cda ean', 'ppg dia', '',
		'tl bea', 'hsaingki kamu', '',
		'cda ean', '', 'ppg dia'
	];

	ctx.save();
	ctx.globalAlpha = 0.85;
	ctx.filter = 'blur(3px) saturate(0.8)';

	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const x = c * cellW;
			const y = r * cellH;
			const idx = r * cols + c;

			ctx.save();
			ctx.beginPath();
			ctx.rect(x, y, cellW, cellH);
			ctx.clip();

			const sky = ctx.createLinearGradient(x, y, x, y + cellH);
			sky.addColorStop(0, '#5aa9ec');
			sky.addColorStop(0.6, '#cfe7fb');
			sky.addColorStop(1, '#e8f1fa');
			ctx.fillStyle = sky;
			ctx.fillRect(x, y, cellW, cellH);

			const hillY = y + cellH * 0.92;
			const hill = ctx.createRadialGradient(x + cellW / 2, hillY, 10, x + cellW / 2, hillY, cellW * 0.72);
			hill.addColorStop(0, '#3f9a2c');
			hill.addColorStop(0.7, '#7ac143');
			hill.addColorStop(1, 'rgba(122, 193, 67, 0)');
			ctx.fillStyle = hill;
			ctx.fillRect(x - cellW * 0.2, y + cellH * 0.55, cellW * 1.4, cellH * 0.5);

			const label = labels[idx];
			if (label) {
				ctx.fillStyle = '#222222';
				ctx.font = `600 40px "${FONT_FAMILY}"`;
				ctx.textBaseline = 'top';
				ctx.textAlign = 'left';
				const lines = wrapText(ctx, label, cellW - 40);
				let ty = y + 24;
				for (const line of lines) {
					ctx.fillText(line, x + 20, ty);
					ty += 46;
				}
			}
			ctx.restore();
		}
	}
	ctx.restore();
}

function drawMenuIcon(ctx, type, cx, cy, size) {
	ctx.save();
	ctx.strokeStyle = '#FFFFFF';
	ctx.lineWidth = 4.2;
	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';

	const r = size / 2;
	if (type === 'heart') {
		ctx.beginPath();
		ctx.moveTo(cx, cy + r * 0.78);
		ctx.bezierCurveTo(cx - r * 1.25, cy - r * 0.05, cx - r * 0.65, cy - r * 0.98, cx, cy - r * 0.35);
		ctx.bezierCurveTo(cx + r * 0.65, cy - r * 0.98, cx + r * 1.25, cy - r * 0.05, cx, cy + r * 0.78);
		ctx.stroke();
	} else if (type === 'comment') {
		ctx.beginPath();
		ctx.arc(cx, cy, r * 0.78, Math.PI * 0.78, Math.PI * 2.55);
		ctx.lineTo(cx - r * 0.78, cy + r * 0.78);
		ctx.closePath();
		ctx.stroke();
	} else if (type === 'repost') {
		const w = r * 0.72;
		const h = r * 0.55;
		ctx.beginPath();
		ctx.moveTo(cx - w, cy - h * 0.2);
		ctx.lineTo(cx - w, cy - h);
		ctx.lineTo(cx + w * 0.75, cy - h);
		ctx.stroke();
		ctx.beginPath();
		ctx.moveTo(cx + w * 0.4, cy - h - 6);
		ctx.lineTo(cx + w * 0.8, cy - h);
		ctx.lineTo(cx + w * 0.4, cy - h + 6);
		ctx.stroke();

		ctx.beginPath();
		ctx.moveTo(cx + w, cy + h * 0.2);
		ctx.lineTo(cx + w, cy + h);
		ctx.lineTo(cx - w * 0.75, cy + h);
		ctx.stroke();
		ctx.beginPath();
		ctx.moveTo(cx - w * 0.4, cy + h - 6);
		ctx.lineTo(cx - w * 0.8, cy + h);
		ctx.lineTo(cx - w * 0.4, cy + h + 6);
		ctx.stroke();
	} else if (type === 'share') {
		ctx.beginPath();
		ctx.moveTo(cx - r * 0.8, cy - r * 0.2);
		ctx.lineTo(cx + r * 0.8, cy - r * 0.75);
		ctx.lineTo(cx + r * 0.18, cy + r * 0.82);
		ctx.lineTo(cx - r * 0.08, cy + r * 0.1);
		ctx.closePath();
		ctx.stroke();
		ctx.beginPath();
		ctx.moveTo(cx - r * 0.08, cy + r * 0.1);
		ctx.lineTo(cx + r * 0.8, cy - r * 0.75);
		ctx.stroke();
	}
	ctx.restore();
}

/**
 * Render an Instagram preview card.
 * Pure: never sends a message and never touches a socket; errors are thrown.
 */
export const igPreview = async (input = {}, options = {}) => {
	if (!createCanvas || !loadImage || !axios) {
		throw new Error('igPreview needs @napi-rs/canvas and axios installed');
	}
	const timeout = options.timeout || 15000;
	const source = input && typeof input === 'object' ? input : {};
	const quoted = source.quoted || source.m || null;
	const messageLike = quoted ? (quoted.msg || quoted) : null;

	const imageInput = source.image || quoted || source;
	const imgBuffer = await resolveImage(imageInput, timeout);
	if (!imgBuffer) throw new Error('igPreview: image is required (Buffer, URL or message with download())');
	const mainImg = await loadImage(imgBuffer);

	let nama = source.username || source.name || source.nama || messageLike?.pushName || 'user';
	let desk = source.description || source.desk || '';
	let kata = source.kata || source.overlay || source.caption || source.text || '';
	let bgUrl = source.background || source.bg || source.bgUrl || '';

	// Legacy `nama|desk|kata|background` text form is still accepted.
	if (typeof source.text === 'string' && source.text.includes('|')) {
		const parts = source.text.split('|').map(v => v.trim());
		if (!source.username && !source.name && !source.nama) nama = parts[0] || nama;
		if (!source.description && !source.desk) desk = parts[1] || desk;
		if (!source.kata && !source.overlay && !source.caption) kata = parts[2] || kata;
		if (!source.background && !source.bg && !source.bgUrl) bgUrl = parts[3] || bgUrl;
	}

	await ensureFonts(options);
	const emojiMap = getAppleEmojiMap(options);

	let customBgImg = null;
	let customBgColor = null;
	if (bgUrl) {
		if (/^https?:\/\//i.test(bgUrl)) {
			try {
				customBgImg = await loadImage(await fetchBuffer(bgUrl, timeout));
			} catch {
				customBgImg = null;
			}
		} else if (/^blur$/i.test(bgUrl)) {
			customBgImg = mainImg;
		} else if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(bgUrl)) {
			customBgColor = bgUrl;
		}
	}

	let avatarImg = mainImg;
	const sender = source.sender || messageLike?.sender || null;
	let avatarSource = source.avatar || source.avatarUrl || null;
	if (!avatarSource && typeof options.getAvatar === 'function' && sender) {
		try {
			avatarSource = await options.getAvatar(sender);
		} catch {
			avatarSource = null;
		}
	}
	if (avatarSource) {
		try {
			const resolved = await resolveImage(avatarSource, 8000);
			if (resolved) avatarImg = await loadImage(resolved);
		} catch {
			avatarImg = mainImg;
		}
	}

	const W = 1080;
	const H = 1920;
	const canvas = createCanvas(W, H);
	const ctx = canvas.getContext('2d');

	// 1. Background
	if (customBgImg) {
		ctx.save();
		ctx.filter = 'blur(12px) brightness(0.75)';
		drawCoverImage(ctx, customBgImg, -30, -30, W + 60, H + 60);
		ctx.restore();
	} else if (customBgColor) {
		ctx.fillStyle = customBgColor;
		ctx.fillRect(0, 0, W, H);
	} else {
		drawCollageBackground(ctx, W, H);
	}

	// 2. Post Card (.post)
	const cardX = 34;
	const cardY = 115;
	const cardW = W - 68;
	const headerH = 140;
	const naturalImgH = Math.round(cardW * (mainImg.height / mainImg.width));
	const imgH = Math.max(600, Math.min(1040, naturalImgH));
	const cardH = headerH + imgH;
	const radius = 58;

	ctx.save();
	ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
	ctx.shadowBlur = 60;
	ctx.shadowOffsetY = 20;
	drawRoundedRect(ctx, cardX, cardY, cardW, cardH, radius);
	ctx.fillStyle = '#23272e';
	ctx.fill();
	ctx.restore();

	ctx.save();
	drawRoundedRect(ctx, cardX, cardY, cardW, cardH, radius);
	ctx.clip();

	ctx.fillStyle = '#23272e';
	ctx.fillRect(cardX, cardY, cardW, headerH);

	// Avatar (.av)
	const avR = 46;
	const avX = cardX + 36 + avR;
	const avY = cardY + headerH / 2;
	ctx.save();
	ctx.beginPath();
	ctx.arc(avX, avY, avR, 0, Math.PI * 2);
	ctx.clip();
	drawCoverImage(ctx, avatarImg, avX - avR, avY - avR, avR * 2, avR * 2);
	ctx.restore();

	ctx.save();
	ctx.beginPath();
	ctx.arc(avX, avY, avR, 0, Math.PI * 2);
	ctx.strokeStyle = '#555555';
	ctx.lineWidth = 4;
	ctx.stroke();
	ctx.restore();

	// Nama & Deskripsi
	ctx.fillStyle = '#FFFFFF';
	ctx.font = `bold 36px "${FONT_FAMILY}"`;
	ctx.textBaseline = 'middle';
	ctx.textAlign = 'left';
	if (desk) {
		await drawRichText(ctx, nama, avX + avR + 24, avY - 18, 34, emojiMap, -17);
		ctx.fillStyle = '#c8cbd2';
		ctx.font = `29px "${FONT_FAMILY}"`;
		await drawRichText(ctx, desk, avX + avR + 24, avY + 22, 28, emojiMap, -14);
	} else {
		await drawRichText(ctx, nama, avX + avR + 24, avY, 34, emojiMap, -17);
	}

	// Main Image (.img)
	const imgY = cardY + headerH;
	drawCoverImage(ctx, mainImg, cardX, imgY, cardW, imgH);

	// Kata-kata overlay
	if (kata) {
		ctx.save();
		ctx.textAlign = 'left';
		ctx.textBaseline = 'top';
		const maxTextW = cardW * 0.48;
		const maxTextH = imgH - 80;
		let fontSize = 64;
		let lines = [];
		let lineHeight = 74;

		while (fontSize >= 24) {
			ctx.font = `${fontSize}px "${FONT_ANTON}", Impact, sans-serif`;
			lineHeight = Math.round(fontSize * 1.18);
			lines = wrapText(ctx, kata, maxTextW);
			if (lines.length * lineHeight <= maxTextH) break;
			fontSize -= 4;
		}

		const totalH = lines.length * lineHeight;
		let startY = imgY + Math.max(48, (imgH - totalH) * 0.45);
		const startX = cardX + 48;

		ctx.fillStyle = '#111111';
		ctx.font = `${fontSize}px "${FONT_ANTON}", Impact, sans-serif`;
		for (const line of lines) {
			await drawRichText(ctx, line, startX, startY, Math.round(fontSize * 0.88), emojiMap, Math.round(fontSize * 0.08));
			startY += lineHeight;
		}
		ctx.restore();
	}

	ctx.restore();

	// 3. Frosted Glass Action Menu (.menu)
	const menuW = 620;
	const menuH = 420;
	const menuX = cardX + cardW - menuW - 24;
	const menuY = cardY + cardH + 40;
	const menuR = 50;

	ctx.save();
	ctx.shadowColor = 'rgba(0, 0, 0, 0.25)';
	ctx.shadowBlur = 48;
	ctx.shadowOffsetY = 12;
	drawRoundedRect(ctx, menuX, menuY, menuW, menuH, menuR);
	ctx.fillStyle = 'rgba(120, 120, 125, 0.55)';
	ctx.fill();
	ctx.restore();

	ctx.save();
	drawRoundedRect(ctx, menuX, menuY, menuW, menuH, menuR);
	ctx.clip();

	ctx.filter = 'blur(30px)';
	if (customBgImg) {
		drawCoverImage(ctx, customBgImg, -30, -30, W + 60, H + 60);
	} else if (customBgColor) {
		ctx.fillStyle = customBgColor;
		ctx.fillRect(0, 0, W, H);
	} else {
		drawCollageBackground(ctx, W, H);
	}
	ctx.filter = 'none';

	ctx.fillStyle = 'rgba(120, 120, 125, 0.55)';
	ctx.fillRect(menuX, menuY, menuW, menuH);
	ctx.restore();

	const items = [
		{ icon: 'heart', label: 'Suka' },
		{ icon: 'comment', label: 'Komentar' },
		{ icon: 'repost', label: 'Posting ulang' },
		{ icon: 'share', label: 'Bagikan' }
	];

	const padY = 24;
	const rowH = (menuH - padY * 2) / items.length;
	ctx.fillStyle = '#FFFFFF';
	ctx.font = `500 42px "${FONT_FAMILY}"`;
	ctx.textBaseline = 'middle';
	ctx.textAlign = 'left';

	items.forEach((item, idx) => {
		const cy = menuY + padY + rowH * idx + rowH / 2;
		drawMenuIcon(ctx, item.icon, menuX + 82, cy, 48);
		ctx.fillText(item.label, menuX + 158, cy + 2);

		if (idx < items.length - 1) {
			const lineY = menuY + padY + rowH * (idx + 1);
			ctx.save();
			ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(menuX + 28, lineY);
			ctx.lineTo(menuX + menuW - 28, lineY);
			ctx.stroke();
			ctx.restore();
		}
	});

	return { buffer: canvas.toBuffer('image/jpeg', 92), caption: CAPTION };
};
