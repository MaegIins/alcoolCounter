import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeBadges, BADGES, hourIn, isLate } from '../badges.js'

const T = (s) => Date.parse(s)
const pinte = (day, at, extra = {}) => ({ day, at: T(at), name: 'Pinte', cat: 'biere', cl: 50, abv: 5, ...extra })

test('clés de badges uniques', () => {
  assert.equal(new Set(BADGES.map((b) => b.key)).size, BADGES.length)
})

test('hourIn : heure de Paris, pas UTC', () => {
  assert.equal(hourIn(T('2026-11-05T02:30:00Z'), 'Europe/Paris'), 3)
})

test('aucun verre : aucun badge', () => {
  assert.equal(computeBadges({ drinks: [] }).size, 0)
})

test('tournée générale : 5 verres en une heure, pas en 61 min', () => {
  const at = (m) => pinte('2026-11-02', new Date(T('2026-11-02T20:00:00+01:00') + m * 60e3).toISOString())
  assert.ok(computeBadges({ drinks: [0, 15, 30, 45, 60].map(at) }).has('tournee'))
  assert.ok(!computeBadges({ drinks: [0, 15, 30, 45, 61].map(at) }).has('tournee'))
})

test('couche-tard et apéro dès midi selon l’heure locale', () => {
  const b = computeBadges({ drinks: [pinte('2026-11-02', '2026-11-03T03:30:00+01:00'), pinte('2026-11-05', '2026-11-05T12:00:00+01:00')] })
  assert.ok(b.has('couchetard') && b.has('apero'))
  assert.ok(!computeBadges({ drinks: [pinte('2026-11-02', '2026-11-02T21:00:00+01:00')] }).has('couchetard'))
})

test('trois soirs d’affilée (y compris en changeant de mois)', () => {
  const d = (day) => pinte(day, `${day}T21:00:00+01:00`)
  assert.ok(computeBadges({ drinks: ['2026-10-31', '2026-11-01', '2026-11-02'].map(d) }).has('serie'))
  assert.ok(!computeBadges({ drinks: ['2026-10-31', '2026-11-01', '2026-11-03'].map(d) }).has('serie'))
})

test('arc-en-ciel, gosier en fer, suspect', () => {
  const day = '2026-11-02'
  const at = '2026-11-02T22:00:00+01:00'
  const b = computeBadges({
    drinks: [
      pinte(day, at), pinte(day, at, { cat: 'vin', name: 'Vin' }), pinte(day, at, { cat: 'cocktail', name: 'Mojito' }),
      ...[1, 2, 3].map(() => pinte(day, at, { cat: 'fort', name: 'Shot', cl: 4, abv: 40 })),
    ],
  })
  assert.ok(b.has('arcenciel') && b.has('gosier') && !b.has('suspect'))
  assert.ok(computeBadges({ drinks: Array.from({ length: 16 }, () => pinte(day, at)) }).has('suspect'))
})

test('eau, clopes, victoires', () => {
  const day = '2026-11-02'
  const at = T('2026-11-02T22:00:00+01:00')
  const drinks = [1, 2, 3].map(() => pinte(day, '2026-11-02T22:00:00+01:00'))
  const eau = (n) => Array.from({ length: n }, () => ({ day, at, kind: 'eau' }))
  const clope = (n) => Array.from({ length: n }, () => ({ day, at, kind: 'clope' }))
  assert.ok(computeBadges({ drinks, extras: eau(3) }).has('sage'))
  assert.ok(!computeBadges({ drinks, extras: eau(2) }).has('sage'))
  assert.ok(computeBadges({ drinks, extras: eau(10) }).has('chameau'))
  const smoke = computeBadges({ drinks, extras: clope(10) })
  assert.ok(smoke.has('poumon') && !smoke.has('cendrier'))
  assert.ok(computeBadges({ drinks, wins: 10 }).has('dynastie'))
})

test('chaque badge a une rubrique connue', async () => {
  const { GROUPS } = await import('../badges.js')
  const keys = new Set(GROUPS.map((g) => g.key))
  for (const b of BADGES) assert.ok(keys.has(b.group), b.key)
})

