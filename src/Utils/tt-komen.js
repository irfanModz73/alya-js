/**
 * TikTok-style comment card renderer (pure function, no WhatsApp I/O).
 *
 * @typedef {Object} TkKomenInput
 * @property {string} [text] Either `comment`, or legacy `username|comment|time|likes|badge`.
 * @property {string} [comment] Comment body.
 * @property {string} [username] Display name, alias: `name`.
 * @property {string} [time] Timestamp, alias: `timeText` (default: `1j`).
 * @property {string} [likes] Like count, alias: `likeCount` (default: `24`).
 * @property {boolean|string} [badge] Verified badge, aliases: `showBadge`, `verified`.
 * @property {Buffer|Uint8Array|string|{buffer:Buffer}|{url:string}|{download:Function}} [avatar]
 *   Profile picture; falls back to `options.getAvatar(targetJid)` then to a quoted image.
 * @property {string} [targetJid] Jid forwarded to `options.getAvatar` / `options.getName` only.
 * @property {Object} [quoted] Quoted message (`pushName`, `download()`).
 * @property {Object} [m] Message object (`pushName`, `mentionedJid`, quoted image).
 *
 * @typedef {Object} TkKomenOptions
 * @property {string} [mediaDir] Base cache dir (default: `<cwd>/media`).
 * @property {string} [fontsDir] Font/emoji cache dir (default: `<mediaDir>/fonts`).
 * @property {Object} [emojiMap] Custom Apple emoji map (base64 values).
 * @property {Function} [getAvatar] `(jid) => Buffer|string|Promise<...>`.
 * @property {Function} [getName] `(jid) => string|Promise<string>` display name fallback.
 * @property {number} [timeout] Download timeout in ms (default: 15000).
 *
 * @returns {Promise<{buffer: Buffer, caption: string}>} PNG buffer plus the original caption.
 */

import path, { join } from 'path'
import fs, { existsSync, readFileSync } from 'fs'
import { writeFile } from 'fs/promises'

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

const TEMPLATE_URL = 'https://raw.githubusercontent.com/KyuuX444/media-bot/main/image/tiktok-comment-template.jpg'
const FONT_URL = 'https://raw.githubusercontent.com/KyuuX444/media-bot/main/fonts/TikTokSans.ttf'
const APPLE_EMOJI_JSON_URL = 'https://media.githubusercontent.com/media/Ditzzx-vibecoder/entahlah/main/emoji-apple.json'

const DEFAULT_MEDIA_DIR = path.join(process.cwd(), 'media')
const DEFAULT_FONTS_DIR = join(DEFAULT_MEDIA_DIR, 'fonts')
const TEMPLATE_PATH = join(DEFAULT_MEDIA_DIR, 'tiktok-comment-template.jpg')
const FONT_PATH = join(DEFAULT_FONTS_DIR, 'TikTokSans.ttf')
const APPLE_EMOJI_JSON_LOCAL = join(DEFAULT_FONTS_DIR, 'emoji-apple-image.json')

const CAPTION = '✨ TikTok Comment Canvas'

if (GlobalFonts && fs.existsSync(FONT_PATH)) {
    GlobalFonts.registerFromPath(FONT_PATH, 'TikTokSans')
}

const toBuffer = value => {
    if (!value) return null
    if (Buffer.isBuffer(value)) return value
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) return Buffer.from(value)
    if (typeof value === 'object') {
        if (Buffer.isBuffer(value.buffer)) return value.buffer
        if (Buffer.isBuffer(value.data)) return value.data
        if (value.buffer instanceof Uint8Array) return Buffer.from(value.buffer)
        if (value.data instanceof Uint8Array) return Buffer.from(value.data)
    }
    return null
}

async function fetchBuffer(url, timeout) {
    if (/^data:/i.test(url)) {
        const match = /^data:[^;]*;base64,(.*)$/is.exec(url)
        if (match) return Buffer.from(match[1], 'base64')
    }
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout })
    return Buffer.from(res.data)
}

/** Resolve an image from a Buffer, URL, data URI, { buffer } or message-like download(). */
async function resolveImage(value, timeout) {
    if (!value) return null
    if (typeof value === 'string') return fetchBuffer(value, timeout)
    const direct = toBuffer(value)
    if (direct) return direct
    if (typeof value.url === 'string') return fetchBuffer(value.url, timeout)
    const msg = value.msg || value
    if (typeof msg.download === 'function') return toBuffer(await msg.download())
    return null
}

