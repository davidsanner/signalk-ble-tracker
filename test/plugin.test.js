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
        ? { value: { latitude: 37.8044, longitude: -122.2712 } }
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
    assert.equal(followRes.payload.events.at(-1).event, 'followed')
    assert.deepEqual(followRes.payload.firstWatchedPosition, {
      latitude: 37.8044,
      longitude: -122.2712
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
      longitude: -122.2712
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