test('régularité : semaine pleine, week-end, retour de cure', () => {
  const d = (day) => pinte(day, `${day}T21:00:00+01:00`)
  const week = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']
  const b = computeBadges({ drinks: week.map(d) })
  assert.ok(b.has('semaine') && b.has('weekend') && b.has('septjours'))
  assert.ok(!computeBadges({ drinks: week.slice(0, 6).map(d) }).has('semaine'))
  assert.ok(computeBadges({ drinks: ['2026-09-01', '2026-10-02'].map(d) }).has('cure'))
  assert.ok(!computeBadges({ drinks: ['2026-09-01', '2026-10-01'].map(d) }).has('cure'))
})

test('calendrier : Saint-Patrick avec une bière, beaujolais le 3e jeudi de novembre, janvier sec', () => {
  assert.ok(computeBadges({ drinks: [pinte('2026-03-17', '2026-03-17T21:00:00+01:00')] }).has('patrick'))
  const vin = (day) => pinte(day, `${day}T21:00:00+01:00`, { cat: 'vin', name: 'Beaujolais', cl: 12, abv: 12 })
  assert.ok(computeBadges({ drinks: [vin('2026-11-19')] }).has('beaujolais'))
  assert.ok(!computeBadges({ drinks: [vin('2026-11-12')] }).has('beaujolais'))
  const d = (day) => pinte(day, `${day}T21:00:00+01:00`)
  assert.ok(computeBadges({ drinks: ['2025-12-20', '2026-02-03'].map(d) }).has('dryjanuary'))
  assert.ok(!computeBadges({ drinks: ['2025-12-20', '2026-01-15', '2026-02-03'].map(d) }).has('dryjanuary'))
  // 30 jours sans alcool commencés entre le 1er et le 7 janvier : du 1er au 30, du 5 janvier au 3 février…
  const dry = (...days) => computeBadges({ drinks: days.map(d) }).has('dryjanuary')
  assert.ok(dry('2025-12-31', '2026-01-31'))
  assert.ok(dry('2026-01-04', '2026-02-04'))
  assert.ok(dry('2026-01-06', '2026-02-06'))
  assert.ok(!dry('2026-01-07', '2026-02-20')) // bu le 7 : départ le 8, trop tard
  assert.ok(!dry('2026-01-04', '2026-02-03')) // du 5 janvier au 2 février : 29 jours seulement
  assert.ok(!dry('2025-12-31', '2026-01-30')) // 29 jours
  assert.ok(!dry('2026-01-20', '2026-03-01')) // pas de verre avant le 7 janvier
  assert.ok(!dry('2026-01-02')) // pas encore rebu
  assert.ok(dry('2025-06-01', '2026-03-01')) // rien noté de juin à mars : le janvier du milieu compte
})

test('sans alcool : capitaine de soirée, insomnie (les softs ne donnent pas « premier verre »)', () => {
  const day = '2026-11-02'
  const soft = (cat) => ({ day, at: T('2026-11-02T15:00:00+01:00'), name: cat, cat, cl: 50, abv: 0 })
  const b = computeBadges({ drinks: [soft('energy'), soft('energy'), soft('energy')] })
  assert.ok(b.has('capitaine') && b.has('insomnie') && !b.has('premiere'))
  assert.ok(!computeBadges({ drinks: [soft('soft'), soft('soft'), soft('soft'), pinte(day, '2026-11-02T21:00:00+01:00')] }).has('capitaine'))
})

test('lieux, critique, social, secrets', () => {
  const day = (i) => `2026-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`
  const qg = Array.from({ length: 20 }, (_, i) => pinte(day(i), `${day(i)}T21:00:00+01:00`, { place_id: 7 }))
  assert.ok(computeBadges({ drinks: qg }).has('qg'))
  assert.ok(!computeBadges({ drinks: qg.map((d) => ({ ...d, home: true })) }).has('qg'))
  const tour = [1, 2, 3].map((p) => pinte('2026-11-02', '2026-11-02T21:00:00+01:00', { place_id: p }))
  assert.ok(computeBadges({ drinks: tour }).has('tourneebars'))
  assert.ok(computeBadges({ drinks: [pinte('2026-11-02', '2026-11-02T21:00:00+01:00', { rating: 10 })] }).has('coupdecoeur'))
  const s = computeBadges({ drinks: [], social: { comments: 10, likes: 100, followers: 9 } })
  assert.ok(s.has('bavard') && s.has('star') && !s.has('influence'))
  assert.ok(computeBadges({ drinks: [pinte('2026-11-02', '2026-11-03T00:00:30+01:00')] }).has('minuit'))
  // 4 pintes à 6,25 % = 10 verres standard pile
  const pile = Array.from({ length: 4 }, () => pinte('2026-11-02', '2026-11-02T21:00:00+01:00', { abv: 6.25 }))
  assert.ok(computeBadges({ drinks: pile }).has('pilepoil'))
  assert.ok(BADGES.filter((b) => b.secret).every((b) => b.group === 'secret'))
})