async function ensureFont(options) {
    const fontsDir = options.fontsDir || DEFAULT_FONTS_DIR
    const fontPath = join(fontsDir, 'TikTokSans.ttf')
    if (!existsSync(fontPath)) {
        fs.mkdirSync(fontsDir, { recursive: true })
        const fRes = await axios.get(FONT_URL, { responseType: 'arraybuffer', timeout: 15000 })
        await writeFile(fontPath, Buffer.from(fRes.data))
    }
    if (!GlobalFonts.has('TikTokSans') && existsSync(fontPath)) {
        GlobalFonts.registerFromPath(fontPath, 'TikTokSans')
    }
}

async function getAppleEmojiMap(options) {
    if (options.emojiMap) return options.emojiMap
    if (appleEmojiMap) return appleEmojiMap
    const fontsDir = options.fontsDir || DEFAULT_FONTS_DIR
    const localPath = join(fontsDir, 'emoji-apple-image.json')
    if (!existsSync(localPath)) {
        fs.mkdirSync(fontsDir, { recursive: true })
        const eRes = await axios.get(APPLE_EMOJI_JSON_URL, { responseType: 'arraybuffer', timeout: 15000 })
        await writeFile(localPath, Buffer.from(eRes.data))
    }
    appleEmojiMap = JSON.parse(readFileSync(localPath, 'utf-8'))
    return appleEmojiMap
}

async function getTemplateImage(options) {
    const templatePath = options.templatePath || TEMPLATE_PATH
    if (!existsSync(templatePath)) {
        fs.mkdirSync(path.dirname(templatePath), { recursive: true })
        const tRes = await axios.get(TEMPLATE_URL, { responseType: 'arraybuffer', timeout: 15000 })
        await writeFile(templatePath, Buffer.from(tRes.data))
    }
    return loadImage(templatePath)
}

let appleEmojiMap = null
const emojiCache = new Map()
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

function getEmojiBase64(grapheme, map) {
    if (!map) return null
    const codepoints = Array.from(grapheme).map(ch => ch.codePointAt(0).toString(16).toLowerCase())
    const fullKey = codepoints.join('-')
    if (map[fullKey]) return map[fullKey]

    const noFe0fKey = codepoints.filter(cp => cp !== 'fe0f').join('-')
    if (noFe0fKey && map[noFe0fKey]) return map[noFe0fKey]

    return null
}

async function getEmojiImage(grapheme, map) {
    if (emojiCache.has(grapheme)) return emojiCache.get(grapheme)
    const base64 = getEmojiBase64(grapheme, map)
    if (!base64) {
        emojiCache.set(grapheme, null)
        return null
    }
    try {
        const raw = base64.includes(',') ? base64.split(',')[1] : base64
        const img = await loadImage(Buffer.from(raw, 'base64'))
        emojiCache.set(grapheme, img)
        return img
    } catch {
        emojiCache.set(grapheme, null)
        return null
    }
}

function segmentText(text) {
    return Array.from(graphemeSegmenter.segment(text), s => s.segment)
}

function measureRichText(ctx, text, emojiSize, map) {
    let width = 0
    for (const seg of segmentText(text)) {
        if (getEmojiBase64(seg, map)) {
            width += emojiSize + 2
        } else {
            width += ctx.measureText(seg).width
        }
    }
    return width
}

async function drawRichText(ctx, text, x, y, emojiSize, map, emojiOffsetY = -2) {
    let curX = x
    for (const seg of segmentText(text)) {
        const emojiImg = await getEmojiImage(seg, map)
        if (emojiImg) {
            ctx.drawImage(emojiImg, curX + 1, y + emojiOffsetY, emojiSize, emojiSize)
            curX += emojiSize + 2
        } else {
            ctx.fillText(seg, curX, y)
            curX += ctx.measureText(seg).width
        }
    }
}

function truncateText(ctx, text, maxWidth, emojiSize, map) {
    if (measureRichText(ctx, text, emojiSize, map) <= maxWidth) return text
    const segs = segmentText(text)
    while (segs.length > 0 && measureRichText(ctx, `${segs.join('')}...`, emojiSize, map) > maxWidth) {
        segs.pop()
    }
    return `${segs.join('')}...`
}

