// One WhatsApp "arm": its own socket, its own session, its own failures.
// Two WhatsApp libraries side by side: 6.7.24 for every arm, 7 (full LID support) only for the arms
// listed in BAILEYS7_ARMS – so a number can move to 7 without touching the others.
const baileys = require('@whiskeysockets/baileys');
let baileys7 = null;
try {
  baileys7 = require('baileys');
} catch {
  baileys7 = null;
}
const B7_ARMS = new Set(
  String(process.env.BAILEYS7_ARMS ?? 'c453d363-7717-410b-98f8-f10e6896cfcf')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const libFor = (armId) => (baileys7 && B7_ARMS.has(armId) ? baileys7 : baileys);
const { db, log, waLogger, SESSION_SECRET } = require('./config');
const { useDbAuthState } = require('./authState');
const { jidUser, formatPhone, fetchAll } = require('./util');

const makeWASocket = baileys.default || baileys.makeWASocket;
// incoming messages older than this are confirmed without decrypting (see skipIncoming)
const STALE_SEC = 15 * 60;

// Who-has-which-devices cache. Baileys' default forgets it after 5 minutes, so every
// distribution re-asked WhatsApp about hundreds of members per group (slow, and it stalls sends).
// One hour, not 12: a member who adds a device (new phone, WhatsApp Web) is not in a stale list, never
// gets our key, and sees "waiting for this message" until the entry expires. A retry from a member also
// drops that member's entry right away (forgetDevices).
function longCache(ttlMs = 60 * 60 * 1000) {
  const m = new Map();
  const live = (k) => {
    const e = m.get(k);
    if (!e) return undefined;
    if (e.exp < Date.now()) {
      m.delete(k);
      return undefined;
    }
    return e.v;
  };
  // expired entries were only dropped when read again, so the cache grew for as long as the engine ran
  // at most once a minute: scanning the whole cache on every write (it is written thousands of times a
  // minute in big groups) blocked the engine for over a minute and dropped every WhatsApp connection
  let lastSweep = 0;
  const sweep = () => {
    if (m.size < 20_000 || Date.now() - lastSweep < 60_000) return;
    lastSweep = Date.now();
    const now = Date.now();
    for (const [k, e] of m) if (e.exp < now) m.delete(k);
    while (m.size > 50_000) m.delete(m.keys().next().value);
  };
  return {
    get: (k) => live(k),
    set: (k, v) => (sweep(), m.set(k, { v, exp: Date.now() + ttlMs }), true),
    mget: (ks) => Object.fromEntries(ks.map((k) => [k, live(k)]).filter(([, v]) => v !== undefined)),
    // Baileys 7 passes { key, value }, 6.x / node-cache style { key, val }
    mset: (list) => (sweep(), list.forEach(({ key, val, value }) => m.set(key, { v: value !== undefined ? value : val, exp: Date.now() + ttlMs })), true),
    del: (k) => (Array.isArray(k) ? k.forEach((x) => m.delete(x)) : m.delete(k), true),
    take: (k) => {
      const v = live(k);
      m.delete(k);
      return v;
    },
    has: (k) => live(k) !== undefined,
    keys: () => [...m.keys()],
    flushAll: () => m.clear(),
  };
}
const { DisconnectReason, Browsers, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys;

// The WhatsApp Web client version we announce. WhatsApp rejects old versions with 405, and the
// version Baileys recommends can lag behind, so ask web.whatsapp.com first and refresh often.
const { fetchLatestWaWebVersion } = baileys;
const VERSION_TTL = 30 * 60_000;
let cachedVersion = null;
let cachedAt = 0;
const withTimeout = (p) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('version lookup timeout')), 8000))]);
async function waVersion() {
  if (process.env.WA_VERSION) return process.env.WA_VERSION.split('.').map(Number);
  if (cachedVersion && Date.now() - cachedAt < VERSION_TTL) return cachedVersion;
  let version;
  try {
    const r = await withTimeout(fetchLatestWaWebVersion({}));
    if (r?.isLatest) version = r.version;
  } catch {}
  if (!version) {
    try {
      const r = await withTimeout(fetchLatestBaileysVersion());
      version = r?.version;
    } catch {}
  }
  if (version) {
    cachedVersion = version;
    cachedAt = Date.now();
    log.info({ version: version.join('.') }, 'whatsapp web version');
  }
  return cachedVersion || undefined;
}
// 405 = WhatsApp refused our client version – look it up again on the next try
function forgetWaVersion() {
  cachedAt = 0;
}

// Set by the engine: which groups matter to which station (see help.js `relevance`).
let relevance = null;

class Arm {
  static setRelevance(r) {
    relevance = r;
  }

  // Is this group one the station works with? Unknown (config not loaded yet) counts as yes.
  groupMatters(jid, { needTarget = false } = {}) {
    if (!relevance?.sourcesReady || (needTarget && !relevance.targetsReady)) return true;
    return relevance.isSource(this.stationId, jid) || (needTarget && relevance.isTarget(this.stationId, jid));
  }