test('secret Irish coffee : café et alcool fort à 10 minutes près', () => {
  const at = (h) => ({ day: '2026-11-02', at: T(`2026-11-02T${h}:00+01:00`) })
  const cafe = { ...at('22:00'), name: 'Café', cat: 'chaud', cl: 5, abv: 0 }
  const shot = (h) => ({ ...at(h), name: 'Whisky', cat: 'fort', cl: 4, abv: 40 })
  assert.ok(computeBadges({ drinks: [cafe, shot('22:08')] }).has('irish'))
  assert.ok(!computeBadges({ drinks: [cafe, shot('22:15')] }).has('irish'))
})

test('progression des badges chiffrés (et rien pour les secrets)', async () => {
  const { computeBadgeState } = await import('../badges.js')
  const day = (i) => `2026-10-${String(i + 1).padStart(2, '0')}`
  const { got, progress } = computeBadgeState({ drinks: Array.from({ length: 4 }, (_, i) => pinte(day(i), `${day(i)}T21:00:00+01:00`)) })
  assert.deepEqual(progress.pilier, [4, 10])
  assert.deepEqual(progress.semaine, [4, 7])
  assert.deepEqual(progress.cent, [8, 100]) // 4 pintes × 2 verres standard
  assert.deepEqual(progress.tonneau, [2, 100]) // 2 litres
  assert.ok(got.has('serie') && progress.serie[0] === 3)
  for (const b of BADGES.filter((x) => x.secret)) assert.equal(progress[b.key], undefined)
})

test('conso notée après coup : pas de succès liés à l’heure (l’heure est celle de la saisie)', () => {
  // Samedi, noté dimanche à 15h36 : ni « En avance », ni « Enchaînement », ni « Marathon »
  const late = (m) => pinte('2026-11-07', new Date(T('2026-11-09T15:36:00+01:00') + m * 60e3).toISOString())
  assert.ok(isLate(late(0)))
  const b = computeBadges({ drinks: [0, 1, 2, 3, 4].map(late) })
  assert.ok(b.has('premiere'))
  for (const k of ['apero', 'tournee', 'marathon', 'petitdej', 'pausedej']) assert.ok(!b.has(k), k)
  // Notée sur le moment, même après minuit (avant 6h = encore la journée de la veille) : l’heure compte
  assert.ok(!isLate(pinte('2026-11-07', '2026-11-08T02:00:00+01:00')))
  assert.ok(computeBadges({ drinks: [pinte('2026-11-07', '2026-11-07T15:00:00+01:00')] }).has('apero'))
})