function wrapText(ctx, text, maxWidth, emojiSize, map, maxLines = 2) {
    const paragraphs = text.split(/\r?\n/)
    const lines = []

    for (const paragraph of paragraphs) {
        const trimmed = paragraph.trim()
        if (!trimmed) {
            lines.push('')
            continue
        }

        const words = trimmed.split(/\s+/)
        let currentLine = ''

        for (const word of words) {
            const testLine = currentLine ? `${currentLine} ${word}` : word
            if (measureRichText(ctx, testLine, emojiSize, map) <= maxWidth) {
                currentLine = testLine
                continue
            }

            if (currentLine) {
                lines.push(currentLine)
                currentLine = ''
            }

            if (measureRichText(ctx, word, emojiSize, map) > maxWidth) {
                let chunk = ''
                for (const seg of segmentText(word)) {
                    if (measureRichText(ctx, chunk + seg, emojiSize, map) > maxWidth && chunk) {
                        lines.push(chunk)
                        chunk = seg
                    } else {
                        chunk += seg
                    }
                }
                currentLine = chunk
            } else {
                currentLine = word
            }
        }
        if (currentLine) lines.push(currentLine)
    }

    if (lines.length > maxLines) {
        const clipped = lines.slice(0, maxLines)
        clipped[maxLines - 1] = truncateText(ctx, clipped[maxLines - 1], maxWidth, emojiSize, map)
        return clipped
    }
    return lines
}

function drawHeartIcon(ctx, cx, cy, size, color = '#9E9EA6') {
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 2.4
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'

    const w = size
    const h = size * 0.9
    const topY = cy - h * 0.5

    ctx.beginPath()
    ctx.moveTo(cx, topY + h * 0.25)
    ctx.bezierCurveTo(cx, topY, cx - w * 0.5, topY, cx - w * 0.5, topY + h * 0.32)
    ctx.bezierCurveTo(cx - w * 0.5, topY + h * 0.62, cx, topY + h * 0.82, cx, topY + h)
    ctx.bezierCurveTo(cx, topY + h * 0.82, cx + w * 0.5, topY + h * 0.62, cx + w * 0.5, topY + h * 0.32)
    ctx.bezierCurveTo(cx + w * 0.5, topY, cx, topY, cx, topY + h * 0.25)
    ctx.closePath()
    ctx.stroke()
    ctx.restore()
}

function drawDislikeIcon(ctx, cx, cy, size, color = '#9E9EA6') {
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 2.4
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'

    const s = size / 24
    ctx.translate(cx - 12 * s, cy - 12 * s)
    ctx.scale(s, s)

    ctx.beginPath()
    ctx.rect(17, 3, 4, 11)
    ctx.stroke()

    ctx.beginPath()
    ctx.moveTo(17, 14)
    ctx.lineTo(13, 21)
    ctx.quadraticCurveTo(11, 21, 11, 18.5)
    ctx.lineTo(11.8, 15)
    ctx.lineTo(5.5, 15)
    ctx.quadraticCurveTo(3, 15, 3.4, 12.5)
    ctx.lineTo(4.8, 6.2)
    ctx.quadraticCurveTo(5.3, 4, 7.5, 4)
    ctx.lineTo(17, 4)
    ctx.stroke()

    ctx.restore()
}

function drawVerifiedBadge(ctx, cx, cy, radius = 13) {
    ctx.save()
    ctx.fillStyle = '#20D5EC'
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = '#FFFFFF'
    ctx.lineWidth = 2.8
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(cx - radius * 0.42, cy + radius * 0.02)
    ctx.lineTo(cx - radius * 0.1, cy + radius * 0.34)
    ctx.lineTo(cx + radius * 0.45, cy - radius * 0.28)
    ctx.stroke()
    ctx.restore()
}

function resolveCanvasMetrics() {
    return { maxTextWidth: 685, commentEmojiSize: 34, lineHeight: 40, commentStartY: 428, splitY: 483 }
}

function parseBadgeFlag(value) {
    if (typeof value === 'boolean') return value
    if (value === null || value === undefined) return false
    return /^(true|1|yes|ya|on|verif|verified)$/i.test(String(value).trim())
}

