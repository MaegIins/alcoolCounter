import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeTitles, TITLES } from '../titles.js'
import { start } from './helpers.js'

const many = (n, d) => Array.from({ length: n }, () => ({ cat: 'biere', abv: 8, ...d }))

test('titres : clés uniques, seuils positifs', () => {
  assert.equal(new Set(TITLES.map((t) => t.key)).size, TITLES.length)
  assert.ok(TITLES.every((t) => t.n >= 1 && t.label && t.how && (t.extra || t.cafDay || t.soberDays || t.pauseCrackDay || typeof t.match === 'function')))
})

test('titres : N fois la bonne boisson (sans accents ni casse), pas avant', () => {
  assert.ok(!computeTitles({ drinks: many(9, { name: 'La Chouffe' }) }).has('chouffe10'))
  const c = computeTitles({ drinks: many(20, { name: 'CHOUFFE Houblon' }) })
  assert.ok(c.has('chouffe10') && c.has('chouffe20') && !c.has('chouffe30'))
  assert.ok(computeTitles({ drinks: many(1, { name: 'Méga Démon' }) }).has('megademon'))
  assert.ok(computeTitles({ drinks: many(1, { name: 'Perroquet explosif' }) }).has('perroquetexplosif'))
  assert.ok(computeTitles({ drinks: many(3, { name: '86' }) }).has('huitsix'))
  assert.ok(computeTitles({ drinks: many(3, { name: '8.6 Original' }) }).has('huitsix'))
  assert.ok(!computeTitles({ drinks: many(3, { name: 'Cuvée 1986' }) }).has('huitsix'))
  assert.ok(computeTitles({ drinks: many(5, { name: 'Vodka Red Bull', cat: 'cocktail' }) }).has('vodkarb'))
  assert.ok(computeTitles({ drinks: many(30, { name: 'Blonde', abv: 5 }) }).has('pilseur'))
  assert.ok(!computeTitles({ drinks: many(30, { name: 'Blonde', abv: 5.5 }) }).has('pilseur'))
  assert.ok(computeTitles({ drinks: many(3, { name: 'Vin rouge', cat: 'vin', abv: 13 }) }).has('rouge'))
  const g = computeTitles({ drinks: many(10, { name: 'Guinness Draught' }) })
  assert.ok(g.has('guinness') && g.has('topg'))
  assert.ok(!computeTitles({ drinks: many(9, { name: 'Guinness' }) }).has('topg'))
  assert.ok(computeTitles({ drinks: many(5, { name: 'Kasteel Rouge' }) }).has('kasteel'))
  assert.ok(computeTitles({ extras: { clope: 300 } }).has('cancereux') && !computeTitles({ extras: { clope: 299 } }).has('cancereux'))
  assert.ok(computeTitles({ extras: { eau: 300 } }).has('ballondeau') && !computeTitles({ extras: { eau: 299, clope: 900 } }).has('ballondeau'))
})

test('titres en vrai : débloqués à la conso (toast + notif), affichés d’office, choisis ou retirés, jamais un pas débloqué', async () => {
  const s = await start()
  try {
    const a = await s.register('Alice')
    let r
    for (let i = 0; i < 3; i++) r = await s.drink(a.token, '2026-11-02', { name: 'Guinness', cl: 50, abv: 4.2 })
    assert.ok(!r.body.badges.some((b) => b.kind === 'title'))
    r = await s.drink(a.token, '2026-11-02', { name: 'Guinness', cl: 50, abv: 4.2 })
    assert.deepEqual(r.body.badges.filter((b) => b.kind === 'title').map((b) => b.label), ['Chanceux'])
    let me = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.equal(me.title, 'Chanceux') // premier titre : affiché d'office
    assert.deepEqual(me.titles.map((t) => [t.label, t.current]), [['Chanceux', true]])
    assert.equal(me.titlesTotal, TITLES.length)
    const notifs = (await s.call('GET', '/notifications', { token: a.token })).body.items
    assert.equal(notifs.find((n) => n.kind === 'title').title.label, 'Chanceux')
    assert.equal((await s.call('PUT', '/me/title', { token: a.token, body: { key: 'ricard' } })).status, 400)
    assert.equal((await s.call('PUT', '/me/title', { token: a.token, body: { key: null } })).body.title, null)
    // Aucun choisi exprès : le titre suivant ne s'affiche pas tout seul
    for (let i = 0; i < 3; i++) await s.drink(a.token, '2026-11-02', { name: 'Monaco', cat: 'cocktail', cl: 25, abv: 3 })
    me = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.equal(me.title, null)
    assert.equal(me.titles.length, 2)
    assert.equal((await s.call('PUT', '/me/title', { token: a.token, body: { key: 'monaco' } })).body.title, 'Petit joueur')
    const ranks = (await s.call('GET', '/ranks', { token: a.token })).body
    assert.equal(ranks.titles[a.id], 'Petit joueur')
  } finally {
    await s.stop()
  }
})

