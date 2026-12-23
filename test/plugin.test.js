const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const createPlugin = require('..')

function createMockApp(dataDir) {
  let advHandler = null
  const messages = []
  const routes = { get: new Map(), post: new Map(), delete: new Map() }
  let status = null
  let error = null

  const app = {
    selfId: 'urn:mrn:signalk:uuid:test-vessel',
    getDataDirPath: () => dataDir,
    getSelfPath: (p) =>
      p === 'navigation.position'
        ? { value: { latitude: 37.8044, longitude: -120.2712 } }
        : null,
    handleMessage: (_pluginId, delta) => messages.push(delta),
    setPluginStatus: (msg) => { status = msg },
    setPluginError: (msg) => { error = msg },
    error: () => {},
    bleApi: {
      onAdvertisement: (_id, cb) => {
        advHandler = cb
        return () => { advHandler = null }
      },
      getDevices: async () => []
    }
  }

  const router = {
    get: (p, fn) => routes.get.set(p, fn),
    post: (p, fn) => routes.post.set(p, fn),
    delete: (p, fn) => routes.delete.set(p, fn)
  }

  return {
    app,
    router,
    routes,
    messages,
    emitAdv: (adv) => advHandler && advHandler(adv),
    getStatus: () => status,
    getError: () => error
  }
}

function callRoute(handler, { body = null, params = {} } = {}) {
  return new Promise((resolve) => {
    const req = { body, params, on: () => {} }
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code
        return this
      },
      json(payload) {
        resolve({ statusCode: this.statusCode, payload })
      }
    }
    handler(req, res)
  })
}