  // Incoming message node from a group that is not a source group: nothing in it is ever used
  // (only source groups are read), so don't decrypt it – confirm it so WhatsApp doesn't send it again.
  // Saves the decryption work and the keys/caches it fills for hundreds of busy groups.
  skipIncoming(node) {
    const a = node?.attrs || {};
    const from = a.from || '';
    if (!a.id) return false;
    if (from === 'status@broadcast' || from.endsWith('@newsletter')) return true;
    // Old messages replayed after a reconnect: rides and "עזרה" older than 10 minutes are ignored anyway
    // (quote.js / help.js), so don't decrypt them. On 14 Oct two arms got ~1,000 undecryptable old
    // messages on every reconnect; decrypting them froze the engine ~45s, every arm dropped (408), and
    // the next reconnect brought the same backlog again. Key-sharing from the arm's own phone ('peer') still goes through.
    const t = Number(a.t || 0);
    if (t && a.category !== 'peer' && Date.now() / 1000 - t > STALE_SEC) return true;
    if (!from.endsWith('@g.us')) {
      // Private chats are never used (only source groups are read). A number that was away for hours can
      // get hundreds of private messages it cannot decrypt; Baileys then answers each one with new keys and
      // retry requests, which kept the whole engine busy and dropped every arm (11 Oct, arm 050-4107826).
      // Messages from the arm's own phone (its other devices, key sharing) always go through.
      if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return false;
      if (a.category === 'peer') return false;
      const f = from.replace(/:\d+(?=@)/, '');
      if (this.ownJids().includes(f)) return false;
      // ...except a member's device setting up a NEW session with us ('pkmsg'): that session is the one our
      // group key is sent through, and skipping it means that member can't read our next ride. Budgeted
      // (60 a minute per arm), so a big backlog can't freeze the engine again.
      if (this.hasNewSession(node) && this.privateBudget()) {
        this.count('sessionsLearned');
        this.markLearnOnly(a.id);
        return false;
      }
      return true;
    }
    if (this.groupMatters(from)) return false;
    // A member's device that (re)built its encryption session with us sends it inside a group message
    // ('pkmsg'). Skipping that node left us on the old session, which the member's device no longer has –
    // so it could not decrypt our next ride ("waiting for this message"). These nodes are rare: decrypt them.
    if (this.hasNewSession(node) && this.privateBudget(300)) {
      this.count('sessionsLearned');
      // decrypted only to learn the session – its content must not trigger anything (the group is not used)
      this.markLearnOnly(a.id);
      return false;
    }
    // messages the arm's own number writes (from its phone) still go through
    const p = String(a.participant || '').replace(/:\d+(?=@)/, '');
    if (p && this.ownJids().includes(p)) return false;
    return true;
  }

  hasNewSession(node) {
    return !!(node?.content || []).some?.((c) => c?.tag === 'enc' && c.attrs?.type === 'pkmsg');
  }

  markLearnOnly(id) {
    this.learnOnly = this.learnOnly || new Set();
    this.learnOnly.add(id);
    if (this.learnOnly.size > 2000) this.learnOnly.delete(this.learnOnly.values().next().value);
  }

  // at most `max` new-session decrypts a minute per arm (private 60, groups 300), so a burst of them
  // (e.g. a freshly linked number in hundreds of groups) can never freeze the engine
  privateBudget(max = 60) {
    const now = Date.now();
    if (!this.pkWindow || now - this.pkWindow.at > 60_000) this.pkWindow = { at: now, n: 0 };
    if (this.pkWindow.n >= max) return false;
    this.pkWindow.n += 1;
    return true;
  }

  confirmSkipped(sock, node) {
    const a = node.attrs;
    const receipt = { tag: 'receipt', attrs: { id: a.id, to: a.from } };
    if (a.participant) receipt.attrs.participant = a.participant;
    const ack = { tag: 'ack', attrs: { id: a.id, to: a.from, class: 'message' } };
    if (a.participant) ack.attrs.participant = a.participant;
    if (a.recipient) ack.attrs.recipient = a.recipient;
    if (a.type) ack.attrs.type = a.type;
    Promise.resolve(sock.sendNode?.(receipt))
      .then(() => sock.sendNode?.(ack))
      .catch(() => {});
    this.skipped = (this.skipped || 0) + 1;
  }

  // ── delivery monitoring: counters for the current minute, saved by the engine (arm_delivery_stats) ──
  count(name, n = 1) {
    this.dlv = this.dlv || {};
    this.dlv[name] = (this.dlv[name] || 0) + n;
  }

  /** Returns and resets this minute's delivery counters (null when nothing happened). */
  takeDelivery() {
    const d = this.dlv;
    this.dlv = {};
    if (!d || !Object.values(d).some(Boolean)) return null;
    if (this.failingDevices?.size) d.failingDevices = this.failingDevices.size;
    this.failingDevices = new Set();
    return d;
  }

  constructor(row, onMessage) {
    this.id = row.id;
    this.name = row.name;
    this.stationId = row.station_id;
    this.onMessage = onMessage;
    this.sock = null;
    this.auth = null;
    this.online = false;
    this.stopped = true;
    this.retry = 0;
    this.reconnectTimer = null;
    this.nextSendAt = 0;
    this.busy = false;
    this.sentIds = new Set(); // ids of messages the bot itself sent (never treat as commands)
  }

  // diagnostics: one summary line per minute of everything the arm receives
  stat(type, messages) {
    const st = (this.stats = this.stats || { events: 0, byType: {}, groups: 0, dms: 0, stub: 0, text: 0, samples: [] });
    st.events += 1;
    st.byType[type] = (st.byType[type] || 0) + messages.length;
    for (const m of messages) {
      const jid = m.key?.remoteJid || '';
      if (jid.endsWith('@g.us')) st.groups += 1;
      else st.dms += 1;
      if (!m.message) st.stub += 1;
      else {
        st.text += 1;
        if (st.samples.length < 3) st.samples.push(Object.keys(m.message).join(','));
      }
    }
    if (!this.statTimer) {
      this.statTimer = setTimeout(() => {
        log.info({ arm: this.name, ...this.stats }, 'received in the last minute');
        this.stats = null;
        this.statTimer = null;
      }, 60_000);
    }
  }

