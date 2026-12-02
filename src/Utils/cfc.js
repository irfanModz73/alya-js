// Port of CFC.js into alya-js. Everything resolves through alya-js relative
// paths (ESM, Node >= 20); no external Baileys package is used.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import { proto } from '../../WAProto/index.js'
import { generateWAMessageFromContent, prepareWAMessageMedia } from './messages.js'
import { encodeSignedDeviceIdentity } from './validate-connection.js'

const deflateAsync = promisify(deflate)

const newId = () => crypto.randomBytes(8).toString('hex').toUpperCase()

function assertString(value, name) {
  if (typeof value !== 'string' || !value) throw new Error(`${name} is required`)
}
function assertTimestamp(value) {
  if (!Number.isInteger(Number(value)) || Number(value) <= 0) {
    throw new Error('timestamp must be a positive Unix integer (seconds)')
  }
}

// ─── protobuf helpers (GroupHistory is not exported by alya-js WAProto) ───

function encodeVarint(n) {
  const out = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return Buffer.from(out)
}

/**
 * Encode GroupHistory { messages: WebMessageInfo[] }.
 * alya-js WAProto does not expose proto.GroupHistory, so this always uses the
 * manual field-1 encoding (repeated WebMessageInfo, wire type 2). If a future
 * WAProto build does export it, the proto encoder is preferred.
 */
function encodeGroupHistory(messages) {
  const normalized = messages.map((m) => {
    const copy = {
      key: {
        remoteJid: m.key?.remoteJid || null,
        fromMe: !!m.key?.fromMe,
        id: m.key?.id,
        participant: m.key?.participant || m.participant
      },
      message: m.message,
      messageTimestamp: Number(m.messageTimestamp),
      participant: m.participant || m.key?.participant,
      pushName: m.pushName,
      status: m.status ?? 2
    }
    return proto.WebMessageInfo.create(copy)
  })

  if (proto.GroupHistory && typeof proto.GroupHistory.encode === 'function') {
    return Buffer.from(
      proto.GroupHistory.encode(
        proto.GroupHistory.create({ messages: normalized })
      ).finish()
    )
  }

  const chunks = []
  for (const m of normalized) {
    const body = Buffer.from(proto.WebMessageInfo.encode(m).finish())
    // field 1, wire type 2 (length-delimited)
    chunks.push(encodeVarint((1 << 3) | 2))
    chunks.push(encodeVarint(body.length))
    chunks.push(body)
  }
  return Buffer.concat(chunks)
}

// ─── media crypto (Group History — NOT md-msg-hist) ───
//
// WhatsApp derives keys with HKDF info = "Group History" (no "WhatsApp … Keys"
// prefix) and uploads to /mms/group-history/. Using md-msg-hist makes the
// client fail the download with a silent decrypt error.

const GROUP_HISTORY_HKDF_INFO = Buffer.from('Group History')
const GROUP_HISTORY_UPLOAD_PATH = '/mms/group-history'
const HMAC_TRUNCATED = 10

function hkdfSha256(ikm, length, info) {
  // Match WhatsApp / Baileys: HKDF-SHA256, empty salt
  if (typeof crypto.hkdfSync === 'function') {
    return Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), info, length))
  }
  // Fallback extract-then-expand
  const prk = crypto.createHmac('sha256', Buffer.alloc(32, 0)).update(ikm).digest()
  const out = Buffer.alloc(length)
  let t = Buffer.alloc(0)
  let offset = 0
  let counter = 1
  while (offset < length) {
    const h = crypto.createHmac('sha256', prk)
    h.update(t)
    h.update(info)
    h.update(Buffer.from([counter]))
    t = h.digest()
    const n = Math.min(t.length, length - offset)
    t.copy(out, offset, 0, n)
    offset += n
    counter += 1
  }
  return out
}