/**
 * Render a TikTok comment card.
 * Pure: never sends a message and never touches a socket; errors are thrown.
 */
export const ttKomen = async (input = {}, options = {}) => {
    if (!createCanvas || !loadImage || !axios) {
        throw new Error('ttKomen needs @napi-rs/canvas and axios installed');
    }
    const timeout = options.timeout || 15000
    const rawText = typeof input === 'string' ? input : (input?.text || input?.komentar || '')
    const hasPipe = typeof rawText === 'string' && rawText.includes('|')
    const parts = hasPipe ? rawText.split('|').map(p => p.trim()) : null

    const source = input && typeof input === 'object' ? input : {}
    const quoted = source.quoted || null
    const m = source.m || null
    const messageLike = quoted || m
    const targetJid = source.targetJid || quoted?.sender || m?.quoted?.sender || m?.mentionedJid?.[0] || m?.sender || source.sender || null

    let username = source.username || source.name || (parts && parts[0]) || m?.pushName || 'User'
    if (!hasPipe && !source.username && !source.name && targetJid && quoted?.pushName) {
        username = quoted.pushName
    }
    if (!hasPipe && !source.username && !source.name && targetJid && !quoted?.pushName && typeof options.getName === 'function') {
        try {
            username = (await Promise.resolve(options.getName(targetJid))) || username
        } catch {
            // Keep the existing fallback name.
        }
    }

    const comment = source.comment || (parts ? parts[1] || '' : String(rawText).trim())
    if (!comment) throw new Error('ttKomen: comment is required')

    const timeText = source.timeText || source.time || (parts && parts[2]) || '1j'
    const likeCount = source.likeCount || source.likes || (parts && parts[3]) || '24'
    const showBadge = source.showBadge !== undefined
        ? parseBadgeFlag(source.showBadge)
        : source.badge !== undefined
            ? parseBadgeFlag(source.badge)
            : source.verified !== undefined
                ? parseBadgeFlag(source.verified)
                : parts && parts[4] !== undefined
                    ? parseBadgeFlag(parts[4])
                    : false

    let avatarSource = source.avatar || source.avatarUrl || source.image || null
    if (!avatarSource && typeof options.getAvatar === 'function' && targetJid) {
        try {
            avatarSource = await options.getAvatar(targetJid)
        } catch {
            avatarSource = null
        }
    }

    let avatarBuffer = await resolveImage(avatarSource, timeout).catch(() => null)
    const msg = messageLike ? (messageLike.msg || messageLike) : null
    const mime = (msg && msg.mimetype) || ''
    if (!avatarBuffer && msg && /^image\/(jpe?g|png|webp)/i.test(mime) && typeof msg.download === 'function') {
        try {
            avatarBuffer = toBuffer(await msg.download())
        } catch {
            avatarBuffer = null
        }
    }

    await ensureFont(options)
    const template = await getTemplateImage(options)
    const fontFamily = GlobalFonts.has('TikTokSans') ? 'TikTokSans' : 'sans-serif'
    const emojiMap = await getAppleEmojiMap(options)

    const { maxTextWidth, commentEmojiSize, lineHeight, commentStartY, splitY } = resolveCanvasMetrics()
    const measureCanvas = createCanvas(1, 1)
    const measureCtx = measureCanvas.getContext('2d')
    measureCtx.font = `400 32px "${fontFamily}"`
    const lines = wrapText(measureCtx, comment, maxTextWidth, commentEmojiSize, emojiMap, 20)

    const footerY = commentStartY + lines.length * lineHeight + 18
    const cardBottomY = 505
    const neededBottomY = footerY + 44
    const extraHeight = Math.max(0, neededBottomY - cardBottomY)
    const canvas = createCanvas(template.width, template.height + extraHeight)
    const ctx = canvas.getContext('2d')

    if (extraHeight > 0) {
        ctx.drawImage(template, 0, 0, template.width, splitY, 0, 0, template.width, splitY)

        ctx.save()
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(template, 0, splitY, template.width, 1, 0, splitY, template.width, extraHeight)
        ctx.restore()

        ctx.drawImage(template, 0, splitY, template.width, template.height - splitY, 0, splitY + extraHeight, template.width, template.height - splitY)
    } else {
        ctx.drawImage(template, 0, 0)
    }

    const ppX = 140
    const ppY = 435
    const ppRadius = 44

    let avatar = null
    if (avatarBuffer) {
        try {
            avatar = await loadImage(avatarBuffer)
        } catch {
            avatar = null
        }
    }

    if (avatar) {
        ctx.save()
        ctx.beginPath()
        ctx.arc(ppX, ppY, ppRadius, 0, Math.PI * 2)
        ctx.closePath()
        ctx.clip()

        const scale = Math.max((ppRadius * 2) / avatar.width, (ppRadius * 2) / avatar.height)
        const drawW = avatar.width * scale
        const drawH = avatar.height * scale
        const drawX = ppX - drawW / 2
        const drawY = ppY - drawH / 2
        ctx.drawImage(avatar, drawX, drawY, drawW, drawH)
        ctx.restore()
    } else {
        ctx.save()
        ctx.beginPath()
        ctx.arc(ppX, ppY, ppRadius, 0, Math.PI * 2)
        ctx.closePath()
        ctx.clip()
        ctx.fillStyle = '#3A3A3C'
        ctx.fillRect(ppX - ppRadius, ppY - ppRadius, ppRadius * 2, ppRadius * 2)
        ctx.fillStyle = '#8E8E93'
        ctx.beginPath()
        ctx.arc(ppX, ppY - 10, 14, 0, Math.PI * 2)
        ctx.fill()
        ctx.beginPath()
        ctx.arc(ppX, ppY + 32, 26, Math.PI, 0)
        ctx.fill()
        ctx.restore()
    }

    const textX = 205

    const usernameEmojiSize = 30
    const badgeRadius = 10
    const badgeGap = 6
    const badgeReserve = showBadge ? badgeRadius * 2 + badgeGap : 0
    ctx.font = `500 28px "${fontFamily}"`
    ctx.fillStyle = '#9E9EA6'
    ctx.textBaseline = 'top'
    const safeUsername = truncateText(ctx, username, maxTextWidth - badgeReserve, usernameEmojiSize, emojiMap)
    await drawRichText(ctx, safeUsername, textX, 390, usernameEmojiSize, emojiMap)

    if (showBadge) {
        const usernameWidth = measureRichText(ctx, safeUsername, usernameEmojiSize, emojiMap)
        const badgeCenterY = 390 + 12
        drawVerifiedBadge(ctx, textX + usernameWidth + badgeGap + badgeRadius, badgeCenterY, badgeRadius)
    }

    ctx.font = `400 32px "${fontFamily}"`
    ctx.fillStyle = '#FFFFFF'
    for (let idx = 0; idx < lines.length; idx++) {
        await drawRichText(ctx, lines[idx], textX, commentStartY + idx * lineHeight, commentEmojiSize, emojiMap)
    }

    const replyText = 'Balas'
    const footerCenterY = footerY + 14

    ctx.font = `500 26px "${fontFamily}"`
    ctx.fillStyle = '#9E9EA6'
    ctx.textBaseline = 'middle'

    const safeTimeText = truncateText(ctx, timeText, 160, 26, emojiMap)
    const safeLikeCount = truncateText(ctx, likeCount, 120, 26, emojiMap)

    ctx.fillText(safeTimeText, textX, footerCenterY)

    const timeWidth = ctx.measureText(safeTimeText).width
    ctx.fillText(replyText, textX + timeWidth + 30, footerCenterY)

    const rightEdgeX = textX + maxTextWidth
    const dislikeSize = 25
    const dislikeCenterX = rightEdgeX - dislikeSize / 2
    const likeCountRightX = rightEdgeX - dislikeSize - 24
    const likeCountWidth = ctx.measureText(safeLikeCount).width
    const heartSize = 26
    const heartCenterX = likeCountRightX - likeCountWidth - 12 - heartSize / 2

    drawHeartIcon(ctx, heartCenterX, footerCenterY, heartSize, '#9E9EA6')
    ctx.fillText(safeLikeCount, likeCountRightX - likeCountWidth, footerCenterY)
    drawDislikeIcon(ctx, dislikeCenterX, footerCenterY, dislikeSize, '#9E9EA6')

    return { buffer: canvas.toBuffer('image/png'), caption: CAPTION }
}