  // diagnostics: count undecryptable messages, log anything that looks like a help request
  trace(m, type) {
    const jid = m.key?.remoteJid || '';
    if (!m.message && m.messageStubType) {
      this.undecrypted = (this.undecrypted || 0) + 1;
      this.count('undecryptedIn');
      if (this.undecrypted <= 2) {
        log.info(
          { arm: this.name, group: jid.endsWith('@g.us'), stub: m.messageStubType, params: m.messageStubParameters, sender: m.key?.participant },
          'undecryptable message sample',
        );
      }
      if (!this.undecryptedTimer) {
        this.undecryptedTimer = setTimeout(() => {
          log.warn({ arm: this.name, count: this.undecrypted }, 'messages that could not be decrypted (last minute)');
          this.undecrypted = 0;
          this.undecryptedTimer = null;
        }, 60_000);
      }
      return;
    }
    const msg = m.message?.ephemeralMessage?.message || m.message || {};
    const text = msg.conversation || msg.extendedTextMessage?.text || '';
    const quoted = !!msg.extendedTextMessage?.contextInfo?.quotedMessage;
    if (quoted && /עזרה|הפצה|לפרסם|ביטול|בטל|נמכר|^\s*נ+\s*$/.test(text)) {
      // lagSec = how long after it was written the arm got it
      const lagSec = m.messageTimestamp ? Math.round(Date.now() / 1000 - Number(m.messageTimestamp)) : null;
      log.info(
        { arm: this.name, type, group: jid.endsWith('@g.us'), fromMe: !!m.key?.fromMe, quoted, text: text.slice(0, 40), sender: m.key?.participant, lagSec },
        'incoming candidate',
      );
    }
  }

  // Re-send to one member who reported "couldn't decrypt" – what a normal WhatsApp client does.
  // Limits: only our own messages from the last 10 minutes, once per member device per message, at
  // most 2 tries by the member. Resends are handled in batches: one session refresh for the whole
  // batch, then one small message per device – fast enough to keep up with a distribution, without
  // the flood (>1,000/min) that made WhatsApp answer rate-overlimit.
  queueResend(sock, jid, id, participant, count) {
    if (!participant) return;
    this.failingDevices = this.failingDevices || new Set();
    this.failingDevices.add(participant);
    const m = this.sentStore?.get(id);
    if (!m || Date.now() - m.at > 10 * 60_000) return this.count('resendExpired');
    if (count > 2) return this.count('resendGaveUp');
    this.resendDone = this.resendDone || new Set();
    const k = `${id}|${participant}`;
    if (this.resendDone.has(k)) return;
    this.resendDone.add(k);
    if (this.resendDone.size > 20_000) this.resendDone.delete(this.resendDone.values().next().value);
    this.resendQueue = this.resendQueue || [];
    if (this.resendQueue.length >= Arm.RESEND_QUEUE_MAX) return this.count('resendDropped');
    this.resendQueue.push({ sock, jid, id, participant, count, message: m.message, at: Date.now() });
    if (!this.resendTimer && !this.resending) this.resendTimer = setTimeout(() => this.runResends(), Arm.RESEND_FIRST_MS);
  }

  // one worker at a time per arm; each round: up to RESEND_BATCH jobs, one assertSessions for all of
  // their devices, then the messages one after the other
  async runResends() {
    this.resendTimer = null;
    if (this.resending) return;
    const batch = (this.resendQueue || []).splice(0, Arm.RESEND_BATCH);
    if (!batch.length) return;
    this.resending = true;
    let pause = Arm.RESEND_GAP_MS;
    try {
      const live = batch.filter((j) => j.sock === this.sock && this.online && Date.now() - j.at < 10 * 60_000);
      this.count('resendExpired', batch.length - live.length);
      if (live.length) {
        const sock = live[0].sock;
        try {
          // new encryption sessions with exactly the devices that failed (one request for the batch)
          await sock.assertSessions([...new Set(live.map((j) => j.participant))], true);
          this.count('sessionsRepaired', live.length);
        } catch (e) {
          this.count('repairFailed', live.length);
        }
        for (const job of live) {
          try {
            await job.sock.relayMessage(job.jid, job.message, { messageId: job.id, participant: { jid: job.participant, count: job.count } });
            this.count('resent');
          } catch (e) {
            this.count('resendFailed');
            if (/rate-overlimit|429/.test(String(e?.message || e?.data || ''))) {
              // WhatsApp asks to slow down: put the rest back and wait a minute
              this.resendQueue.unshift(...live.slice(live.indexOf(job) + 1));
              this.count('resendRateLimited');
              pause = 60_000;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, Arm.RESEND_ITEM_MS));
        }
      }
    } finally {
      this.resending = false;
    }
    if (this.resendQueue.length && !this.resendTimer) this.resendTimer = setTimeout(() => this.runResends(), pause);
  }

  /** Remove one member device from the group's "already has our key" list. */
  async forgetDeviceKey(groupJid, deviceJid) {
    if (!this.signalKeys || !groupJid || !deviceJid) return;
    const user = (j) => String(j || '').split('@')[0].split(':')[0];
    const dev = (j) => String(j || '').split('@')[0].split(':')[1] || '0';
    const mem = (await this.signalKeys.get('sender-key-memory', [groupJid]))?.[groupJid];
    if (!mem || typeof mem !== 'object') return;
    const next = { ...mem };
    let removed = 0;
    for (const k of Object.keys(next)) {
      if (user(k) === user(deviceJid) && dev(k) === dev(deviceJid)) {
        delete next[k];
        removed += 1;
      }
    }
    // the exact device wasn't listed (new device): drop every device of that member, they all get the key
    if (!removed) for (const k of Object.keys(next)) if (user(k) === user(deviceJid)) delete next[k];
    await this.signalKeys.set({ 'sender-key-memory': { [groupJid]: next } });
  }

  /** Forget the cached device list of a member, so the next send asks WhatsApp again. */
  forgetDevices(deviceJid) {
    const user = String(deviceJid || '').split('@')[0].split(':')[0];
    if (!user || !this.devCache) return;
    this.devCache.del([user, String(deviceJid).replace(/:\d+(?=@)/, '')]);
  }

  rememberSent(id) {
    if (!id) return;
    this.sentIds.add(id);
    if (this.sentIds.size > 2000) this.sentIds.delete(this.sentIds.values().next().value);
  }

  isOwnSent(id) {
    return this.sentIds.has(id);
  }

  /** The arm's own WhatsApp identities (phone JID and LID), without device suffix. */
  ownJids() {
    const norm = (j) => (j ? String(j).replace(/:\d+(?=@)/, '') : null);
    return [this.sock?.user?.id, this.sock?.user?.lid, this.creds?.me?.id, this.creds?.me?.lid, this.learnedLid]
      .map(norm)
      .filter(Boolean);
  }