function deriveGroupHistoryKeys(mediaKey) {
  const expanded = hkdfSha256(mediaKey, 80, GROUP_HISTORY_HKDF_INFO)
  return {
    iv: expanded.subarray(0, 16),
    encKey: expanded.subarray(16, 48),
    macKey: expanded.subarray(48, 80)
  }
}

function encryptGroupHistoryBlob(plaintext) {
  const mediaKey = crypto.randomBytes(32)
  const { iv, encKey, macKey } = deriveGroupHistoryKeys(mediaKey)

  // AES-256-CBC with PKCS#7
  const cipher = crypto.createCipheriv('aes-256-cbc', encKey, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])

  // MAC = HMAC-SHA256(macKey, iv || ciphertext)[:10]
  const macFull = crypto.createHmac('sha256', macKey).update(iv).update(ciphertext).digest()
  const mac = macFull.subarray(0, HMAC_TRUNCATED)
  const encFile = Buffer.concat([ciphertext, mac])

  return {
    mediaKey,
    fileSha256: crypto.createHash('sha256').update(plaintext).digest(),
    fileEncSha256: crypto.createHash('sha256').update(encFile).digest(),
    encFile,
    fileLength: encFile.length
  }
}

/**
 * Upload encrypted group-history blob to /mms/group-history/.
 * Falls back through alya-js sock.waUploadToServer custom path when possible,
 * otherwise hits media hosts from refreshMediaConn directly.
 */
async function uploadToGroupHistoryPath(sock, encFile, fileEncSha256) {
  const fileEncSha256B64 = fileEncSha256.toString('base64')
  const token = encodeURIComponent(
    fileEncSha256B64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  )

  // Prefer alya-js upload if it accepts an explicit mediaType path override
  if (typeof sock.waUploadToServer === 'function') {
    const tmp = path.join(
      tmpdir(),
      `gh-${crypto.randomBytes(8).toString('hex')}.enc`
    )
    fs.writeFileSync(tmp, encFile)
    try {
      // Some builds ignore unknown mediaType and still work if we pass
      // directPath-compatible opts; only accept a real group-history path.
      const uploaded = await sock.waUploadToServer(tmp, {
        mediaType: 'document',
        fileEncSha256B64,
        timeoutMs: 60_000
      }).catch(() => null)
      if (uploaded?.directPath && String(uploaded.directPath).includes('group-history')) {
        return uploaded
      }
    } finally {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }

  // Manual upload to /mms/group-history/
  const conn =
    typeof sock.refreshMediaConn === 'function'
      ? await sock.refreshMediaConn(true)
      : null
  if (!conn?.hosts?.length || !conn.auth) {
    throw new Error('refreshMediaConn unavailable — cannot upload group-history media')
  }

  const body = encFile
  let lastErr
  for (const host of conn.hosts) {
    const hostname = host.hostname || host
    const url =
      `https://${hostname}${GROUP_HISTORY_UPLOAD_PATH}/${token}` +
      `?auth=${encodeURIComponent(conn.auth)}&token=${token}`
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Origin: 'https://web.whatsapp.com',
          Referer: 'https://web.whatsapp.com/'
        },
        body,
        signal: AbortSignal.timeout(60_000)
      })
      const text = await res.text()
      if (!res.ok) {
        lastErr = new Error(`${hostname}: HTTP ${res.status} ${text.slice(0, 200)}`)
        continue
      }
      let data
      try { data = JSON.parse(text) } catch {
        lastErr = new Error(`${hostname}: invalid JSON ${text.slice(0, 200)}`)
        continue
      }
      if (!data.direct_path && !data.directPath) {
        lastErr = new Error(`${hostname}: no direct_path in response`)
        continue
      }
      return {
        directPath: data.direct_path || data.directPath,
        url: data.url
      }
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('group-history upload failed on all hosts')
}

/**
 * Encrypt + upload a GroupHistory blob with the correct group-history keys.
 */