test('constructor returns valid plugin object and activates with schema defaults', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ble-tracker-'))
  try {
    const mock = createMockApp(tmpDir)
    const plugin = createPlugin(mock.app)

    assert.equal(plugin.id, 'signalk-ble-tracker')
    assert.equal(typeof plugin.name, 'string')
    assert.equal(typeof plugin.schema, 'object')
    assert.equal(typeof plugin.start, 'function')
    assert.equal(typeof plugin.stop, 'function')
    assert.equal(typeof plugin.registerWithRouter, 'function')

    plugin.registerWithRouter(mock.router)
    plugin.start({})

    assert.equal(mock.getError(), null)
    assert.ok(mock.getStatus())

    const followRes = await callRoute(mock.routes.post.get('/api/tags'), {
      body: { mac: 'aa:bb:cc:dd:ee:ff', name: 'Crew Fob', state: 'watched' }
    })
    assert.equal(followRes.statusCode, 200)
    assert.equal(followRes.payload.id, 'AA:BB:CC:DD:EE:FF')
    assert.equal(followRes.payload.mobAlert, true)
    assert.equal(followRes.payload.events.at(-1).event, 'followed')
    assert.deepEqual(followRes.payload.firstWatchedPosition, {
      latitude: 37.8044,
      longitude: -120.2712
    })

    mock.emitAdv({
      mac: 'AA:BB:CC:DD:EE:FF',
      rssi: -62,
      providerId: '_localBLE:hci0'
    })

    const stateRes = await callRoute(mock.routes.get.get('/api/state'))
    assert.equal(stateRes.payload.tags.length, 1)
    assert.equal(stateRes.payload.tags[0].runtime.acquired, true)
    assert.equal(stateRes.payload.tags[0].events.at(-1).event, 'acquired')

    plugin.stop()
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'roster.json'), 'utf8'))
    assert.deepEqual(saved['AA:BB:CC:DD:EE:FF'].lastShutdownPosition, {
      latitude: 37.8044,
      longitude: -120.2712
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('avoids payload ID collisions, enforces strict providerFilter, and rejects invalid minRssi', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ble-tracker-'))
  try {
    const mock = createMockApp(tmpDir)
    const plugin = createPlugin(mock.app)
    plugin.registerWithRouter(mock.router)
    plugin.start({})

    const first = await callRoute(mock.routes.post.get('/api/tags'), {
      body: {
        payloadHex: '4c000215aabbccdd01',
        name: 'Beacon A',
        providerFilter: '_localBLE:hci0',
        state: 'watched'
      }
    })
    const second = await callRoute(mock.routes.post.get('/api/tags'), {
      body: {
        payloadHex: '4c000215aabbccdd02',
        name: 'Beacon B',
        state: 'watched'
      }
    })
    assert.equal(first.statusCode, 200)
    assert.equal(second.statusCode, 200)
    assert.notEqual(first.payload.id, second.payload.id)

    mock.emitAdv({
      mac: '11:22:33:44:55:66',
      rssi: -60,
      manufacturerData: { 76: '4c000215aabbccdd01' }
    })
    const afterMissingProvider = await callRoute(mock.routes.get.get('/api/state'))
    const beaconA = afterMissingProvider.payload.tags.find((t) => t.id === first.payload.id)
    assert.equal(beaconA.runtime.acquired, false)

    mock.emitAdv({
      mac: '11:22:33:44:55:66',
      rssi: -60,
      providerId: '_localBLE:hci0',
      manufacturerData: { 76: '4c000215aabbccdd01' }
    })
    const afterMatchingProvider = await callRoute(mock.routes.get.get('/api/state'))
    const beaconAAcquired = afterMatchingProvider.payload.tags.find((t) => t.id === first.payload.id)
    assert.equal(beaconAAcquired.runtime.acquired, true)

    const badRssi = await callRoute(mock.routes.post.get('/api/tags'), {
      body: { mac: 'aa:bb:cc:dd:ee:01', minRssi: '-70 dBm', state: 'watched' }
    })
    assert.equal(badRssi.statusCode, 400)

    plugin.stop()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('emits MOB emergency alert by default and bleTracker alert when MOB is unchecked', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1700000000000 })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ble-tracker-'))
  try {
    const mock = createMockApp(tmpDir)
    const plugin = createPlugin(mock.app)
    plugin.registerWithRouter(mock.router)
    plugin.start({ defaultTimeoutSec: 20, notificationState: 'alert' })

    await callRoute(mock.routes.post.get('/api/tags'), {
      body: { mac: 'aa:bb:cc:dd:ee:ff', name: 'Crew Member', state: 'watched' }
    })

    mock.emitAdv({
      mac: 'AA:BB:CC:DD:EE:FF',
      rssi: -62,
      providerId: '_localBLE:hci0'
    })
    assert.equal(mock.messages.length, 0)

    t.mock.timers.tick(20000)
    t.mock.timers.tick(2000)
    assert.equal(mock.messages.length, 1)
    const mobLost = mock.messages[0].updates[0].values[0]
    assert.equal(mobLost.path, 'notifications.mob.crew_member')
    assert.equal(mobLost.value.state, 'emergency')
    assert.deepEqual(mobLost.value.position, { latitude: 37.8044, longitude: -120.2712 })

    mock.emitAdv({
      mac: 'AA:BB:CC:DD:EE:FF',
      rssi: -60,
      providerId: '_localBLE:hci0'
    })
    assert.equal(mock.messages.length, 2)
    assert.equal(mock.messages[1].updates[0].values[0].path, 'notifications.mob.crew_member')
    assert.equal(mock.messages[1].updates[0].values[0].value.state, 'normal')

    await callRoute(mock.routes.post.get('/api/tags'), {
      body: { mac: 'aa:bb:cc:dd:ee:ff', name: 'Crew Member', state: 'watched', mobAlert: false }
    })

    t.mock.timers.tick(20000)
    t.mock.timers.tick(2000)
    assert.equal(mock.messages.length, 3)
    const nonMobLost = mock.messages[2].updates[0].values[0]
    assert.equal(nonMobLost.path, 'notifications.bleTracker.aa_bb_cc_dd_ee_ff')
    assert.equal(nonMobLost.value.state, 'alert')

    plugin.stop()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('prunes discovered devices older than 48 hours and caps at 40 newest', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ble-tracker-'))
  const mock = createMockApp(tmpDir)
  const plugin = createPlugin(mock.app)
  try {
    plugin.registerWithRouter(mock.router)
    plugin.start({})
    for (let i = 0; i < 45; i++) {
      mock.emitAdv({ mac: `AA:BB:CC:00:00:${i.toString(16).padStart(2, '0')}`, name: `Tag ${i}`, rssi: -60 })
    }
    await new Promise((r) => setTimeout(r, 1100))
    const res = await callRoute(mock.routes.get.get('/api/state'))
    assert.equal(res.payload.discovered.length, 40)
  } finally {
    plugin.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
