const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')

const PLUGIN_ID = 'signalk-ble-tracker'
const VALID_STATES = new Set(['watched', 'paused'])
const NOTIF_STATES = ['none', 'normal', 'warn', 'alert', 'alarm', 'emergency']
const MAX_EVENTS = 50

const normMac = (m) => String(m || '').trim().toUpperCase()
const normHex = (h) => String(h || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase()
const slug = (s) =>
  String(s || 'device')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '') || 'device'

function toHex(val) {
  if (!val) return ''
  if (typeof val === 'string') return normHex(val)
  if (Buffer.isBuffer(val) || val instanceof Uint8Array || Array.isArray(val)) {
    return Buffer.from(val).toString('hex').toLowerCase()
  }
  return typeof val === 'object' ? Object.values(val).map(toHex).join('') : ''
}

function readJson(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body)
  return new Promise((res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try {
        res(raw ? JSON.parse(raw) : {})
      } catch (_) {
        res({})
      }
    })
    req.on('error', () => res({}))
  })
}

function sortDiscovered(list) {
  return list.sort((a, b) => {
    const ar = typeof a.rssi === 'number' ? a.rssi : -Infinity
    const br = typeof b.rssi === 'number' ? b.rssi : -Infinity
    if (br !== ar) return br - ar
    return (b.lastSeen || 0) - (a.lastSeen || 0)
  })
}