async function uploadHistoryBlob(sock, compressed) {
  const mediaKeyTimestamp = Math.floor(Date.now() / 1000)
  const { mediaKey, fileSha256, fileEncSha256, encFile, fileLength } =
    encryptGroupHistoryBlob(compressed)

  const uploaded = await uploadToGroupHistoryPath(sock, encFile, fileEncSha256)

  return {
    mimetype: 'application/protobuf',
    fileSha256: fileSha256.toString('base64'),
    mediaKey: mediaKey.toString('base64'),
    fileEncSha256: fileEncSha256.toString('base64'),
    directPath: uploaded.directPath,
    mediaKeyTimestamp,
    fileLength
  }
}

// ─── local createBundle (replaces the API call) ───

async function createBundleLocal(sock, groupJid, messages, reactions = []) {
  // Merge reactions as standalone WebMessageInfo entries (same shape the API would produce)
  const all = [...messages]
  for (const r of reactions) {
    all.push({
      key: {
        remoteJid: groupJid,
        fromMe: !!r.fromMe,
        id: r.messageId || newId(),
        participant: r.participant
      },
      message: r.message,
      messageTimestamp: Number(r.timestamp),
      participant: r.participant,
      pushName: r.pushName,
      status: 2
    })
  }

  // Ensure every key has remoteJid set
  for (const m of all) {
    if (m.key && !m.key.remoteJid) m.key.remoteJid = groupJid
  }

  const encoded = encodeGroupHistory(all)
  const compressed = await deflateAsync(encoded)

  // Debug sizes — if encoded is tiny, protobuf is wrong
  if (encoded.length < 40) {
    throw new Error(
      `GroupHistory encoded too small (${encoded.length}b). Check message payload.`
    )
  }

  const media = await uploadHistoryBlob(sock, compressed)

  const timestamps = all
    .map((m) => Number(m.messageTimestamp))
    .filter((t) => Number.isFinite(t) && t > 0)
  const oldest = timestamps.length ? Math.min(...timestamps) : Math.floor(Date.now() / 1000)

  return {
    ok: true,
    media,
    messageCount: messages.length,
    reactionCount: reactions.length,
    debug: {
      encodedBytes: encoded.length,
      compressedBytes: compressed.length
    },
    metadata: {
      // official proto field
      oldestMessageTimestamp: oldest,
      // aliases kept for callers that still read the old names
      oldestMessageTimestampInWindow: oldest,
      oldestMessageTimestampInBundle: oldest
    }
  }
}

// ─── helpers (image upload, quotes, direct sends, etc.) ───

function computePhashV2(jids) {
  const canon = jids.map((jid) => {
    const at = jid.indexOf('@')
    if (at < 1) return jid
    const server = jid.slice(at + 1)
    const local = jid.slice(0, at)
    const colon = local.indexOf(':')
    let user = colon >= 0 ? local.slice(0, colon) : local
    let device = colon >= 0 ? local.slice(colon + 1) : '0'
    if (user.endsWith('.0')) user = user.slice(0, -2)
    if (!/^\d+$/.test(device)) device = '0'
    const srv = server === 'c.us' ? 's.whatsapp.net' : server
    return `${user}.0:${device}@${srv}`
  })
  canon.sort()
  const h = crypto.createHash('sha256')
  for (const s of canon) h.update(Buffer.from(s, 'utf8'))
  return '2:' + h.digest().subarray(0, 6).toString('base64')
}