test('titre Surboosté : 3 journées à 600 mg de caféine', () => {
  const day = (d, mg) => [{ name: 'Monster', cat: 'energy', abv: 0, day: d, caffeine: mg / 2 }, { name: 'Café', cat: 'chaud', abv: 0, day: d, caffeine: mg / 2 }]
  assert.ok(computeTitles({ drinks: [...day('2026-11-01', 600), ...day('2026-11-02', 700), ...day('2026-11-03', 650)] }).has('surbooste'))
  assert.ok(!computeTitles({ drinks: [...day('2026-11-01', 600), ...day('2026-11-02', 700), ...day('2026-11-03', 590)] }).has('surbooste'))
})

test('Moine et Chameau sans pause : jours sans alcool constatés entre deux journées avec alcool', () => {
  const at = (day, abv = 5) => ({ name: 'Pinte', cat: 'biere', abv, day })
  assert.ok(computeTitles({ drinks: [at('2026-01-01'), at('2026-01-16')] }).has('moine')) // 14 jours entre les deux
  assert.ok(!computeTitles({ drinks: [at('2026-01-01'), at('2026-01-15')] }).has('moine'))
  // Une bière sans alcool (≤ 1,2 %) au milieu ne coupe pas la série
  assert.ok(computeTitles({ drinks: [at('2026-01-01'), at('2026-01-05', 0.5), at('2026-01-16')] }).has('moine'))
  assert.ok(computeTitles({ drinks: [at('2026-01-01'), at('2026-02-01')] }).has('chameau'))
  // Pas encore rebu : rien de constaté (on ne sait pas si la personne a juste arrêté de noter)
  assert.ok(!computeTitles({ drinks: [at('2026-01-01')] }).has('moine'))
})

test('titres de pause : Moine (14 jours tenus), Chameau (30), Fragile (craqué le premier soir)', () => {
  assert.ok(computeTitles({ pauses: [{ total: 14, done: true }] }).has('moine'))
  assert.ok(!computeTitles({ pauses: [{ total: 13, done: true }, { total: 30, done: false }] }).has('moine'))
  const c = computeTitles({ pauses: [{ total: 31, done: true }] })
  assert.ok(c.has('moine') && c.has('chameau'))
  assert.ok(computeTitles({ pauses: [{ total: 7, brokeDay: 1 }] }).has('fragile'))
  assert.ok(!computeTitles({ pauses: [{ total: 7, brokeDay: 2 }] }).has('fragile'))
})

test('titres de pause en vrai : Fragile au verre, Moine à l’ouverture de l’appli après la fin', async () => {
  const s = await start()
  try {
    const a = await s.register('Alice')
    await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-03', until: '2026-11-09' } })
    const r = await s.drink(a.token, '2026-11-03')
    assert.ok(r.body.badges.some((b) => b.key === 'fragile'))

    const b = await s.register('Bob')
    await s.call('PUT', '/me/pause', { token: b.token, body: { from: '2026-11-03', until: '2026-11-16' } })
    s.clock.t = Date.parse('2026-11-16T23:00:00+01:00') // dernier soir : pas encore
    await s.call('GET', '/me', { token: b.token })
    const titles = async () => (await s.call('GET', `/users/${b.id}/stats`, { token: b.token })).body.titles.map((t) => t.key)
    assert.deepEqual(await titles(), [])
    s.clock.t = Date.parse('2026-11-17T09:00:00+01:00')
    await s.call('GET', '/me', { token: b.token })
    assert.deepEqual(await titles(), ['moine'])
    const notifs = (await s.call('GET', '/notifications', { token: b.token })).body.items
    assert.equal(notifs.find((n) => n.kind === 'title').title.label, 'Moine')
  } finally {
    await s.stop()
  }
})