  async update(fields) {
    const { error } = await db.from('arms').update(fields).eq('id', this.id);
    if (error) log.error({ arm: this.name, err: error.message }, 'arm update failed');
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    try {
      await this.connect();
    } catch (e) {
      log.error({ arm: this.name, err: e.message }, 'arm start failed');
      await this.update({ status: 'error', last_error: e.message });
      this.stopped = true; // so the scheduled retry really starts again
      this.scheduleReconnect();
    }
  }

  async connect() {
    const { state, saveCreds, flush, clear } = await useDbAuthState(this.id, SESSION_SECRET);
    this.auth = { flush, clear };
    this.creds = state.creds;
    this.wasLinked = !!state.creds?.me; // false = a QR scan is about to link a new number

    const lib = libFor(this.id);
    this.libVersion = lib === baileys ? '6' : '7';
    const mk = lib.default || lib.makeWASocket;
    const sock = mk({
      version: await waVersion(),
      auth: { creds: state.creds, keys: (this.signalKeys = lib.makeCacheableSignalKeyStore(state.keys, waLogger)) },
      logger: waLogger,
      browser: lib.Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      // We never need old chat history. Waiting for it (and the app-state sync after it)
      // can leave Baileys buffering every new message forever, so skip it entirely.
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
      // answer group-metadata lookups from memory instead of asking WhatsApp every time
      // Only complete details: WhatsApp sometimes returns a group without its member list. Sending with an
      // empty list hands our encryption key to nobody (and may use the wrong addressing), so every member
      // sees "waiting for this message". Incomplete → Baileys asks WhatsApp for the full details itself.
      cachedGroupMetadata: async (jid) => {
        const m = this.groupMeta?.get(jid);
        return m?.participants?.length && m.subject ? m : undefined;
      },
      userDevicesCache: (this.devCache = this.devCache || longCache()),
      // a private chat member who couldn't decrypt asks again; Baileys re-sends only if it gets the message
      getMessage: async (key) => this.sentStore?.get(key?.id)?.message,
    });
    this.sock = sock;

    // "Retry" receipts (a member couldn't decrypt one of our messages) are handled by Baileys in the
    // same one-at-a-time queue as incoming messages, and each one waits on network calls. During a
    // distribution hundreds arrive, so an operator's "נ" waited ~20s behind them. While this arm is
    // sending, park retry receipts and hand them to Baileys once the sending pauses.
    const baileysReceipt = sock.ws.listeners('CB:receipt');
    if (baileysReceipt.length) {
      sock.ws.removeAllListeners('CB:receipt');
      const pass = (node) => {
        for (const fn of baileysReceipt) {
          try {
            fn(node);
          } catch (e) {
            log.warn({ arm: this.name, err: e.message }, 'receipt handler failed');
          }
        }
      };
      // Group "retry" receipts: after a distribution they arrive by the thousand, and Baileys handles each
      // one (with network calls) in the same queue as incoming messages – "עזרה"/"נ" then waited minutes.
      // Baileys can't re-send the message anyway (we keep no copies), so handle them here instantly:
      // acknowledge, and mark the group so the next message hands the encryption key to everyone again.
      sock.ws.on('CB:receipt', (node) => {
        const a = node?.attrs || {};
        if (a.type === 'retry' && String(a.from || '').endsWith('@g.us')) {
          const ack = { tag: 'ack', attrs: { id: a.id, to: a.from, class: 'receipt', type: 'retry' } };
          if (a.participant) ack.attrs.participant = a.participant;
          if (a.recipient) ack.attrs.recipient = a.recipient;
          Promise.resolve(sock.sendNode?.(ack)).catch(() => {});
          this.count('retryReceipts');
          // Only the device that failed gets our group key again (with the next message). Resetting the
          // whole group re-sent the key to every member each minute – and every member device with an
          // outdated session failed again, which kept the "waiting for this message" cycle going.
          this.forgetDeviceKey(a.from, a.participant).catch(() => {});
          // its device list may have changed (new phone, WhatsApp re-installed, new linked device)
          this.forgetDevices(a.participant);
          // the member couldn't read one of our rides: send it again to that member only
          // (what a normal WhatsApp client does), in a separate slow queue so reading is never delayed
          const retryNode = (node.content || []).find?.((c) => c?.tag === 'retry');
          this.queueResend(sock, a.from, a.id, a.participant, Number(retryNode?.attrs?.count) || 1);
          return;
        }
        pass(node);
      });
    } else {
      log.warn({ arm: this.name }, 'could not find Baileys receipt handler – retry receipts handled by Baileys');
    }
    const baileysMessage = sock.ws.listeners('CB:message');
    if (baileysMessage.length) {
      sock.ws.removeAllListeners('CB:message');
      sock.ws.on('CB:message', (node) => {
        if (this.skipIncoming(node)) return this.confirmSkipped(sock, node);
        for (const fn of baileysMessage) {
          try {
            fn(node);
          } catch (e) {
            log.warn({ arm: this.name, err: e.message }, 'message handler failed');
          }
        }
      });
    } else {
      log.warn({ arm: this.name }, 'could not find Baileys message handler – all groups are decrypted');
    }
    log.info({ arm: this.name }, 'connecting');
    // A socket that neither opens nor closes would leave the arm stuck on "connecting" forever
    clearTimeout(this.connectGuard);
    const connectStart = Date.now();
    this.connectGuard = setTimeout(() => {
      // showing a QR is not "stuck": WhatsApp keeps renewing it until it is scanned or expires by itself
      if (this.sock !== sock || this.online || (this.lastQrAt || 0) > connectStart) return;
      log.warn({ arm: this.name }, 'still not connected after 90s – retrying');
      try {
        sock.end(new Error('connect stuck'));
      } catch {}
      // if the socket doesn't report the close, restart it ourselves
      setTimeout(() => {
        if (this.sock !== sock || this.online) return;
        this.sock = null;
        this.stopped = true;
        this.scheduleReconnect();
      }, 10_000);
    }, 90_000);
    await this.update({ status: 'connecting' });

    sock.ev.on('creds.update', saveCreds);

    // Baileys 6.7.24: once its event buffer is switched on during message processing,
    // nothing switches it off again, so new messages are never emitted. Release it ourselves.
    clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => {
      if (this.sock !== sock) return clearInterval(this.flushTimer);
      try {
        if (sock.ev.isBuffering?.()) sock.ev.flush();
      } catch {}
    }, 100);