test('caféine : doses du jour, total, série, horaires, café-clope', () => {
  const cafe = (day, at, mg = 100, name = 'Expresso') => ({ day, at: T(at), name, cat: 'chaud', cl: 3, abv: 0, caffeine: mg })
  const b = computeBadges({ drinks: [cafe('2026-11-02', '2026-11-02T09:00:00+01:00', 250), cafe('2026-11-02', '2026-11-02T15:00:00+01:00', 200, 'Monster')] })
  assert.ok(b.has('surpile') && !b.has('palpitations') && !b.has('levetot'))
  assert.ok(computeBadges({ drinks: [cafe('2026-11-02', '2026-11-03T05:30:00+01:00')] }).has('levetot'))
  assert.ok(computeBadges({ drinks: [cafe('2026-11-02', '2026-11-03T02:00:00+01:00')] }).has('nuitblanche'))
  // une trace de caféine (Russe noir, 3 mg) ne compte pas pour les succès liés à l'heure
  assert.ok(!computeBadges({ drinks: [cafe('2026-11-02', '2026-11-03T02:00:00+01:00', 3, 'Russe noir')] }).has('nuitblanche'))
  assert.ok(!computeBadges({ drinks: [cafe('2026-11-02', '2026-11-03T05:30:00+01:00', 19)] }).has('levetot'))
  const week = Array.from({ length: 7 }, (_, i) => cafe(`2026-11-0${i + 1}`, `2026-11-0${i + 1}T10:00:00+01:00`, 1000))
  const w = computeBadges({ drinks: week })
  assert.ok(w.has('accro') && !w.has('centrale') && w.has('palpitations'))
  assert.ok(computeBadges({ drinks: [...week, ...week, ...week] }).has('centrale'))
  const c = cafe('2026-11-02', '2026-11-02T10:00:00+01:00')
  assert.ok(computeBadges({ drinks: [c], extras: [{ day: '2026-11-02', at: T('2026-11-02T10:04:00+01:00'), kind: 'clope' }] }).has('cafeclope'))
  assert.ok(!computeBadges({ drinks: [c], extras: [{ day: '2026-11-02', at: T('2026-11-02T10:06:00+01:00'), kind: 'clope' }] }).has('cafeclope'))
})

test('bière sans alcool (≤ 1,2 %) : pas un verre pour les succès, comme pour les pauses', () => {
  assert.ok(!computeBadges({ drinks: [pinte('2026-11-02', '2026-11-02T21:00:00+01:00', { abv: 0.5 })] }).has('premiere'))
  assert.ok(computeBadges({ drinks: [pinte('2026-11-02', '2026-11-02T21:00:00+01:00', { abv: 1.3 })] }).has('premiere'))
})

test('lieux génériques : ni tournée des bars, ni « De sortie »', () => {
  const at = (h, place_id, generic = false) => pinte('2026-11-02', `2026-11-02T${h}:00:00+01:00`, { place_id, generic })
  assert.ok(computeBadges({ drinks: [at(19, 1), at(20, 2), at(21, 3)] }).has('tourneebars'))
  assert.ok(!computeBadges({ drinks: [at(19, 1), at(20, 2, true), at(21, 3, true)] }).has('tourneebars'))
  const days = (generic) => Array.from({ length: 5 }, (_, i) => pinte(`2026-11-0${i + 1}`, `2026-11-0${i + 1}T21:00:00+01:00`, { place_id: i + 1, generic }))
  assert.ok(computeBadges({ drinks: days(false) }).has('sortie'))
  assert.ok(!computeBadges({ drinks: days(true) }).has('sortie'))
})

test('changement d’heure : la journée bascule à 6h locales, pas une heure avant ou après', () => {
  // Nuit du passage à l'heure d'hiver (25 octobre 2026) : 5h30 locales, c'est encore la soirée du 24
  assert.ok(!isLate(pinte('2026-10-24', '2026-10-25T05:30:00+01:00')))
  // Nuit du passage à l'heure d'été (28 mars 2027) : 6h30 locales, c'est déjà le 28
  assert.ok(isLate(pinte('2027-03-27', '2027-03-28T06:30:00+02:00')))
})

test('Irish coffee : café et alcool fort à moins de 10 minutes, dans un sens comme dans l’autre', () => {
  const cafe = (at) => ({ day: '2026-11-02', at: T(at), name: 'Expresso', cat: 'chaud', cl: 3, abv: 0, caffeine: 80 })
  const shot = (at) => pinte('2026-11-02', at, { name: 'Whisky', cat: 'fort', cl: 4, abv: 40 })
  assert.ok(computeBadges({ drinks: [shot('2026-11-02T22:09:00+01:00'), cafe('2026-11-02T22:00:00+01:00')] }).has('irish'))
  assert.ok(computeBadges({ drinks: [cafe('2026-11-02T22:09:00+01:00'), shot('2026-11-02T22:00:00+01:00')] }).has('irish'))
  assert.ok(!computeBadges({ drinks: [cafe('2026-11-02T22:11:00+01:00'), shot('2026-11-02T22:00:00+01:00'), cafe('2026-11-02T21:49:00+01:00')] }).has('irish'))
})