module.exports = function (app) {
  let unsubscribe = null
  let timer = null
  let opts = {}
  let roster = {}

  const dataDir =
    typeof app.getDataDirPath === 'function'
      ? app.getDataDirPath()
      : path.join(
          (app.config && app.config.configPath) ||
            path.join(require('os').homedir(), '.signalk'),
          'plugin-config-data',
          PLUGIN_ID
        )
  const storePath = path.join(dataDir, 'roster.json')
  const runtime = new Map()
  const liveSeen = new Map()
  const clearedAt = new Map()

  const loadRoster = () => {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
        roster = parsed && typeof parsed === 'object' ? parsed : {}
      }
    } catch (err) {
      if (typeof app.error === 'function') app.error(`Failed to load roster: ${err.message}`)
      roster = {}
    }
  }

  const saveRoster = () => {
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true })
      fs.writeFileSync(storePath, JSON.stringify(roster, null, 2))
    } catch (err) {
      if (typeof app.error === 'function') app.error(`Failed to save roster: ${err.message}`)
    }
  }

  function getPosition() {
    try {
      if (typeof app.getSelfPath !== 'function') return null
      const raw = app.getSelfPath('navigation.position')
      const val = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw
      if (val && typeof val.latitude === 'number' && typeof val.longitude === 'number') {
        return { latitude: val.latitude, longitude: val.longitude }
      }
    } catch (_) {}
    return null
  }

  function recordEvent(entry, eventName, posOverride, timeMs) {
    if (!Array.isArray(entry.events)) entry.events = []
    const record = {
      event: eventName,
      time: new Date(timeMs || Date.now()).toISOString(),
      position: posOverride !== undefined ? posOverride : getPosition()
    }
    entry.events = [...(entry.events || []).filter((x) => x.event !== record.event), record]
    if (entry.events.length > MAX_EVENTS) {
      entry.events = entry.events.slice(-MAX_EVENTS)
    }
    if (eventName === 'followed' && !entry.firstWatchedPosition && record.position) {
      entry.firstWatchedPosition = record.position
    }
    return record
  }

  const getRt = (e) => {
    if (!runtime.has(e.id)) {
      runtime.set(e.id, {
        lastSeen: 0,
        lastRssi: null,
        lastProvider: null,
        lastPosition: null,
        acquired: false,
        missing: false
      })
    }
    return runtime.get(e.id)
  }

  function findOverride(e) {
    const list = Array.isArray(opts.identifierOverrides) ? opts.identifierOverrides : []
    for (const item of list) {
      if (!item || !item.identifier) continue
      const raw = String(item.identifier).trim()
      if (e.mac && normMac(raw) === e.mac) return item
      if (e.payloadHex && normHex(raw) === e.payloadHex) return item
      if (normMac(raw) === normMac(e.id)) return item
    }
    return null
  }

  function effectiveConfig(e) {
    const ov = findOverride(e)
    const defTimeout = Number(opts.defaultTimeoutSec) > 0 ? Number(opts.defaultTimeoutSec) : 20
    const ovTimeout = ov && Number(ov.timeoutSec) > 0 ? Number(ov.timeoutSec) : null
    const entryTimeout = Number(e.timeoutSec) > 0 ? Number(e.timeoutSec) : null
    const notifState =
      ov && NOTIF_STATES.includes(ov.notificationState)
        ? ov.notificationState
        : NOTIF_STATES.includes(opts.notificationState)
          ? opts.notificationState
          : 'alert'
    return {
      timeoutSec: ovTimeout || entryTimeout || defTimeout,
      notificationState: notifState,
      onMissingCmd:
        (ov && String(ov.onMissingCmd || '').trim()) ||
        String(e.onMissingCmd || '').trim() ||
        String(opts.defaultOnMissingCmd || '').trim(),
      onReturnCmd:
        (ov && String(ov.onReturnCmd || '').trim()) ||
        String(e.onReturnCmd || '').trim() ||
        String(opts.defaultOnReturnCmd || '').trim()
    }
  }

  function runHook(cmd, e, ev) {
    const trimmed = String(cmd || '').trim()
    if (!trimmed) return
    execFile(trimmed, [ev, e.id, e.name || e.id, e.mac || ''], { timeout: 10000 }, (err) => {
      if (err && typeof app.error === 'function') {
        app.error(`Hook failed (${ev} for ${e.id}): ${err.message}`)
      }
    })
  }

  function notifPath(e) {
    const isMob = e.mobAlert !== false
    return isMob
      ? `notifications.mob.${slug(e.name || e.id)}`
      : `notifications.bleTracker.${slug(e.id)}`
  }

  function emitNotif(e, missing, pathOverride, posOverride) {
    const isMob = e.mobAlert !== false
    const cfg = effectiveConfig(e)
    const state = isMob ? 'emergency' : cfg.notificationState
    if (missing && !isMob && state === 'none') return
    const label = e.name || e.mac || e.id
    const rt = getRt(e)
    const pos = posOverride !== undefined ? posOverride : (missing ? (rt.lastPosition || getPosition()) : getPosition())
    const val = missing
      ? {
          state,
          method: state === 'normal' ? [] : ['visual', 'sound'],
          message: isMob ? `Man Overboard: ${label}` : `Signal lost: ${label}`
        }
      : {
          state: 'normal',
          method: [],
          message: `Signal acquired: ${label}`
        }
    if (pos) val.position = pos
    app.handleMessage(PLUGIN_ID, {
      context: `vessels.${app.selfId}`,
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [{ path: pathOverride || notifPath(e), value: val }]
        }
      ]
    })
  }

  function handleAdv(adv) {
    try {
      if (!adv || typeof adv !== 'object') return
      const now = Date.now()
      const mac = normMac(adv.mac)
      const rssi = typeof adv.rssi === 'number' ? adv.rssi : null
      const pid = adv.providerId || ''
      const mfgHex = toHex(adv.manufacturerData)
      const svcHex = toHex(adv.serviceData)

      if (mac) {
        const cleared = clearedAt.get(mac) || 0
        if (now > cleared) {
          clearedAt.delete(mac)
          const prev = liveSeen.get(mac) || { mac, seenBy: [] }
          liveSeen.set(mac, {
            mac,
            name: adv.localName || adv.name || prev.name || '',
            rssi,
            seenBy: pid ? Array.from(new Set([...prev.seenBy, pid])) : prev.seenBy,
            lastSeen: now,
            mfgHex: mfgHex || prev.mfgHex || '',
            svcHex: svcHex || prev.svcHex || ''
          })
        }
      }

      for (const e of Object.values(roster)) {
        if (e.state !== 'watched') continue
        if (e.providerFilter && pid !== e.providerFilter) continue
        if (typeof e.minRssi === 'number' && typeof rssi === 'number' && rssi < e.minRssi) continue
        const match =
          (e.mac && mac === e.mac) ||
          (e.payloadHex && (mfgHex.includes(e.payloadHex) || svcHex.includes(e.payloadHex)))
        if (!match) continue

        const rt = getRt(e)
        const wasAcquired = rt.acquired
        const wasMissing = rt.missing
        const pos = getPosition()
        rt.lastSeen = now
        rt.lastRssi = rssi
        rt.lastProvider = pid || rt.lastProvider
        rt.lastPosition = pos || rt.lastPosition
        rt.acquired = true
        rt.missing = false

        if (!wasAcquired || wasMissing) {
          recordEvent(e, 'acquired', pos, now)
          saveRoster()
        }
        if (wasMissing) {
          const cfg = effectiveConfig(e)
          emitNotif(e, false)
          runHook(cfg.onReturnCmd, e, 'return')
        }
      }
    } catch (err) {
      if (typeof app.error === 'function') app.error(`handleAdv error: ${err.message}`)
    }
  }

  function sweep() {
    try {
      const now = Date.now()
      for (const e of Object.values(roster)) {
        if (e.state !== 'watched') continue
        const rt = getRt(e)
        if (!rt.acquired || !rt.lastSeen || rt.missing) continue
        const cfg = effectiveConfig(e)
        if (now - rt.lastSeen > cfg.timeoutSec * 1000) {
          rt.missing = true
          const lostPos = rt.lastPosition || getPosition()
          recordEvent(e, 'signal-lost', lostPos, now)
          saveRoster()
          emitNotif(e, true, undefined, lostPos)
          runHook(cfg.onMissingCmd, e, 'missing')
        }
      }

      const cutoff48h = now - 48 * 60 * 60 * 1000
      const savedMacsSweep = new Set(Object.values(roster).map((e) => e.mac).filter(Boolean))
      const liveDisc = sortDiscovered(Array.from(liveSeen.values()).filter((d) => !savedMacsSweep.has(d.mac)))
      liveDisc.forEach((d, i) => {
        if (i >= 40 || (d.lastSeen && d.lastSeen < cutoff48h)) {
          liveSeen.delete(d.mac)
        }
      })
    } catch (err) {
      if (typeof app.error === 'function') app.error(`sweep error: ${err.message}`)
    }
  }

  return {
    id: PLUGIN_ID,
    name: 'BLE Tracker',
    description: 'Track BLE devices, log state/location history, and alert on signal loss via Signal K BLE Manager',
    schema: {
      type: 'object',
      properties: {
        defaultTimeoutSec: {
          type: 'number',
          title: 'Default missing timeout (seconds)',
          default: 20
        },
        notificationState: {
          type: 'string',
          title: 'Notification state on signal loss (non-MOB devices; MOB alerts always use emergency)',
          enum: NOTIF_STATES,
          default: 'alert'
        },
        defaultOnMissingCmd: {
          type: 'string',
          title: 'Default executable on signal loss',
          default: ''
        },
        defaultOnReturnCmd: {
          type: 'string',
          title: 'Default executable on signal return',
          default: ''
        },
        identifierOverrides: {
          type: 'array',
          title: 'Per-identifier overrides',
          items: {
            type: 'object',
            required: ['identifier'],
            properties: {
              identifier: {
                type: 'string',
                title: 'Identifier (MAC or payload hex)'
              },
              timeoutSec: {
                type: 'number',
                title: 'Missing timeout (seconds)',
                default: 20
              },
              notificationState: {
                type: 'string',
                title: 'Notification state on signal loss (non-MOB)',
                enum: NOTIF_STATES,
                default: 'alert'
              },
              onMissingCmd: {
                type: 'string',
                title: 'Executable on signal loss',
                default: ''
              },
              onReturnCmd: {
                type: 'string',
                title: 'Executable on signal return',
                default: ''
              }
            }
          }
        }
      }
    },

    registerWithRouter(router) {
      router.get('/api/state', async (_req, res) => {
        try {
          const devs =
            app.bleApi && typeof app.bleApi.getDevices === 'function'
              ? await app.bleApi.getDevices()
              : []
          for (const d of Array.isArray(devs) ? devs : Object.values(devs || {})) {
            const mac = normMac(d.mac)
            if (!mac) continue
            const devSeen = d.lastSeen ? new Date(d.lastSeen).getTime() : Date.now()
            const cleared = clearedAt.get(mac) || 0
            if (cleared && devSeen <= cleared) continue
            if (cleared && devSeen > cleared) clearedAt.delete(mac)
            const prev = liveSeen.get(mac) || { mac, seenBy: [] }
            const seenBy = Array.isArray(d.seenBy)
              ? d.seenBy.map((s) => (typeof s === 'string' ? s : s.providerId)).filter(Boolean)
              : prev.seenBy
            liveSeen.set(mac, {
              mac,
              name: d.name || d.localName || prev.name || '',
              rssi: typeof d.rssi === 'number' ? d.rssi : prev.rssi ?? null,
              seenBy,
              lastSeen: devSeen,
              mfgHex: prev.mfgHex || '',
              svcHex: prev.svcHex || ''
            })
          }
        } catch (_) {}

        const savedMacs = new Set(Object.values(roster).map((e) => e.mac).filter(Boolean))
        const tags = Object.values(roster).map((e) => ({
          ...e,
          mobAlert: e.mobAlert !== false,
          effectiveTimeoutSec: effectiveConfig(e).timeoutSec,
          runtime: getRt(e)
        }))
        const cutoff48h = Date.now() - 48 * 60 * 60 * 1000
        const discovered = sortDiscovered(
          Array.from(liveSeen.values()).filter((d) => !savedMacs.has(d.mac) && (!d.lastSeen || d.lastSeen >= cutoff48h))
        ).slice(0, 40)
        res.json({ tags, discovered })
      })

      router.post('/api/tags', async (req, res) => {
        const b = await readJson(req)
        const mac = normMac(b.mac)
        const payloadHex = normHex(b.payloadHex)
        if (!mac && !payloadHex) {
          return res.status(400).json({ error: 'Provide mac or payloadHex' })
        }
        const hasMinRssi = b.minRssi !== '' && b.minRssi != null
        const parsedMinRssi = hasMinRssi ? Number(b.minRssi) : null
        if (hasMinRssi && !Number.isFinite(parsedMinRssi)) {
          return res.status(400).json({ error: 'minRssi must be a finite number' })
        }
        const payloadId = `payload-${crypto.createHash('sha256').update(payloadHex).digest('hex').slice(0, 12)}`
        const id = b.id || mac || payloadId
        const state = VALID_STATES.has(b.state) ? b.state : 'watched'
        const prev = roster[id] || {}
        const oldPath = prev.id ? notifPath(prev) : null
        const wasWatched = prev.state === 'watched'
        const parsedTimeout = Number(b.timeoutSec ?? prev.timeoutSec)
        const mobAlert = b.mobAlert === undefined ? (prev.mobAlert ?? true) : Boolean(b.mobAlert)
        const entry = {
          id,
          name: String(b.name ?? prev.name ?? id).trim(),
          mac,
          payloadHex,
          state,
          mobAlert,
          timeoutSec: parsedTimeout > 0 ? parsedTimeout : null,
          minRssi: parsedMinRssi,
          providerFilter: String(b.providerFilter ?? prev.providerFilter ?? '').trim(),
          onMissingCmd: String(b.onMissingCmd ?? prev.onMissingCmd ?? '').trim(),
          onReturnCmd: String(b.onReturnCmd ?? prev.onReturnCmd ?? '').trim(),
          firstWatchedPosition: prev.firstWatchedPosition || null,
          lastShutdownPosition: prev.lastShutdownPosition || null,
          events: Array.isArray(prev.events) ? prev.events : [],
          createdAt: prev.createdAt || new Date().toISOString()
        }
        roster[id] = entry

        const rt = getRt(entry)
        const newPath = notifPath(entry)
        if (state === 'watched' && !wasWatched) {
          recordEvent(entry, 'followed')
        }
        if (state !== 'watched' && rt.missing) {
          rt.missing = false
          emitNotif(entry, false, oldPath || newPath)
        } else if (rt.missing && oldPath && oldPath !== newPath) {
          emitNotif(prev, false, oldPath)
          emitNotif(entry, true, newPath)
        }
        saveRoster()
        res.json(entry)
      })

      router.delete('/api/tags/:id', (req, res) => {
        const existing = roster[req.params.id]
        if (!existing) return res.status(404).json({ error: 'Device not found' })
        if (runtime.get(req.params.id)?.missing) emitNotif(existing, false)
        delete roster[req.params.id]
        runtime.delete(req.params.id)
        saveRoster()
        res.json({ cleared: req.params.id })
      })

      router.delete('/api/discovered/:mac', (req, res) => {
        const mac = normMac(req.params.mac)
        if (!mac) return res.status(400).json({ error: 'Invalid MAC' })
        liveSeen.delete(mac)
        clearedAt.set(mac, Date.now())
        res.json({ cleared: mac })
      })
    },

    start(options) {
      opts = options || {}
      loadRoster()
      runtime.clear()
      for (const e of Object.values(roster)) {
        getRt(e)
      }
      if (!app.bleApi || typeof app.bleApi.onAdvertisement !== 'function') {
        return app.setPluginError('Signal K v2 BLE Manager API (app.bleApi) not available')
      }
      app.setPluginStatus('Listening via Signal K BLE Manager')
      unsubscribe = app.bleApi.onAdvertisement(PLUGIN_ID, handleAdv)
      timer = setInterval(sweep, 1000)
    },

    stop() {
      if (typeof unsubscribe === 'function') unsubscribe()
      if (timer) clearInterval(timer)
      unsubscribe = null
      timer = null
      let dirty = false
      for (const e of Object.values(roster)) {
        const rt = runtime.get(e.id)
        if (rt && rt.acquired && rt.lastPosition) {
          e.lastShutdownPosition = rt.lastPosition
          dirty = true
        }
      }
      if (dirty) saveRoster()
    }
  }
}