    // WhatsApp can accept a message on the socket and reject it afterwards – log those
    sock.ev.on('messages.update', (updates) => {
      for (const u of updates || []) {
        if (u.update?.status === 0 && this.sentIds?.has?.(u.key?.id)) {
          log.warn({ arm: this.name, id: u.key?.id, jid: u.key?.remoteJid, err: u.update?.messageStubParameters }, 'WhatsApp rejected a sent message');
        }
      }
    });


    // diagnostics: raw message nodes reaching the socket vs. events emitted
    this.raw = 0;
    this.upserts = 0;
    this.gotMessage = false;
    this.lastRawAt = Date.now();
    // diagnostics: "retry" receipts = members asking us to re-send a message they couldn't decrypt.
    // Baileys handles them in the same queue as incoming messages, so many of them delay reading.
    this.retryReceipts = 0;
    sock.ws.on('CB:receipt', (node) => {
      if (node?.attrs?.type === 'retry') this.retryReceipts += 1;
    });
    sock.ws.on('CB:message', () => {
      this.raw += 1;
      this.gotMessage = true;
      this.lastRawAt = Date.now();
    });
    // Messages that piled up while the arm was away arrive in batches, and WhatsApp sends the next
    // batch only when asked. Baileys asks once, so after ~100 messages delivery stopped and new
    // messages (like "עזרה") waited behind the backlog. Keep asking until WhatsApp says it's done.
    this.offlineDone = false;
    clearInterval(this.batchPump);
    const askBatch = () =>
      Promise.resolve(sock.sendNode?.({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })).catch(() => {});
    sock.ws.on('CB:ib,,offline_preview', () => {
      this.offlineDone = false;
      clearInterval(this.batchPump);
      this.batchPump = setInterval(() => {
        if (this.sock !== sock || this.offlineDone) return clearInterval(this.batchPump);
        askBatch();
      }, 1500);
    });
    sock.ws.on('CB:ib,,offline', () => {
      this.offlineDone = true;
      clearInterval(this.batchPump);
      log.info({ arm: this.name }, 'caught up with messages from while offline – now live');
      if (sock.user?.id) this.markOnline(sock, 'caught up').catch(() => {});
    });