async function loadImageBuffer(source) {
  if (Buffer.isBuffer(source)) return source
  if (typeof source === 'string') {
    if (/^https?:\/\//i.test(source)) {
      const res = await fetch(source, { signal: AbortSignal.timeout(20000) })
      if (!res.ok) throw new Error(`image fetch failed: HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    }
    return fs.readFileSync(source)
  }
  throw new Error('image source must be path, URL, Buffer, or imageMessage object')
}

async function prepareImageMessage(sock, source) {
  if (source && typeof source === 'object' && !Buffer.isBuffer(source)) {
    // Already-prepared proto imageMessage (only ever embedded into a bundle,
    // never passed straight to a send call).
    if (source.directPath || source.url) return source
    throw new Error('imageMessage object must have directPath/url')
  }
  const buffer = await loadImageBuffer(source)
  const out = await prepareWAMessageMedia(
    { image: buffer },
    { upload: sock.waUploadToServer, logger: sock.logger ?? undefined }
  )
  if (!out?.imageMessage) throw new Error('prepareWAMessageMedia failed')
  return out.imageMessage
}

/**
 * Safe wrapper for standalone text/image sends. Always prepare media first,
 * then build the WA message and hand it to relayMessage — never send a raw
 * `{ image: ... }` object directly to a send call.
 */
async function relaySafeContent(sock, jid, content, options = {}) {
  if (typeof sock.relayMessage !== 'function') {
    throw new Error('sock.relayMessage is required to send prepared content')
  }
  const waMessage = generateWAMessageFromContent(jid, content, {
    timestamp: options.timestamp ?? new Date(),
    messageId: options.messageId,
    userJid: options.userJid ?? sock.authState?.creds?.me?.id,
    logger: sock.logger ?? undefined,
    quoted: options.quoted
  })
  return sock.relayMessage(jid, waMessage.message, {
    messageId: waMessage.key.id,
    ...options.relayOptions
  })
}

function decorateMessage(info, builder) {
  const methods = {
    addText: (...args) => builder.addText(...args),
    addImage: (...args) => builder.addImage(...args),
    addRaw: (...args) => builder.addRaw(...args),
    addReaction: (emoji, options) => builder.addReaction(info, emoji, options),
    send: (...args) => builder.send(...args)
  }
  for (const [key, fn] of Object.entries(methods)) {
    Object.defineProperty(info, key, { value: fn, enumerable: false, configurable: true })
  }
  Object.defineProperty(info, 'builder', { value: builder, enumerable: false, configurable: true })
  return info
}

// ─── public API ───

export class CFC {
  constructor(sock) {
    if (!sock) throw new Error('sock is required')
    this.sock = sock
  }

  builder() {
    return new CFCBuilder(this.sock)
  }
}

export class CFCBuilder {
  constructor(sock) {
    if (!sock) throw new Error('sock is required')
    this.sock = sock
    this.messages = []
    this.reactions = []
    this.byId = new Map()
  }

  _quoteContext(quoted) {
    if (!quoted) return undefined
    if (typeof quoted === 'string') {
      const found = this.byId.get(quoted)
      if (!found) throw new Error('quoted messageId not in builder: ' + quoted)
      return {
        stanzaId: quoted,
        participant: found.participant,
        quotedMessage: found.message
      }
    }

    const key = quoted.key || {}
    const id = key.id || quoted.id
    let participant = key.participant || quoted.participant
    let message = quoted.message

    if (id && this.byId.has(id)) {
      const found = this.byId.get(id)
      participant = participant || found.participant
      message = message || found.message
    }

    if (!id || !participant || !message) {
      throw new Error('quoted needs id + participant + message, or a builder messageId')
    }

    return { stanzaId: id, participant, quotedMessage: message }
  }

  addRaw({ participant, timestamp, message, fromMe = false, messageId, pushName } = {}) {
    assertString(participant, 'participant')
    assertTimestamp(timestamp)
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('message must be a Proto.IMessage object')
    }
    if ('fromMe' in message || 'participant' in message || 'messageTimestamp' in message) {
      throw new Error('fromMe / participant / messageTimestamp belong outside message')
    }

    const id = messageId || newId()
    const info = {
      key: { remoteJid: null, fromMe: !!fromMe, id, participant },
      message,
      messageTimestamp: Number(timestamp),
      participant,
      pushName,
      status: 2
    }
    this.messages.push(info)
    this.byId.set(id, info)
    return decorateMessage(info, this)
  }

  addText(text, { participant, timestamp, fromMe = false, messageId, pushName, quoted = null } = {}) {
    if (typeof text !== 'string') throw new Error('text must be a string')
    const message = { extendedTextMessage: { text } }
    if (quoted) message.extendedTextMessage.contextInfo = this._quoteContext(quoted)
    return this.addRaw({ participant, timestamp, fromMe, messageId, pushName, message })
  }

  async addImage(source, { participant, timestamp, fromMe = false, messageId, pushName, caption, quoted = null } = {}) {
    const imageMessage = await prepareImageMessage(this.sock, source)
    const im = { ...imageMessage }
    if (typeof caption === 'string') im.caption = caption
    if (quoted) im.contextInfo = { ...(im.contextInfo || {}), ...this._quoteContext(quoted) }
    return this.addRaw({
      participant,
      timestamp,
      fromMe,
      messageId,
      pushName,
      message: { imageMessage: im }
    })
  }

  addReaction(target, emoji, { participant, timestamp, fromMe = false, messageId, pushName } = {}) {
    if (typeof emoji !== 'string' || !emoji) throw new Error('emoji must be a non-empty string')
    assertString(participant, 'participant')
    assertTimestamp(timestamp)

    const info = typeof target === 'string' ? this.byId.get(target) : target
    if (!info || !info.key?.id) throw new Error('reaction target not in builder')

    this.reactions.push({
      participant,
      timestamp: Number(timestamp),
      fromMe: !!fromMe,
      messageId: messageId || newId(),
      pushName,
      message: {
        reactionMessage: {
          key: {
            remoteJid: null,
            fromMe: !!info.key.fromMe,
            id: info.key.id,
            participant: info.participant
          },
          text: emoji,
          senderTimestampMs: Number(timestamp) * 1000
        }
      }
    })

    return decorateMessage(info, this)
  }

  build() {
    return [...this.messages]
  }

  materialize(groupJid) {
    return [...this.messages].reverse().map((m) => ({
      ...m,
      key: { ...m.key, remoteJid: groupJid }
    }))
  }

  async send(groupJid, targetJid) {
    assertString(groupJid, 'groupJid')
    assertString(targetJid, 'targetJid')

    const messages = this.materialize(groupJid)
    const created = await createBundleLocal(this.sock, groupJid, messages, this.reactions)
    const media = created.media

    const messageCount = Number(created.messageCount ?? messages.length)
    const reactionCount = Number(created.reactionCount ?? this.reactions.length)

    const oldestTs = Number(
      created.metadata.oldestMessageTimestamp ??
        created.metadata.oldestMessageTimestampInWindow ??
        Math.floor(Date.now() / 1000)
    )

    // Metadata shape used by WhatsApp group-history share (zapo / official clients).
    // alya-js WAProto encodes historyReceivers, oldestMessageTimestampInWindow,
    // messageCount, nonHistoryReceivers and oldestMessageTimestampInBundle.
    // `oldestMessageTimestamp` is kept for callers; the two proto-supported
    // aliases below carry the same value on the wire (no schema edits needed).
    const metadata = {
      historyReceivers: [targetJid],
      nonHistoryReceivers: [],
      messageCount,
      oldestMessageTimestamp: oldestTs,
      oldestMessageTimestampInWindow: oldestTs,
      oldestMessageTimestampInBundle: oldestTs
    }

    const bundleMessage = {
      messageHistoryBundle: {
        mimetype: 'application/protobuf',
        fileSha256: Buffer.from(media.fileSha256, 'base64'),
        mediaKey: Buffer.from(media.mediaKey, 'base64'),
        fileEncSha256: Buffer.from(media.fileEncSha256, 'base64'),
        directPath: media.directPath,
        mediaKeyTimestamp: media.mediaKeyTimestamp,
        messageHistoryMetadata: metadata
      },
      messageContextInfo: { messageSecret: crypto.randomBytes(32) }
    }

    const plaintext = Buffer.from(proto.Message.encode(bundleMessage).finish())

    const meta = await this.sock.groupMetadata(groupJid)
    const participantIds = (meta.participants || []).map((p) => p.id).filter(Boolean)
    let devices = []
    try {
      devices = await this.sock.getUSyncDevices(participantIds, false, false)
    } catch {}
    const deviceJids = [...new Set((devices || []).map((d) => d.jid).filter(Boolean))]
    if (!deviceJids.length) deviceJids.push(targetJid, targetJid + ':16')

    const skdmTargets = [targetJid]
    try {
      if (typeof this.sock.assertSessions === 'function') await this.sock.assertSessions(skdmTargets)
    } catch {}

    const meLid = this.sock.authState?.creds?.me?.lid
    const meId = this.sock.authState?.creds?.me?.id
    const senderIdentity = meta.addressingMode === 'lid' && meLid ? meLid : meId

    const padLen = 1 + crypto.randomInt(15)
    const padded = Buffer.concat([plaintext, Buffer.alloc(padLen, padLen)])

    const { ciphertext, senderKeyDistributionMessage } =
      await this.sock.signalRepository.encryptGroupMessage({
        group: groupJid,
        data: padded,
        meId: senderIdentity
      })

    const senderKeyMsg = {
      senderKeyDistributionMessage: {
        groupId: groupJid,
        axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
      }
    }

    let toNodes = []
    let needDeviceIdentity = false
    if (typeof this.sock.createParticipantNodes === 'function') {
      const built = await this.sock.createParticipantNodes(skdmTargets, senderKeyMsg, {
        mediatype: 'group_history'
      })
      toNodes = [...(built?.nodes || [])]
      needDeviceIdentity = !!built?.shouldIncludeDeviceIdentity
    } else {
      const skdmBytes = Buffer.from(proto.Message.encode(senderKeyMsg).finish())
      for (const jid of skdmTargets) {
        const e = await this.sock.signalRepository.encryptMessage({ jid, data: skdmBytes })
        if (!e?.ciphertext) continue
        if (e.type === 'pkmsg') needDeviceIdentity = true
        toNodes.push({
          tag: 'to',
          attrs: { jid },
          content: [
            {
              tag: 'enc',
              attrs: { v: '2', type: e.type, mediatype: 'group_history' },
              content: e.ciphertext
            }
          ]
        })
      }
    }
    if (!toNodes.length) throw new Error('no target device could be encrypted')

    const phash = computePhashV2(deviceJids)
    const id = '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase()

    const stanza = {
      tag: 'message',
      attrs: {
        id,
        to: groupJid,
        type: 'media',
        addressing_mode: meta.addressingMode || 'lid',
        phash
      },
      content: [
        { tag: 'participants', attrs: {}, content: toNodes },
        {
          tag: 'enc',
          attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' },
          content: ciphertext
        }
      ]
    }

    if (needDeviceIdentity) {
      try {
        stanza.content.push({
          tag: 'device-identity',
          attrs: {},
          content: encodeSignedDeviceIdentity(this.sock.authState.creds.account, true)
        })
      } catch {}
    }

    await this.sock.sendNode(stanza)

    return {
      id,
      group: groupJid,
      target: targetJid,
      messages: messageCount,
      reactions: reactionCount,
      media,
      metadata,
      local: true
    }
  }

  // ── optional direct-send helpers (safe wrapper, not in the original API) ──

  async sendText(jid, text, options = {}) {
    assertString(jid, 'jid')
    if (typeof text !== 'string') throw new Error('text must be a string')
    return relaySafeContent(this.sock, jid, { conversation: text }, options)
  }

  async sendImage(jid, source, options = {}) {
    assertString(jid, 'jid')
    const buffer = await loadImageBuffer(source)
    const prepared = await prepareWAMessageMedia(
      { image: buffer },
      { upload: this.sock.waUploadToServer, logger: this.sock.logger ?? undefined }
    )
    if (!prepared?.imageMessage) throw new Error('prepareWAMessageMedia failed')
    return relaySafeContent(
      this.sock,
      jid,
      { imageMessage: prepared.imageMessage, ...options.message },
      options
    )
  }
}