    // Watchdog: in 90 busy groups silence means WhatsApp stopped delivering to this socket
    // (it happens after reconnects). Reconnecting makes it deliver again.
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.sock !== sock) return clearInterval(this.watchdog);
      if (!this.online) {
        // logged in and receiving, but Baileys never said 'open'
        if (sock.user?.id && this.gotMessage && Date.now() - this.lastRawAt < 60_000) this.markOnline(sock, 'messages flowing').catch(() => {});
        return;
      }
      const quiet = Date.now() - Math.max(this.lastRawAt || 0, this.onlineAt || 0);
      if (quiet > 150_000 && !this.pinging) {
        // quiet groups are normal – only reconnect if WhatsApp doesn't answer a ping
        this.pinging = true;
        this.lastRawAt = Date.now();
        Promise.race([
          sock.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p', id: sock.generateMessageTag() }, content: [{ tag: 'ping', attrs: {} }] }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 20_000)),
        ])
          .then(() => log.info({ arm: this.name, quietSec: Math.round(quiet / 1000) }, 'quiet but connection alive'))
          .catch((e) => {
            if (this.sock !== sock) return;
            log.warn({ arm: this.name, err: e.message }, 'no answer from WhatsApp – reconnecting');
            try {
              sock.end(new Error('incoming stalled'));
            } catch {}
          })
          .finally(() => (this.pinging = false));
      }
    }, 30_000);
    if (!this.rawTimer) {
      this.rawTimer = setInterval(() => {
        if (this.raw || this.upserts) log.info({ arm: this.name, rawMessages: this.raw, upsertEvents: this.upserts, retryReceipts: this.retryReceipts || 0, resent: this.resent || 0, resendFailed: this.resendFailed || 0, resendQueue: this.resendQueue?.length || 0, skippedUnread: this.skipped || 0 }, 'socket traffic (last minute)');
        this.retryReceipts = 0;
        this.skipped = 0;
        this.resent = 0;
        this.resendFailed = 0;
        this.raw = 0;
        this.upserts = 0;
      }, 60_000);
    }

    sock.ev.on('connection.update', (u) => {
      this.onConnectionUpdate(sock, u).catch((e) =>
        log.error({ arm: this.name, err: e.message }, 'connection.update handler failed'),
      );
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      this.upserts += 1;
      this.stat(type, messages);
      if (type !== 'notify' && type !== 'append') return;
      for (const m of messages) {
        this.trace(m, type);
        this.clearStuck(sock, m, type);
        // learn our own LID from our own group messages
        if (m.key?.fromMe && m.key?.participant?.endsWith('@lid')) this.learnedLid = m.key.participant.replace(/:\d+(?=@)/, '');
        if (this.learnOnly?.delete(m.key?.id)) continue;
        this.onMessage(this, m, type).catch((e) =>
          log.error({ arm: this.name, err: e.message }, 'message handler failed'),
        );
      }
    });

    // group changes arrive in bursts – refresh the list at most once every 2 minutes
    // members joining/leaving: update the kept member list at once. A new member missing from the list
    // never received our group key and saw "waiting for this message" until the next full sync.
    sock.ev.on('group-participants.update', (u) => this.applyParticipants(u));
    sock.ev.on('groups.upsert', () => this.scheduleGroupSync());
    sock.ev.on('groups.update', () => this.scheduleGroupSync());
  }

  // A message we can't decrypt is redelivered by WhatsApp again and again (every minute), and the
  // messages queued behind it — including new "עזרה" requests — never arrive. After it has come back
  // once, confirm it as delivered so WhatsApp moves on (its content is lost either way).
  clearStuck(sock, m, type) {
    if (m.message || m.messageStubType !== 2 || !m.key?.id) return;
    this.stuckSeen = this.stuckSeen || new Map();
    const n = (this.stuckSeen.get(m.key.id) || 0) + 1;
    this.stuckSeen.set(m.key.id, n);
    if (this.stuckSeen.size > 5000) this.stuckSeen.delete(this.stuckSeen.keys().next().value);
    if (n < 2 && type !== 'append') return; // offline backlog: confirm right away, WhatsApp waits for it
    this.clearedStuck = (this.clearedStuck || 0) + 1;
    if (typeof sock.sendReceipt !== 'function') {
      if (!this.noReceiptWarned) log.warn({ arm: this.name }, 'sendReceipt not available');
      this.noReceiptWarned = true;
      return;
    }
    sock.sendReceipt(m.key.remoteJid, m.key.participant, [m.key.id], undefined).catch((e) =>
      log.warn({ arm: this.name, err: e?.message }, 'confirm stuck message failed'),
    );
    if (this.clearedStuck % 20 === 1) log.info({ arm: this.name, cleared: this.clearedStuck }, 'confirmed undecryptable messages so the queue moves on');
  }

  // Called on 'open', and as a fallback once messages are flowing: Baileys sometimes
  // never emits 'open' even though the socket is logged in and working.
  async markOnline(sock, why) {
    if (sock !== this.sock || this.online || this.markingOnline) return;
    this.markingOnline = true;
    try {
      this.online = true;
      this.retry = 0;
      this.onlineAt = Date.now();
      const phone = formatPhone(jidUser(sock.user?.id));
      log.info({ arm: this.name, phone, why }, 'arm online');
      db.from('arm_qr').delete().eq('arm_id', this.id).then(() => {}, () => {});
      await this.update({
        status: 'online',
        phone,
        last_connected_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
        last_error: null,
      });
      this.syncGroups().catch((e) => log.error({ arm: this.name, err: e.message }, 'group sync failed'));
    } finally {
      this.markingOnline = false;
    }
  }

  async onConnectionUpdate(sock, u) {
    if (sock !== this.sock) return; // stale socket

    if (u.qr) {
      this.lastQrAt = Date.now();
      if (this.pairPhone) {
        // link with a code instead of a QR: ask once per connection, keep showing the code (QR refreshes are ignored)
        if (!this.pairCodeAt) {
          this.pairCodeAt = Date.now();
          try {
            const code = await sock.requestPairingCode(this.pairPhone);
            const pretty = String(code || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase().replace(/^(.{4})(.{4})$/, '$1-$2');
            await db.from('arm_qr').upsert({ arm_id: this.id, qr: `PAIR:${pretty}`, updated_at: new Date().toISOString() });
            await this.update({ status: 'qr', last_error: null });
            log.info({ arm: this.name }, 'pairing code issued');
          } catch (e) {
            log.warn({ arm: this.name, err: e.message }, 'pairing code request failed');
            this.pairPhone = null;
            await this.update({ status: 'pending', last_error: 'לא התקבל קוד חיבור מוואטסאפ. בדוק את מספר הטלפון ונסה שוב, או חבר עם QR.' });
          }
        }
      } else {
        await db.from('arm_qr').upsert({ arm_id: this.id, qr: u.qr, updated_at: new Date().toISOString() });
        await this.update({ status: 'qr', last_error: null });
      }
    }

    if (u.connection === 'open') {
      log.info({ arm: this.name, baileys: this.libVersion }, 'arm connected');
      this.pairPhone = null;
      this.pairCodeAt = null;
      await this.markOnline(sock, 'open');
    }

    if (u.connection === 'close') {
      this.online = false;
      this.sock = null;
      if (this.stopped) return;
      await this.auth?.flush().catch(() => {});
      const code = u.lastDisconnect?.error?.output?.statusCode;
      // what WhatsApp actually said (e.g. "Stream Errored (unknown)" + the node's tag) – code 500 alone
      // is Baileys' catch-all, so without this the periodic reconnects cannot be told apart
      const err = u.lastDisconnect?.error;
      const node = err?.data && typeof err.data === 'object' ? err.data : null;
      const upMin = this.onlineAt ? Math.round((Date.now() - this.onlineAt) / 60_000) : null;
      log.warn(
        { arm: this.name, code, reason: String(err?.message || '').slice(0, 120), tag: node?.tag, attrs: node?.tag ? node.attrs : node || undefined, upMin },
        `arm connection closed (code ${code})`,
      );
      if (code === 405) forgetWaVersion();

      if (code === DisconnectReason.restartRequired) {
        // normal right after scanning the QR – a newly linked number starts with a slow warm-up
        if (!this.wasLinked) await this.update({ linked_at: new Date().toISOString() });
        this.stopped = true;
        return this.start();
      }
      if (code === DisconnectReason.loggedOut) {
        await this.auth?.clear();
        await db.from('arm_qr').delete().eq('arm_id', this.id);
        await this.update({ status: 'pending', last_error: 'החיבור נותק מהטלפון. לחץ "QR חדש" כדי לחבר שוב.' });
        this.stopped = true;
        return;
      }
      if (!this.creds?.me) {
        // QR expired without being scanned – wait for the user to ask for a new one
        await db.from('arm_qr').delete().eq('arm_id', this.id);
        const byCode = !!this.pairPhone;
        this.pairPhone = null;
        this.pairCodeAt = null;
        await this.update({ status: 'pending', last_error: byCode ? 'פג תוקף קוד החיבור. לחץ "חיבור עם קוד" כדי לקבל קוד חדש.' : 'פג תוקף ה-QR. לחץ "QR חדש".' });
        this.stopped = true;
        return;
      }
      // 403 = WhatsApp refused this number (blocked/banned). Reconnecting again and again only
      // makes it worse – stop and tell the manager. The session is kept (nothing is deleted).
      if (code === 403) {
        await this.update({ status: 'error', last_error: 'וואטסאפ חסם או הגביל את המספר הזה (קוד 403). בדוק בטלפון, ואז לחץ "התחבר".' });
        this.stopped = true;
        log.error({ arm: this.name }, 'WhatsApp refused the number (403) – not reconnecting');
        // tell the owner right away (index.js sends it on WhatsApp from another connected arm)
        Promise.resolve(this.onBlocked?.(this)).catch((e) => log.warn({ arm: this.name, err: e?.message }, 'block alert failed'));
        return;
      }
      // 440 = the same session was opened somewhere else. Retrying forever makes the two fight.
      if (code === DisconnectReason.connectionReplaced) {
        this.replaced = (this.replaced || []).filter((t) => Date.now() - t < 10 * 60_000).concat(Date.now());
        if (this.replaced.length >= 3) {
          await this.update({ status: 'error', last_error: 'החיבור נפתח במקום אחר (קוד 440) שוב ושוב. ודא שהמספר לא מחובר לשרת אחר, ואז לחץ "התחבר".' });
          this.stopped = true;
          log.error({ arm: this.name }, 'session replaced repeatedly (440) – not reconnecting');
          return;
        }
      }
      await this.update({ status: 'offline', last_error: `החיבור נפל (קוד ${code ?? 'לא ידוע'}), מתחבר מחדש` });
      this.stopped = true;
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(60_000, 2_000 * 2 ** this.retry);
    this.retry += 1;
    this.reconnectTimer = setTimeout(() => this.start(), delay);
  }

  applyParticipants({ id, participants, action } = {}) {
    const meta = this.groupMeta?.get(id);
    if (!meta || !Array.isArray(participants)) return;
    const ids = participants.map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean);
    const list = Array.isArray(meta.participants) ? meta.participants : [];
    if (action === 'add') {
      const have = new Set(list.map((p) => p.id));
      meta.participants = list.concat(ids.filter((p) => !have.has(p)).map((p) => ({ id: p, admin: null })));
    } else if (action === 'remove') {
      const gone = new Set(ids);
      meta.participants = list.filter((p) => !gone.has(p.id));
    } else return;
    this.count('memberChanges', ids.length);
  }

  scheduleGroupSync() {
    if (this.groupSyncTimer) return;
    const wait = Math.max(0, 10 * 60_000 - (Date.now() - (this.lastGroupSync || 0)));
    this.groupSyncTimer = setTimeout(() => {
      this.groupSyncTimer = null;
      this.syncGroups().catch((e) => log.warn({ arm: this.name, err: e.message }, 'group sync failed'));
    }, wait);
  }

  async syncGroups() {
    this.lastGroupSync = Date.now();
    if (!this.sock || !this.online) return;
    const all = await this.sock.groupFetchAllParticipating();
    // member lists are kept only for groups the station uses (source or in a distribution list);
    // for any other group WhatsApp is asked if it is ever needed (e.g. a one-off manual send)
    this.groupMeta = new Map(Object.entries(all).filter(([jid]) => this.groupMatters(jid, { needTarget: true })));
    const groups = Object.values(all);
    const now = new Date().toISOString();

    // WhatsApp sometimes returns a group without its details (name, members). Ask for those
    // groups one by one, and otherwise keep the name we already had instead of showing a number.
    // Ask for the details one by one only for groups we have no name for at all, a few at a time and
    // not more than every half hour per group – asking for many in a row trips WhatsApp's rate limit.
    const nameKnown = (id) => {
      const v = this.savedGroups?.get(id);
      return v && !v.startsWith(id + '|');
    };
    this.metaTried = this.metaTried || new Map();
    const missing = groups.filter((g) => !g.subject && !nameKnown(g.id) && Date.now() - (this.metaTried.get(g.id) || 0) > 30 * 60_000);
    for (const g of missing.slice(0, 10)) {
      this.metaTried.set(g.id, Date.now());
      try {
        const meta = await Promise.race([this.sock.groupMetadata(g.id), new Promise((r) => setTimeout(() => r(null), 8000))]);
        if (meta?.subject) {
          Object.assign(g, meta);
          if (this.groupMatters(g.id, { needTarget: true })) this.groupMeta.set(g.id, meta);
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1500));
    }
    const stillMissing = groups.filter((g) => !g.subject).map((g) => g.id);
    const known = new Map();
    if (stillMissing.length) {
      const { data } = await fetchAll(() =>
        db.from('groups').select('wa_group_id,name,participants').eq('arm_id', this.id).in('wa_group_id', stillMissing).order('wa_group_id'),
      );
      for (const r of data || []) if (r.name && r.name !== r.wa_group_id) known.set(r.wa_group_id, r);
    }
    const rows = groups.map((g) => ({
      arm_id: this.id,
      wa_group_id: g.id,
      name: g.subject || known.get(g.id)?.name || g.id,
      participants: g.participants?.length || known.get(g.id)?.participants || null,
      updated_at: now,
    }));
    if (stillMissing.length) log.info({ arm: this.name, withoutDetails: stillMissing.length, keptName: known.size }, 'groups without details from WhatsApp');
    // Only write what changed (a full rewrite every couple of minutes was needless database load)
    if (!this.savedGroups) {
      const { data, error } = await fetchAll(() => db.from('groups').select('wa_group_id,name,participants').eq('arm_id', this.id).order('wa_group_id'));
      if (error) throw error;
      this.savedGroups = new Map((data || []).map((r) => [r.wa_group_id, `${r.name}|${r.participants}`]));
    }
    const changed = rows.filter((r) => this.savedGroups.get(r.wa_group_id) !== `${r.name}|${r.participants}`);
    for (let i = 0; i < changed.length; i += 500) {
      const { error } = await db.from('groups').upsert(changed.slice(i, i + 500), { onConflict: 'arm_id,wa_group_id' });
      if (error) {
        this.savedGroups = null;
        throw error;
      }
    }
    for (const r of changed) this.savedGroups.set(r.wa_group_id, `${r.name}|${r.participants}`);
    // remove groups the arm has left (only when WhatsApp returned a list at all)
    const current = new Set(rows.map((r) => r.wa_group_id));
    const gone = rows.length ? [...this.savedGroups.keys()].filter((id) => !current.has(id)) : [];
    for (let i = 0; i < gone.length; i += 100) {
      const { error } = await db.from('groups').delete().eq('arm_id', this.id).in('wa_group_id', gone.slice(i, i + 100));
      if (!error) gone.slice(i, i + 100).forEach((id) => this.savedGroups.delete(id));
    }
    if (changed.length || gone.length) log.info({ arm: this.name, changed: changed.length, removed: gone.length }, 'groups changed');
    log.info({ arm: this.name, groups: rows.length }, 'groups synced');
  }

  /**
   * React to a message with an emoji ('' removes the reaction).
   * In groups the sender may be addressed by hidden ID (LID) or by phone; WhatsApp only shows the
   * reaction when the key matches how the message was stored, so we send it for every known form.
   */
  async react(key, emoji) {
    if (!this.sock || !this.online || !key?.remoteJid || !key?.id) return false;
    // Only the key exactly as the message arrived. (A second copy addressed to the phone-number form of
    // the sender replaced the first one in LID groups, so no reaction showed at all.)
    const variants = [key];
    let ok = false;
    for (const k of variants) {
      const clean = { remoteJid: k.remoteJid, id: k.id, fromMe: !!k.fromMe, ...(k.participant ? { participant: k.participant } : {}) };
      try {
        // a reaction WhatsApp never answers must not hold up whoever is waiting for it (15 Oct: it froze the
        // completion notices for hours)
        let t;
        const sent = await Promise.race([
          this.sock.sendMessage(clean.remoteJid, { react: { text: emoji, key: clean } }),
          new Promise((_, rej) => {
            t = setTimeout(() => rej(new Error('reaction timed out')), 15_000);
          }),
        ]).finally(() => clearTimeout(t));
        this.rememberSent(sent?.key?.id);
        ok = true;
      } catch (e) {
        log.warn({ arm: this.name, err: e.message }, 'reaction failed');
      }
    }
    return ok;
  }

  // messageId: a fixed id per distribution target, so a retry of the same send is the same
  // WhatsApp message (recipients drop a repeated id) instead of a second copy of the ride.
  async send(jid, text, messageId) {
    if (!this.sock || !this.online) {
      // nothing was sent: the caller puts the group back in the queue (reconnects take a few seconds)
      const e = new Error('הזרוע לא מחוברת');
      e.notConnected = true;
      throw e;
    }
    const t0 = Date.now();
    let timer;
    this.lastSendAt = Date.now();
    const sent = await Promise.race([
      this.sock.sendMessage(jid, { text }, messageId ? { messageId } : undefined),
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          // the message may already be on its way – the caller must not send it again
          const e = new Error('לא התקבל אישור תוך 45 שניות – ייתכן שנשלחה');
          e.uncertain = true;
          rej(e);
        }, 45_000);
      }),
    ]).finally(() => clearTimeout(timer));
    this.rememberSent(sent?.key?.id);
    this.count('sent');
    if (sent?.key?.id && sent.message) {
      this.sentStore = this.sentStore || new Map();
      this.sentStore.set(sent.key.id, { message: sent.message, at: Date.now() });
      if (this.sentStore.size > 1500) this.sentStore.delete(this.sentStore.keys().next().value);
    }
    this.lastSendAt = Date.now();
    const ms = Date.now() - t0;
    if (ms > 8000) log.warn({ arm: this.name, jid, ms }, 'slow send');
    return sent;
  }

  // stop the socket but keep the session (can reconnect without QR)
  async stop() {
    this.stopped = true;
    this.online = false;
    clearTimeout(this.reconnectTimer);
    const s = this.sock;
    this.sock = null;
    try {
      s?.end(undefined);
    } catch {}
    await this.auth?.flush().catch(() => {});
  }

  // log out from WhatsApp, wipe session, and start fresh (new QR)
  // link this arm to a phone with an 8-character code typed in WhatsApp (instead of scanning a QR).
  // Starts a fresh login exactly like "QR חדש" (an existing link of this arm is replaced).
  async pairWithCode(phone) {
    const digits = String(phone || '').replace(/\D/g, '').replace(/^00/, '').replace(/^0/, '972');
    if (!/^972\d{8,9}$/.test(digits) && !/^\d{10,15}$/.test(digits)) throw new Error('מספר טלפון לא תקין');
    this.pairPhone = digits;
    this.pairCodeAt = null;
    await this.reset();
  }

  async reset() {
    const s = this.sock;
    this.stopped = true;
    this.sock = null;
    clearTimeout(this.reconnectTimer);
    try {
      if (s && this.online) await s.logout();
    } catch {}
    try {
      s?.end(undefined);
    } catch {}
    this.online = false;
    if (this.auth) await this.auth.clear();
    else await db.from('arm_auth').delete().eq('arm_id', this.id);
    this.retry = 0;
    await this.update({ status: 'pending', phone: null, last_error: null });
    await this.start();
  }

  // arm deleted from the system: log out of WhatsApp too
  async destroy() {
    const s = this.sock;
    this.stopped = true;
    this.sock = null;
    clearTimeout(this.reconnectTimer);
    try {
      if (s && this.online) await s.logout();
    } catch {}
    try {
      s?.end(undefined);
    } catch {}
    this.online = false;
  }
}

// resend tuning (tests shorten the timers)
Arm.RESEND_QUEUE_MAX = 3000;
Arm.RESEND_BATCH = 20;
Arm.RESEND_FIRST_MS = 1000;
Arm.RESEND_GAP_MS = 5000; // between batches → at most ~200 resends a minute per arm
Arm.RESEND_ITEM_MS = 100;

module.exports = { Arm, __longCache: longCache };
