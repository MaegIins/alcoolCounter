import { describe, test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApp, hashPin } from '../app.js'
import { start, PINTE, SHOT, VIN } from './helpers.js'
// Le fil mêle consos et succès débloqués ; la plupart des tests ne regardent que les consos
const drinksOnly = (x) => x.kind !== 'badges'

let s
beforeEach(async () => (s = await start()))
afterEach(() => s.stop())

// Petit PNG 1×1 valide
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

describe('inscription / connexion', () => {
  test('inscription puis /me', async () => {
    const { token } = await s.register('Bob')
    const me = await s.call('GET', '/me', { token })
    assert.equal(me.status, 200)
    assert.equal(me.body.user.name, 'Bob')
  })

  test('pseudo déjà pris (insensible à la casse)', async () => {
    await s.register('Bob')
    const r = await s.call('POST', '/register', { body: { name: 'bob', pin: '123456' } })
    assert.equal(r.status, 409)
  })

  test('pseudo avec caractères de contrôle refusé (inscription et changement)', async () => {
    assert.equal((await s.call('POST', '/register', { body: { name: 'Bo\nb', pin: '123456' } })).status, 400)
    const { token } = await s.register('Bob')
    assert.equal((await s.call('PATCH', '/me', { token, body: { name: 'Bo\u0000b' } })).status, 400)
  })

  test('validation pseudo et PIN', async () => {
    assert.equal((await s.call('POST', '/register', { body: { name: 'B', pin: '123456' } })).status, 400)
    assert.equal((await s.call('POST', '/register', { body: { name: 'Bob', pin: '12' } })).status, 400)
    assert.equal((await s.call('POST', '/register', { body: { name: 'Bob', pin: 'abcd' } })).status, 400)
  })

  test('connexion OK, mauvais PIN, pseudo inconnu', async () => {
    await s.register('Bob', '123456')
    assert.equal((await s.call('POST', '/login', { body: { name: 'Bob', pin: '123456' } })).status, 200)
    const wrong = await s.call('POST', '/login', { body: { name: 'Bob', pin: '000000' } })
    const unknown = await s.call('POST', '/login', { body: { name: 'Nobody', pin: '000000' } })
    assert.equal(wrong.status, 401)
    assert.equal(unknown.status, 401)
    assert.equal(wrong.body.error, unknown.body.error) // même message : on ne révèle pas quels pseudos existent
  })

  test('blocage après 5 PIN faux, même avec le bon PIN', async () => {
    await s.register('Bob', '123456')
    for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/login', { body: { name: 'Bob', pin: '000000' } })).status, 401)
    const locked = await s.call('POST', '/login', { body: { name: 'Bob', pin: '123456' } })
    assert.equal(locked.status, 429)
    assert.match(locked.body.error, /Trop d'essais/)
  })

  test('déconnexion invalide le token', async () => {
    const { token } = await s.register('Bob')
    await s.call('POST', '/logout', { token })
    assert.equal((await s.call('GET', '/me', { token })).status, 401)
  })

  test("code d'invitation requis quand configuré", async () => {
    const s2 = await start({ inviteCode: 'secret' })
    try {
      assert.deepEqual((await s2.call('GET', '/config')).body, { inviteRequired: true })
      assert.equal((await s2.call('POST', '/register', { body: { name: 'Bob', pin: '123456' } })).status, 403)
      assert.equal((await s2.call('POST', '/register', { body: { name: 'Bob', pin: '123456', invite: 'secret' } })).status, 200)
    } finally {
      await s2.stop()
    }
  })
})

describe('robustesse', () => {
  test('requête sans corps → 400 en JSON, pas 500', async () => {
    const r = await s.call('POST', '/login')
    assert.equal(r.status, 401)
    assert.equal(typeof r.body.error, 'string')
  })

  test('JSON mal formé → 400 JSON invalide', async () => {
    const r = await s.call('POST', '/login', { raw: '{oops' })
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'JSON invalide')
  })

  test('routes protégées sans token → 401', async () => {
    for (const p of ['/me', '/users', '/leaderboard?from=2026-11-01&to=2026-11-03', '/drinks/me?from=2026-11-01&to=2026-11-03', '/drinks/favorites', '/products', '/products/favorites', '/series?from=2026-11-01&to=2026-11-03']) {
      assert.equal((await s.call('GET', p)).status, 401, p)
    }
  })
})

describe('consos', () => {
  test('ajouter puis relire, score en verres standard calculé sur le volume et le degré', async () => {
    const { token } = await s.register('Bob')
    const r = await s.drink(token, '2026-11-02')
    assert.equal(r.status, 200)
    assert.equal(r.body.units, 2) // 50 cl à 5 % = 20 g d'alcool pur
    assert.equal((await s.drink(token, '2026-11-02', SHOT)).body.units, 1.3) // 4 cl à 40 % = 12,8 g
    const list = (await s.call('GET', '/drinks/me?from=2026-11-01&to=2026-11-03', { token })).body
    assert.deepEqual(list.map((d) => [d.name, d.cl, d.abv, d.units]), [['Shot', 4, 40, 1.3], ['Pinte', 50, 5, 2]])
  })

  test('une pinte de triple ne vaut pas une pinte de blonde', async () => {
    const { token } = await s.register('Bob')
    assert.equal((await s.drink(token, '2026-11-02', { name: 'Triple', abv: 8.5 })).body.units, 3.4)
  })

  test('supprimer une conso : seulement les siennes', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const { id } = (await s.drink(a.token, '2026-11-02')).body
    assert.equal((await s.call('DELETE', `/drinks/${id}`, { token: b.token })).status, 404)
    assert.equal((await s.call('DELETE', `/drinks/${id}`, { token: a.token })).status, 200)
    assert.deepEqual((await s.call('GET', '/drinks/me?from=2026-11-02&to=2026-11-02', { token: a.token })).body, [])
  })

  test('valeurs invalides refusées', async () => {
    const { token } = await s.register('Bob')
    for (const d of [{ cl: 0 }, { cl: 201 }, { abv: -1 }, { abv: 101 }, { abv: 'fort' }, { cat: 'soda' }, { name: '' }, { name: 'x'.repeat(41) }]) {
      assert.equal((await s.drink(token, '2026-11-02', d)).status, 400, JSON.stringify(d))
    }
  })

  test('dates invalides ou dans le futur refusées', async () => {
    const { token } = await s.register('Bob')
    assert.equal((await s.drink(token, '2026-02-30')).status, 400)
    assert.equal((await s.drink(token, '2026-11-10')).status, 400)
    assert.equal((await s.drink(token, '2026-11-04')).status, 200) // marge fuseaux
  })

  test('boissons habituelles : les plus bues en premier', async () => {
    const { token } = await s.register('Bob')
    await s.drink(token, '2026-11-01', SHOT)
    await s.drink(token, '2026-11-02', {}, 3)
    await s.drink(token, '2026-11-02', { abv: 8 })
    const fav = (await s.call('GET', '/drinks/favorites', { token })).body
    assert.deepEqual(fav.map((f) => [f.name, f.abv, f.count]), [['Pinte', 5, 3], ['Pinte', 8, 1], ['Shot', 40, 1]])
  })

  test('boissons habituelles : une même boisson à des volumes différents ne fait qu’une ligne (dernier volume)', async () => {
    const { token } = await s.register('Bob')
    const coca = { name: 'Coca', cat: 'soft', abv: 0 }
    await s.drink(token, '2026-11-01', { ...coca, cl: 33 }, 2)
    await s.drink(token, '2026-11-02', { ...coca, cl: 25 })
    const fav = (await s.call('GET', '/drinks/favorites', { token })).body
    assert.deepEqual(fav.map((f) => [f.name, f.cl, f.count]), [['Coca', 25, 3]])
  })

  test('boissons habituelles : le dernier verre est le plus récent, quel que soit son numéro', async () => {
    const { token, id } = await s.register('Bob')
    const add = (rowId, at, cl) => s.db.prepare("INSERT INTO drinks (id, user_id, day, at, name, cat, cl, abv) VALUES (?, ?, '2026-11-02', ?, 'Coca', 'soft', ?, 0)").run(rowId, id, at, cl)
    const t = Date.parse('2026-11-02T20:00:00+01:00')
    add(1_500_000, t, 33) // plus ancien d'une milliseconde, mais numéro bien plus grand
    add(10, t + 1, 25)
    const fav = (await s.call('GET', '/drinks/favorites', { token })).body
    assert.deepEqual(fav.map((f) => [f.name, f.cl, f.count]), [['Coca', 25, 2]])
  })
})

describe('résumé de soirée', () => {
  test('consos de la bande ce jour-là (pas les autres jours ni les autres bandes), eau et clopes', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const z = await s.register('Zoé', '123456', { group: false })
    await s.drink(a.token, '2026-11-02', SHOT, 2)
    await s.drink(b.token, '2026-11-02', { rating: 8 })
    await s.drink(b.token, '2026-11-01')
    await s.drink(z.token, '2026-11-02')
    await s.call('POST', '/extras', { token: a.token, body: { day: '2026-11-02', kind: 'eau' } })
    const r = await s.call('GET', '/night?day=2026-11-02', { token: a.token })
    assert.equal(r.status, 200)
    assert.equal(r.body.group, 'Test')
    assert.deepEqual(r.body.logs.map((d) => [d.user_name, d.name, d.units]), [['Alice', 'Shot', 1.3], ['Alice', 'Shot', 1.3], ['Bob', 'Pinte', 2]])
    assert.equal(r.body.logs[2].rating, 8)
    assert.deepEqual(r.body.extras, [{ user_id: a.id, eau: 1, clope: 0 }])
    assert.equal((await s.call('GET', '/night?day=hier', { token: a.token })).status, 400)
    assert.equal((await s.call('GET', '/night?day=2026-11-02', { token: z.token })).status, 409) // sans bande
  })
})

describe('classement', () => {
  test('tri par verres standard, détail par catégorie et nombre de consos', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    await s.drink(a.token, '2026-11-02', SHOT, 3) // 3,84
    await s.drink(b.token, '2026-11-02', {}, 2) // 4
    await s.drink(b.token, '2026-11-02', VIN) // 1,2
    const r = (await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })).body
    assert.deepEqual(r.map((x) => [x.name, x.total, x.count]), [['Bob', 5.2, 3], ['Alice', 3.8, 3]])
    assert.equal(r[0].biere, 4)
    assert.equal(r[0].vin, 1.2)
  })

  test('badge suspect au-delà de 30 verres standard dans une soirée', async () => {
    const a = await s.register('Alice')
    await s.drink(a.token, '2026-11-01', {}, 16) // 32
    await s.drink(a.token, '2026-11-02', {}, 15) // 30 : pile la limite, pas suspect
    const r = await s.call('GET', '/leaderboard?from=2026-11-01&to=2026-11-02', { token: a.token })
    assert.equal(r.body[0].suspect_days, 1)
    assert.equal(r.body[0].days, 2)
  })

  test('victoires : soirées gagnées, soirée en cours exclue, ex æquo tous gagnants', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    await s.drink(a.token, '2026-11-01', {}, 2)
    await s.drink(b.token, '2026-11-01', {}, 1)
    await s.drink(a.token, '2026-11-02', SHOT, 3)
    await s.drink(b.token, '2026-11-02', SHOT, 3)
    await s.drink(b.token, '2026-11-03', {}, 10)
    const r = await s.call('GET', '/leaderboard?from=2026-11-01&to=2026-11-03&winsBefore=2026-11-03', { token: a.token })
    assert.deepEqual(Object.fromEntries(r.body.map((x) => [x.name, x.wins])), { Alice: 2, Bob: 1 })
  })

  test('victoires : ex æquo au dixième près, comme à l’affichage (1,96 et 2 = « 2 » tous les deux)', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    await s.drink(a.token, '2026-11-01', { cl: 50, abv: 5 }) // 2
    await s.drink(b.token, '2026-11-01', { cl: 49, abv: 5 }) // 1,96
    const r = await s.call('GET', '/leaderboard?from=2026-11-01&to=2026-11-01&winsBefore=2026-11-02', { token: a.token })
    assert.deepEqual(Object.fromEntries(r.body.map((x) => [x.name, x.wins])), { Alice: 1, Bob: 1 })
  })

  test('classement : à égalité (ou à zéro), le plus couronné devant, puis l’ordre alphabétique', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Chloé')
    await s.drink(c.token, '2026-11-01', {}, 2) // Chloé gagne le 1er
    await s.drink(b.token, '2026-11-01', {})
    for (const t of [a.token, b.token, c.token]) await s.drink(t, '2026-11-02', { name: 'Coca', cat: 'soft', abv: 0 }) // actifs, 0 verre
    const r = await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02&winsBefore=2026-11-02', { token: a.token })
    assert.deepEqual(r.body.map((x) => [x.name, x.total, x.wins]), [['Chloé', 0, 1], ['Alice', 0, 0], ['Bob', 0, 0]])
  })

  test('journée sans alcool : la caféine départage (classement et couronne) ; un seul verre d’alcool suffit à reprendre la main', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const CAFE = { name: 'Café', cat: 'chaud', cl: 5, abv: 0 }
    await s.drink(a.token, '2026-11-01', CAFE)
    await s.drink(b.token, '2026-11-01', CAFE, 3)
    let r = await s.call('GET', '/leaderboard?from=2026-11-01&to=2026-11-01&winsBefore=2026-11-03', { token: a.token })
    assert.deepEqual(r.body.map((x) => [x.name, x.total, x.caffeine, x.caf_count, x.wins]), [['Bob', 0, 240, 3, 1], ['Alice', 0, 80, 1, 0]])
    // Le 2 : Bob reboit 3 cafés, mais Alice prend une bière → c'est l'alcool qui compte
    await s.drink(b.token, '2026-11-02', CAFE, 3)
    await s.drink(a.token, '2026-11-02', { cl: 25 })
    r = await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02&winsBefore=2026-11-03', { token: a.token })
    assert.deepEqual(r.body.map((x) => [x.name, x.wins]), [['Alice', 1], ['Bob', 1]])
    // Ceux qui n'ont pas bu d'alcool restent classés, dessous, à la caféine ; sans rien du tout, en dernier
    const c = await s.register('Chloé')
    await s.drink(c.token, '2026-11-02', { name: 'Thé', cat: 'chaud', cl: 25, abv: 0 })
    const d = await s.register('Dan')
    await s.drink(d.token, '2026-11-02', { name: 'Eau gazeuse', cat: 'soft', cl: 33, abv: 0 })
    r = await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })
    assert.deepEqual(r.body.map((x) => [x.name, x.total, x.caffeine]), [['Alice', 1, 0], ['Bob', 0, 240], ['Chloé', 0, 40], ['Dan', 0, 0]])
  })

  test('inactifs depuis 7 jours masqués, sauf moi ; période terminée = participants visibles', async () => {
    const me = await s.register('Moi')
    const active = await s.register('Actif')
    const ghost = await s.register('Fantome')
    await s.drink(active.token, '2026-11-01')
    await s.drink(ghost.token, '2026-10-15')
    const now = await s.call('GET', '/leaderboard?from=2000-01-01&to=2026-11-03&activeSince=2026-10-27&ended=0', { token: me.token })
    assert.deepEqual(now.body.map((x) => x.name).sort(), ['Actif', 'Moi'])
    const past = await s.call('GET', '/leaderboard?from=2026-10-15&to=2026-10-15&activeSince=2026-10-08&ended=1', { token: me.token })
    assert.ok(past.body.some((x) => x.name === 'Fantome'))
  })

  test('période invalide refusée', async () => {
    const { token } = await s.register('Bob')
    assert.equal((await s.call('GET', '/leaderboard?from=2026-11-01&to=2026-11-31', { token })).status, 400)
  })

  test('séries journalières par catégorie pour les graphes', async () => {
    const a = await s.register('Alice')
    await s.drink(a.token, '2026-11-02', {}, 2)
    await s.drink(a.token, '2026-11-02', SHOT)
    await s.drink(a.token, '2026-11-02', { name: 'Monster', cat: 'energy', cl: 50, abv: 0 })
    const r = await s.call('GET', '/series?from=2026-11-01&to=2026-11-03', { token: a.token })
    // Verres standard par catégorie alcoolisée (pas arrondis au dixième : le client les additionne), et nombre de
    // consos par catégorie (sans alcool compris)
    assert.deepEqual(r.body, [{
      user_id: a.id, day: '2026-11-02', biere: 4, vin: 0, fort: 1.28, shot: 0, cocktail: 0, autre: 0,
      n_biere: 2, n_vin: 0, n_fort: 1, n_shot: 0, n_cocktail: 0, n_autre: 0, n_energy: 1, n_soft: 0, n_chaud: 0,
      caf_biere: 0, caf_vin: 0, caf_fort: 0, caf_shot: 0, caf_cocktail: 0, caf_autre: 0, caf_energy: 160, caf_soft: 0, caf_chaud: 0,
      total: 5.28, count: 4, caffeine: 160,
    }])
  })
})

describe('fiche joueur', () => {
  test('stats depuis le début, record, victoires, préférées, détail d’une soirée', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    await s.drink(a.token, '2026-11-01', {}, 3) // 6
    await s.drink(a.token, '2026-11-02', SHOT, 2) // 2,56
    await s.drink(a.token, '2026-11-02', VIN) // 1,2
    await s.drink(b.token, '2026-11-02', {}, 3) // Bob gagne le 2
    const r = await s.call('GET', `/users/${a.id}/stats?day=2026-11-02&winsBefore=2026-11-03`, { token: b.token })
    assert.equal(r.status, 200)
    assert.equal(r.body.user.name, 'Alice')
    assert.equal(r.body.nights, 2)
    assert.equal(r.body.count, 6)
    assert.equal(r.body.units, 9.8)
    assert.equal(r.body.avg, 4.9)
    assert.deepEqual(r.body.record, { day: '2026-11-01', units: 6 })
    assert.equal(r.body.wins, 1)
    assert.equal(r.body.byCat.biere, 6)
    assert.deepEqual(r.body.top.map((t) => [t.name, t.count]), [['Pinte', 3], ['Shot', 2], ['Vin rouge', 1]])
    assert.deepEqual(r.body.recent.map((n) => n.day), ['2026-11-02', '2026-11-01'])
    assert.deepEqual(r.body.drinks.map((d) => d.name), ['Vin rouge', 'Shot', 'Shot'])
  })

  test('joueur sans conso, inconnu, date invalide', async () => {
    const a = await s.register('Alice')
    const r = await s.call('GET', `/users/${a.id}/stats`, { token: a.token })
    assert.deepEqual([r.body.nights, r.body.units, r.body.record, r.body.drinks], [0, 0, null, []])
    assert.equal((await s.call('GET', '/users/999/stats', { token: a.token })).status, 404)
    assert.equal((await s.call('GET', `/users/${a.id}/stats?day=hier`, { token: a.token })).status, 400)
  })
})

describe('onglet stats d’un profil', () => {
  test('par mois, catégorie, jour de la semaine, heure, plus longue série', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob', '123456', { group: false }) // hors bande : le profil reste public
    await s.drink(a.token, '2026-11-01', {}, 2) // dimanche
    await s.drink(a.token, '2026-11-02', SHOT) // lundi
    await s.drink(a.token, '2026-11-03', { name: 'Café', cat: 'chaud', cl: 10, abv: 0, caffeine: 90 }) // sans alcool : pas dans la série
    await s.drink(a.token, '2026-10-28', VIN) // mercredi
    await s.drink(a.token, '2026-08-10', VIN)
    const r = await s.call('GET', `/users/${a.id}/insights`, { token: b.token })
    assert.equal(r.status, 200)
    assert.equal(r.body.total, 6)
    assert.equal(r.body.months.length, 12)
    assert.deepEqual(r.body.months.at(-1), { month: '2026-11', units: 5.3, count: 4, caf: 90 })
    assert.deepEqual(r.body.months.at(-2), { month: '2026-10', units: 1.2, count: 1, caf: 0 })
    assert.deepEqual(r.body.months.at(-4), { month: '2026-08', units: 1.2, count: 1, caf: 0 })
    assert.deepEqual(r.body.cats.map((c) => [c.cat, c.count]), [['biere', 2], ['vin', 2], ['fort', 1], ['chaud', 1]])
    assert.equal(r.body.weekdays[6].count, 2) // dimanche
    assert.equal(r.body.weekdays[0].count, 2) // lundi (dont le 10 août)
    assert.equal(r.body.hours[12].count, 6) // horloge de test : midi à Paris
    assert.equal(r.body.streak, 2) // 1er et 2 ; le café du 3 ne compte pas
    assert.deepEqual(r.body.pause, { days: 78, from: '2026-08-11', current: false }) // du 10 août au 28 octobre
    assert.equal(r.body.curStreak, 2) // dernier verre hier : la série continue
    assert.deepEqual(r.body.trend.now, { units: 5.3, count: 4, days: 2, caf: 90, cafCount: 1, cafDays: 1 })
    assert.deepEqual(r.body.trend.before, { units: 0, count: 0, days: 0, caf: 0, cafCount: 0, cafDays: 0 })
    // Caféine : le seul café (le 3) fait le record et la moyenne ; premier café à midi (horloge de test)
    assert.deepEqual(r.body.caffeine, { total: 90, best: { day: '2026-11-03', mg: 90 }, perDay: 90, over: 0, first: 720 })
    assert.equal(r.body.cats.find((c) => c.cat === 'chaud').caf, 90)
    assert.equal(r.body.volume.litres, 1.4)
    assert.equal(r.body.calendar.length, 5)
    assert.equal(r.body.explore.distinct, 4)
    assert.equal(r.body.explore.favShare, 40) // 2 consos sur 5 d'alcool (le café ne compte pas)
    assert.deepEqual(r.body.rhythm, { first: 720, last: 720, perDay: 1.3 }) // midi
    assert.equal(r.body.band, null) // Bob ne voit pas Alice dans sa bande
    assert.equal((await s.call('GET', '/users/999/insights', { token: a.token })).status, 404)
    assert.equal((await s.call('GET', `/users/${a.id}/insights`)).status, 401)
  })
})

describe('stats d’un profil : bande, compagnons, notes', () => {
  test('compagnon de verre au même lieu le même jour, rang dans la bande, critique', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Chloé')
    await s.drink(a.token, '2026-11-01', { place: 'Le Bar', rating: 4 })
    await s.drink(b.token, '2026-11-01', { place: 'Le Bar', rating: 8 }, 3)
    await s.drink(a.token, '2026-11-02', { place: 'Le Bar' })
    await s.drink(b.token, '2026-11-02', { place: 'Le Bar' })
    await s.drink(c.token, '2026-11-02', SHOT)
    const r = (await s.call('GET', `/users/${a.id}/insights`, { token: c.token })).body
    assert.deepEqual(r.buddies.map((x) => [x.name, x.days]), [['Bob', 2]])
    assert.equal(r.places.distinct, 1)
    assert.equal(r.critic.avg, 4)
    assert.equal(r.critic.hist[3], 1)
    assert.equal(r.band.members, 3)
    assert.equal(r.band.rank, 2) // Bob devant (4 pintes contre 2)
    assert.deepEqual(r.band.cats.map((x) => [x.cat, x.rank, x.of]), [['biere', 2, 2]])
  })

  test('« Au travail » ne fait pas de compagnons de verre (chacun son boulot)', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    await s.drink(a.token, '2026-11-01', { place: 'Au travail' })
    await s.drink(b.token, '2026-11-01', { place: 'au travail' })
    const r = (await s.call('GET', `/users/${a.id}/insights`, { token: b.token })).body
    assert.deepEqual(r.buddies, [])
  })
})

describe('la carte', () => {
  const CHOUFFE = { name: 'Chouffe', cat: 'biere', cl: 33, abv: 8 }

  test('ajouter un produit : visible par tous, pas mis en favori', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const r = await s.call('POST', '/products', { token: a.token, body: CHOUFFE })
    assert.equal(r.status, 200)
    assert.equal(r.body.units, 2.1)
    assert.equal(r.body.created_by_name, 'Alice')
    assert.equal(r.body.fav, false)
    assert.deepEqual((await s.call('GET', '/products/favorites', { token: a.token })).body, [])
    const seenByBob = (await s.call('GET', '/products', { token: b.token })).body
    assert.deepEqual(seenByBob.map((p) => [p.name, p.fav, p.favs]), [['Chouffe', false, 0]])
  })

  test('une fiche par boisson : doublon refusé (même nom sans la casse, même degré), même dans un autre volume', async () => {
    const a = await s.register('Alice')
    const p = (await s.call('POST', '/products', { token: a.token, body: CHOUFFE })).body
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...CHOUFFE, name: 'chouffe' } })).status, 409)
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...CHOUFFE, cl: 50 } })).status, 409)
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...CHOUFFE, abv: 9 } })).status, 200) // autre degré : autre boisson
    // Le volume se choisit à chaque verre ; sans volume, celui de la fiche
    const pinte = await s.call('POST', '/drinks', { token: a.token, body: { day: '2026-11-02', product_id: p.id, cl: 50 } })
    assert.deepEqual([pinte.body.name, pinte.body.cl, pinte.body.product_id], ['Chouffe', 50, p.id])
    assert.equal((await s.call('POST', '/drinks', { token: a.token, body: { day: '2026-11-02', product_id: p.id } })).body.cl, 33)
    // Une conso libre du même nom et degré est rattachée à la fiche, quel que soit son volume
    assert.equal((await s.drink(a.token, '2026-11-02', { ...CHOUFFE, cl: 25 })).body.product_id, p.id)
    // Sur la carte : le volume proposé est celui de mon dernier verre (bière), le format de la fiche reste à part
    const b = await s.register('Bob')
    const of = async (t) => (await s.call('GET', '/products', { token: t })).body.find((x) => x.id === p.id)
    assert.deepEqual([(await of(a.token)).cl, (await of(a.token)).default_cl], [25, 33])
    assert.deepEqual([(await of(b.token)).cl, (await of(b.token)).default_cl], [33, 33])
    assert.equal((await of(a.token)).my_cl, 25)
    assert.equal((await of(b.token)).my_cl, null)
  })

  test('produit invalide refusé', async () => {
    const a = await s.register('Alice')
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...CHOUFFE, abv: -2 } })).status, 400)
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...CHOUFFE, name: '' } })).status, 400)
  })

  test('favoris : ajout, ordre d’ajout, retrait, idempotent', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const p1 = (await s.call('POST', '/products', { token: a.token, body: CHOUFFE })).body
    const p2 = (await s.call('POST', '/products', { token: a.token, body: { name: 'Ricard', cat: 'fort', cl: 2, abv: 45 } })).body
    s.clock.t += 1000
    await s.call('PUT', `/products/${p2.id}/fav`, { token: b.token })
    s.clock.t += 1000
    const r = await s.call('PUT', `/products/${p1.id}/fav`, { token: b.token })
    assert.equal(r.body.fav, true)
    assert.equal(r.body.favs, 1)
    await s.call('PUT', `/products/${p1.id}/fav`, { token: b.token })
    assert.deepEqual((await s.call('GET', '/products/favorites', { token: b.token })).body.map((p) => p.name), ['Ricard', 'Chouffe'])
    await s.call('DELETE', `/products/${p2.id}/fav`, { token: b.token })
    assert.deepEqual((await s.call('GET', '/products/favorites', { token: b.token })).body.map((p) => p.name), ['Chouffe'])
    assert.equal((await s.call('PUT', '/products/999/fav', { token: b.token })).status, 404)
  })

  test('retirer de la carte : seulement l’auteur, et ça disparaît des favoris de tous', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const p = (await s.call('POST', '/products', { token: a.token, body: CHOUFFE })).body
    await s.call('PUT', `/products/${p.id}/fav`, { token: b.token })
    assert.equal((await s.call('DELETE', `/products/${p.id}`, { token: b.token })).status, 403)
    assert.equal((await s.call('DELETE', `/products/${p.id}`, { token: a.token })).status, 200)
    assert.deepEqual((await s.call('GET', '/products/favorites', { token: b.token })).body, [])
  })
})

describe('admins', () => {
  const CHOUFFE = { name: 'Chouffe', cat: 'biere', cl: 33, abv: 8 }

  test('un admin (pseudo dans la config, sans la casse) peut retirer le produit de quelqu’un d’autre', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const a = await s2.register('Alice')
      const boss = await s2.register('Boss')
      assert.equal((await s2.call('GET', '/me', { token: boss.token })).body.user.is_admin, true)
      assert.equal((await s2.call('GET', '/me', { token: a.token })).body.user.is_admin, false)
      const p = (await s2.call('POST', '/products', { token: a.token, body: CHOUFFE })).body
      assert.equal((await s2.call('DELETE', `/products/${p.id}`, { token: boss.token })).status, 200)
    } finally {
      await s2.stop()
    }
  })

  test('le droit admin est attaché au compte : ni renommage ni pseudo libéré ne le donnent', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const a = await s2.register('Alice')
      // Se renommer en pseudo d'admin : refusé (avant comme après que le pseudo soit attribué)
      assert.equal((await s2.call('PATCH', '/me', { token: a.token, body: { name: 'Boss' } })).status, 409)
      const boss = await s2.register('Boss') // installation neuve : le premier « boss » devient admin
      assert.equal((await s2.call('GET', '/me', { token: boss.token })).body.user.is_admin, true)
      // L'admin change de pseudo : il reste admin, et « boss » reste réservé
      await s2.call('PATCH', '/me', { token: boss.token, body: { name: 'Patron' } })
      assert.equal((await s2.call('GET', '/me', { token: boss.token })).body.user.is_admin, true)
      assert.equal((await s2.call('POST', '/register', { body: { name: 'boss', pin: '123456' } })).status, 409)
      assert.equal((await s2.call('PATCH', '/me', { token: a.token, body: { name: 'BOSS' } })).status, 409)
      // Il peut reprendre son pseudo d'origine
      assert.equal((await s2.call('PATCH', '/me', { token: boss.token, body: { name: 'Boss' } })).status, 200)
      // Compte supprimé : le pseudo reste réservé, personne ne récupère le droit
      await s2.call('DELETE', '/me', { token: boss.token, body: { pin: '123456' } })
      assert.equal((await s2.call('POST', '/register', { body: { name: 'Boss', pin: '123456' } })).status, 409)
    } finally {
      await s2.stop()
    }
  })
})

describe('bandes', () => {
  test('créer, rejoindre par code, classement entre membres de la bande seulement', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const b = await s.register('Bob', '123456', { group: false })
    const c = await s.register('Chloé', '123456', { group: false })
    assert.equal((await s.call('GET', '/users', { token: a.token })).body.code, 'NO_GROUP')
    const g = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Les Pochtrons' } })).body
    assert.match(g.code, /^[A-Z2-9]{6}$/)
    assert.equal((await s.call('POST', '/groups/join', { token: b.token, body: { code: g.code.toLowerCase() } })).body.members, 2)
    assert.equal((await s.call('POST', '/groups/join', { token: c.token, body: { code: 'ZZZZZZ' } })).status, 404)
    await s.call('POST', '/groups', { token: c.token, body: { name: 'Solo' } })
    await s.drink(c.token, '2026-11-02', {}, 5)
    await s.drink(b.token, '2026-11-02')
    const lb = (await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })).body
    assert.deepEqual(lb.map((r) => r.name), ['Bob', 'Alice'])
    // Le profil de Chloé reste visible (recherche), mais marqué hors bande
    assert.equal((await s.call('GET', `/users/${c.id}/stats`, { token: a.token })).body.inBand, false)
  })

  test('sans bande (solo) : on boit, on voit sa fiche et celle des autres (hors bande), pas le classement', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const b = await s.register('Bob', '123456', { group: false })
    assert.equal((await s.drink(a.token, '2026-11-02')).status, 200)
    const me = await s.call('GET', `/users/${a.id}/stats?day=2026-11-02`, { token: a.token })
    assert.equal(me.status, 200)
    assert.deepEqual([me.body.units, me.body.wins, me.body.drinks.length], [2, 0, 1])
    const other = await s.call('GET', `/users/${b.id}/stats`, { token: a.token })
    assert.deepEqual([other.status, other.body.inBand], [200, false])
    assert.equal((await s.call('GET', '/users/9999/stats', { token: a.token })).status, 404)
    assert.equal((await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })).body.code, 'NO_GROUP')
  })

  test('inscription avec un code de bande ; code inconnu refusé', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const g = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Bar' } })).body
    const r = await s.call('POST', '/register', { body: { name: 'Bob', pin: '123456', group: g.code } })
    assert.deepEqual((await s.call('GET', '/groups', { token: r.body.token })).body.map((x) => x.name), ['Bar'])
    assert.equal((await s.call('POST', '/register', { body: { name: 'Zed', pin: '123456', group: 'NOPE00' } })).status, 404)
  })

  test('en-tête X-Group : choisir sa bande, refusé si on n’en est pas', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const b = await s.register('Bob', '123456', { group: false })
    const g1 = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Un' } })).body
    const g2 = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Deux' } })).body
    await s.call('POST', '/groups/join', { token: b.token, body: { code: g2.code } })
    const users = (id) => s.call('GET', '/users', { token: a.token, headers: { 'X-Group': String(id) } })
    assert.deepEqual((await users(g1.id)).body.map((u) => u.name), ['Alice'])
    assert.deepEqual((await users(g2.id)).body.map((u) => u.name), ['Alice', 'Bob'])
    assert.equal((await s.call('GET', '/users', { token: b.token, headers: { 'X-Group': String(g1.id) } })).status, 409)
  })

  test('une seule carte pour tout le monde, quelle que soit la bande (et même en solo)', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const solo = await s.register('Solo', '123456', { group: false })
    const g1 = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Un' } })).body
    const g2 = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Deux' } })).body
    const add = (g) => s.call('POST', '/products', { token: a.token, headers: { 'X-Group': String(g.id) }, body: SHOT })
    assert.equal((await add(g1)).status, 200)
    assert.equal((await add(g2)).status, 409) // déjà sur la carte commune
    const list = (await s.call('GET', '/products', { token: a.token, headers: { 'X-Group': String(g2.id) } })).body
    assert.equal(list.length, 1)
    assert.deepEqual((await s.call('GET', '/products', { token: solo.token })).body.map((p) => p.name), ['Shot'])
    assert.equal((await s.call('PUT', `/products/${list[0].id}/fav`, { token: solo.token })).status, 200)
    assert.deepEqual((await s.call('GET', '/products/favorites', { token: solo.token })).body.map((p) => p.name), ['Shot'])
  })

  test('quitter : le patron passe la main, la bande vide disparaît', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    const b = await s.register('Bob', '123456', { group: false })
    const g = (await s.call('POST', '/groups', { token: a.token, body: { name: 'Bar' } })).body
    await s.call('POST', '/groups/join', { token: b.token, body: { code: g.code } })
    await s.call('DELETE', `/groups/${g.id}/members/me`, { token: a.token })
    assert.equal((await s.call('GET', '/groups', { token: b.token })).body[0].owner_id, b.id)
    await s.call('DELETE', `/groups/${g.id}/members/me`, { token: b.token })
    assert.equal((await s.call('POST', '/groups/join', { token: a.token, body: { code: g.code } })).status, 404)
  })
})

describe('eau et clopes', () => {
  test('comptées à part, hors score, visibles au classement et dans la fiche', async () => {
    const a = await s.register('Alice')
    await s.drink(a.token, '2026-11-02')
    const e = await s.call('POST', '/extras', { token: a.token, body: { day: '2026-11-02', kind: 'eau' } })
    assert.equal(e.body.count, 1)
    await s.call('POST', '/extras', { token: a.token, body: { day: '2026-11-02', kind: 'clope' } })
    await s.call('POST', '/extras', { token: a.token, body: { day: '2026-11-02', kind: 'clope' } })
    const lb = (await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })).body[0]
    assert.deepEqual([lb.total, lb.eau, lb.clope], [2, 1, 2])
    const st = (await s.call('GET', `/users/${a.id}/stats?day=2026-11-02`, { token: a.token })).body
    assert.deepEqual([st.eau, st.clope, st.tonight.clope], [1, 2, 2])
    assert.equal((await s.call('DELETE', `/extras/${e.body.id}`, { token: a.token })).status, 200)
    assert.equal((await s.call('GET', '/extras/me?from=2026-11-02&to=2026-11-02', { token: a.token })).body.length, 2)
  })

  test('type inconnu refusé', async () => {
    const a = await s.register('Alice')
    assert.equal((await s.call('POST', '/extras', { token: a.token, body: { day: '2026-11-02', kind: 'joint' } })).status, 400)
  })
})

describe('badges', () => {
  test('débloqués renvoyés à l’ajout (une seule fois), liste complète dans la fiche', async () => {
    const a = await s.register('Alice')
    s.clock.t = Date.parse('2026-11-02T21:00:00+01:00') // 21h : pas d'« apéro dès midi »
    const first = await s.drink(a.token, '2026-11-02')
    assert.deepEqual(first.body.badges.map((b) => b.key), ['premiere'])
    assert.deepEqual((await s.drink(a.token, '2026-11-02')).body.badges, [])
    await s.drink(a.token, '2026-11-02', {}, 2)
    const fifth = await s.drink(a.token, '2026-11-02') // horloge figée : 5 verres « en même temps »
    assert.ok(fifth.body.badges.some((b) => b.key === 'tournee'))
    const st = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.ok(st.badges.find((b) => b.key === 'tournee').got)
    assert.equal(st.badges.find((b) => b.key === 'chameau').got, false)
    // Secrets pas encore obtenus : rien de dévoilé ; rubriques fournies
    const secret = st.badges.find((b) => b.key === 'vendredi13')
    assert.deepEqual([secret.label, secret.desc, secret.got], ['???', 'Badge secret', false])
    assert.ok(st.badgeGroups.some((g) => g.key === 'secret'))
  })

  test('palier : le profil compte les mêmes succès que /ranks (même reperdus)', async () => {
    const a = await s.register('Alice')
    const first = await s.drink(a.token, '2026-11-02')
    await s.call('DELETE', `/drinks/${first.body.id}`, { token: a.token }) // plus aucune conso : « premiere » reperdu
    const st = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.ok(st.badges.find((b) => b.key === 'premiere').got)
    const ranks = (await s.call('GET', '/ranks', { token: a.token })).body
    assert.equal(st.badges.filter((b) => b.got).length, ranks.counts[a.id])
    assert.equal(st.badges.length, ranks.total)
  })
})

describe('logis (un chez-soi à plusieurs)', () => {
  const placeOf = async (token, id) => (await s.call('GET', '/places', { token })).body.find((p) => p.id === id)
  const notifsOf = async (token) => (await s.call('GET', '/notifications', { token })).body.items

  test('invitation, fusion des verres, un seul lieu pour les visiteurs, nom, départ', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Carol')
    const home = (await s.drink(a.token, '2026-11-01', { place: 'Chez moi' })).body.place_id
    const bobOld = (await s.drink(b.token, '2026-11-01', { place: 'Chez moi' })).body
    const carolAtBob = (await s.drink(c.token, '2026-11-01', { place: 'Chez Bob' })).body
    assert.equal(carolAtBob.place_id, bobOld.place_id)

    // Alice invite Bob : il a une notif (avec ses 2 verres « Chez moi » à fusionner) et accepte en fusionnant
    assert.equal((await s.call('POST', '/home/invites', { token: a.token, body: { name: 'personne' } })).status, 404)
    assert.equal((await s.call('POST', '/home/invites', { token: a.token, body: { name: 'alice' } })).status, 400)
    assert.equal((await s.call('POST', '/home/invites', { token: a.token, body: { name: 'bob' } })).body.place_id, home)
    const inv = (await notifsOf(b.token)).find((n) => n.kind === 'home_invite')
    assert.deepEqual([inv.actor_id, inv.detail, inv.home_drinks], [a.id, 'Chez Alice', 2])
    assert.equal((await s.call('POST', `/home/invites/from/${a.id}/accept`, { token: b.token, body: { merge: true } })).body.place_id, home)
    assert.equal((await notifsOf(b.token)).some((n) => n.kind === 'home_invite'), false)
    assert.ok((await notifsOf(a.token)).some((n) => n.kind === 'home_accept' && n.actor_id === b.id))
    assert.equal((await s.call('POST', `/home/invites/from/${a.id}/accept`, { token: b.token, body: {} })).status, 404) // déjà utilisée

    // Les verres d'avant (de Bob et de son invitée) sont au logis ; chacun des deux le voit « Chez moi »
    const logOf = async (token, id) => (await s.call('GET', `/drinks/${id}`, { token })).body
    assert.deepEqual([(await logOf(b.token, bobOld.id)).place_id, (await logOf(b.token, bobOld.id)).place], [home, 'Chez moi'])
    assert.equal((await logOf(c.token, carolAtBob.id)).place, 'Chez Alice et Bob')
    // Carol : un seul lieu, qu'elle tape « Chez Bob », « Chez Alice » ou choisisse la puce « Chez Alice et Bob »
    for (const place of ['Chez Bob', 'chez alice']) assert.equal((await s.drink(c.token, '2026-11-02', { place })).body.place_id, home)
    assert.equal((await s.drink(c.token, '2026-11-02', { place: 'Chez Alice et Bob', place_id: home })).body.place_id, home)
    assert.deepEqual((await s.call('GET', '/drinks/places', { token: c.token })).body.filter((p) => p.home).map((p) => p.place), ['Chez Alice et Bob'])

    // Page du lieu : les habitants ; la position est montrée à Bob aussi, qui peut le modifier
    const page = (await s.call('GET', `/places/${home}`, { token: b.token })).body
    assert.deepEqual([page.household.members.map((m) => m.name), page.household.lives, page.mine], [['Alice', 'Bob'], true, true])
    assert.equal((await s.call('GET', `/places/${home}`, { token: c.token })).body.household.invites, undefined)
    assert.equal((await s.call('PATCH', `/places/${home}`, { token: b.token, body: { lat: 45.7, lng: 4.8, name: 'La coloc' } })).status, 200)
    assert.deepEqual([(await placeOf(a.token, home)).lat, (await placeOf(c.token, home)).lat], [45.7, null])
    assert.equal((await placeOf(c.token, home)).name, 'La coloc')
    assert.equal((await s.call('GET', `/places/${home}`, { token: a.token })).body.household.custom_name, 'La coloc')

    // Alice déménage : le logis reste à Bob (avec ses verres à elle), son prochain « Chez moi » est un nouveau lieu
    assert.equal((await s.call('POST', '/home/leave', { token: a.token })).status, 200)
    assert.equal((await s.call('POST', '/home/leave', { token: b.token })).status, 400) // seul : rien à quitter
    const aNew = (await s.drink(a.token, '2026-11-03', { place: 'Chez moi' })).body.place_id
    assert.notEqual(aNew, home)
    await s.call('PATCH', `/places/${home}`, { token: b.token, body: { name: '' } })
    assert.equal((await placeOf(a.token, home)).name, 'Chez Bob')
    assert.equal((await s.call('PATCH', `/places/${home}`, { token: a.token, body: { name: 'Chez moi' } })).status, 403)
  })

  test('sans fusion : l’ancien chez-soi garde son historique ; refuser, annuler, compte supprimé', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Carol')
    const d = await s.register('Dan')
    const danOld = (await s.drink(d.token, '2026-11-01', { place: 'Chez moi' })).body.place_id
    // Un chez-soi sans aucun verre, quitté pour un logis : supprimé (pas d'« ancien chez-soi » vide visible de tous)
    const empty = (await s.call('POST', '/home', { token: b.token })).body.place_id
    await s.call('POST', '/home/invites', { token: c.token, body: { name: 'Bob' } })
    await s.call('POST', `/home/invites/from/${c.id}/accept`, { token: b.token, body: { merge: false } })
    assert.equal(s.db.prepare('SELECT 1 FROM places WHERE id = ?').get(empty), undefined)
    await s.call('POST', '/home/leave', { token: b.token })
    // Inviter sans avoir encore de chez-soi : il est créé
    const home = (await s.call('POST', '/home/invites', { token: a.token, body: { name: 'Dan' } })).body.place_id
    await s.call('POST', `/home/invites/from/${a.id}/accept`, { token: d.token, body: { merge: false } })
    assert.equal((await placeOf(d.token, danOld)).name, 'Mon ancien chez-moi')
    assert.equal((await placeOf(c.token, danOld)).name, 'Ancien chez Dan')
    assert.equal((await s.drink(d.token, '2026-11-02', { place: 'Chez moi' })).body.place_id, home)

    // Bob refuse ; Carol voit son invitation annulée par Dan (un autre habitant)
    await s.call('POST', '/home/invites', { token: a.token, body: { name: 'Bob' } })
    assert.equal((await s.call('DELETE', `/home/invites/from/${a.id}`, { token: b.token })).status, 200)
    assert.equal((await s.call('POST', `/home/invites/from/${a.id}/accept`, { token: b.token, body: {} })).status, 404)
    await s.call('POST', '/home/invites', { token: a.token, body: { name: 'Carol' } })
    assert.deepEqual((await s.call('GET', `/places/${home}`, { token: d.token })).body.household.invites.map((u) => u.name), ['Carol'])
    assert.equal((await s.call('DELETE', `/home/invites/${c.id}`, { token: d.token })).status, 200)
    assert.equal((await notifsOf(c.token)).some((n) => n.kind === 'home_invite'), false)

    // Alice (qui l'a ouvert) supprime son compte : le logis reste à Dan
    await s.call('DELETE', '/me', { token: a.token, body: { pin: '123456' } })
    assert.equal((await placeOf(d.token, home)).name, 'Chez moi')
    assert.equal((await placeOf(c.token, home)).name, 'Chez Dan')
  })
})

describe('modifier un produit', () => {
  test('auteur seulement (le patron de la bande non) ; doublon refusé', async () => {
    const owner = await s.register('Patron') // crée la bande de test
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const p = (await s.call('POST', '/products', { token: a.token, body: { name: 'Chouffe', cat: 'biere', cl: 33, abv: 7 } })).body
    await s.call('POST', '/products', { token: a.token, body: { name: 'Leffe', cat: 'biere', cl: 33, abv: 6.6 } })
    const fix = { name: 'Chouffe', cat: 'biere', cl: 33, abv: 8 }
    assert.equal((await s.call('PATCH', `/products/${p.id}`, { token: b.token, body: fix })).status, 403)
    const r = await s.call('PATCH', `/products/${p.id}`, { token: a.token, body: fix })
    assert.equal(r.body.abv, 8)
    assert.equal(r.body.units, 2.1)
    assert.equal((await s.call('PATCH', `/products/${p.id}`, { token: owner.token, body: { ...fix, name: 'Chouffe Houblon' } })).status, 403)
    assert.equal((await s.call('PATCH', `/products/${p.id}`, { token: a.token, body: { name: 'Leffe', cat: 'biere', cl: 33, abv: 6.6 } })).status, 409)
  })
})

describe('migration', () => {
  test('carte et joueurs d’avant les bandes : tout le monde rejoint « La bande »', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-test-'))
    const file = path.join(dir, 'old.db')
    const old = new DatabaseSync(file)
    old.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        pin_hash TEXT NOT NULL, avatar TEXT, avatar_v INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE, cat TEXT NOT NULL,
        cl REAL NOT NULL, abv REAL NOT NULL, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (name, cl, abv));
      CREATE TABLE product_favs (user_id INTEGER NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, PRIMARY KEY (user_id, product_id));
      INSERT INTO users (name, pin_hash) VALUES ('Vieux', 'x:y'), ('Vieille', 'x:y');
      INSERT INTO products (name, cat, cl, abv, created_by) VALUES ('Chouffe', 'biere', 33, 8, 1);
      INSERT INTO product_favs VALUES (2, 1, 0);
    `)
    old.close()
    const { db, close } = createApp({ dbPath: file })
    try {
      const g = db.prepare('SELECT * FROM groups').get()
      assert.equal(g.name, 'La bande')
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?').get(g.id).n, 2)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 1) // la carte reste, commune
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM product_favs').get().n, 1) // favoris conservés
    } finally {
      close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('une carte par bande → une carte commune : doublons fusionnés, favoris suivis', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-test-'))
    const file = path.join(dir, 'bandes.db')
    createApp({ dbPath: file }).close() // schéma actuel, puis on remet l'ancienne table products
    const old = new DatabaseSync(file)
    old.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO users (name, pin_hash) VALUES ('A', 'x:y'), ('B', 'x:y');
      INSERT INTO groups (name, code, owner_id) VALUES ('Un', 'AAAAAA', 1), ('Deux', 'BBBBBB', 2);
      DROP TABLE products;
      CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
        cat TEXT NOT NULL, cl REAL NOT NULL, abv REAL NOT NULL, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (group_id, name, cl, abv));
      INSERT INTO products (group_id, name, cat, cl, abv, created_by) VALUES
        (1, 'Chouffe', 'biere', 33, 8, 1), (1, 'Ricard', 'fort', 2, 45, 1), (2, 'chouffe', 'biere', 33, 8, 2);
      INSERT INTO product_favs VALUES (1, 1, 5), (1, 3, 9), (2, 3, 7);
    `)
    old.close()
    const { db, close } = createApp({ dbPath: file })
    try {
      const cols = db.prepare('PRAGMA table_info(products)').all().map((c) => c.name)
      assert.ok(!cols.includes('group_id'))
      assert.deepEqual(db.prepare('SELECT id, name FROM products ORDER BY id').all().map((r) => ({ ...r })), [
        { id: 1, name: 'Chouffe' }, { id: 2, name: 'Ricard' },
      ])
      assert.deepEqual(db.prepare('SELECT user_id, product_id, created_at FROM product_favs ORDER BY user_id').all().map((r) => ({ ...r })), [
        { user_id: 1, product_id: 1, created_at: 5 }, { user_id: 2, product_id: 1, created_at: 7 },
      ])
    } finally {
      close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ancienne table entries (compteurs) convertie en consos', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-test-'))
    const file = path.join(dir, 'old.db')
    const old = new DatabaseSync(file)
    old.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        pin_hash TEXT NOT NULL, avatar TEXT, avatar_v INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE entries (user_id INTEGER NOT NULL, day TEXT NOT NULL, updated_at TEXT, biere INTEGER NOT NULL DEFAULT 0,
        pinte INTEGER NOT NULL DEFAULT 0, vin INTEGER NOT NULL DEFAULT 0, shot INTEGER NOT NULL DEFAULT 0,
        cocktail INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day));
      INSERT INTO users (name, pin_hash) VALUES ('Vieux', 'x:y');
      INSERT INTO entries (user_id, day, pinte, shot) VALUES (1, '2026-10-01', 2, 1);
    `)
    old.close()
    const { db, close } = createApp({ dbPath: file })
    try {
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entries'").get(), undefined)
      const rows = db.prepare('SELECT name, cat, cl, abv FROM drinks ORDER BY id').all().map((r) => [r.name, r.cat, r.cl, r.abv])
      assert.deepEqual(rows, [['Pinte', 'biere', 50, 5], ['Pinte', 'biere', 50, 5], ['Shot', 'shot', 3, 40]])
    } finally {
      close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('profil', () => {
  test('changer de pseudo (pris / OK)', async () => {
    const { token } = await s.register('Bob')
    await s.register('Alice')
    assert.equal((await s.call('PATCH', '/me', { token, body: { name: 'alice' } })).status, 409)
    assert.equal((await s.call('PATCH', '/me', { token, body: { name: 'Bobby' } })).body.user.name, 'Bobby')
  })

  test('changer de PIN déconnecte les autres appareils', async () => {
    const { token } = await s.register('Bob', '123456')
    const other = (await s.call('POST', '/login', { body: { name: 'Bob', pin: '123456' } })).body.token
    assert.equal((await s.call('PUT', '/me/pin', { token, body: { current: '000000', next: '555555' } })).status, 403)
    assert.equal((await s.call('PUT', '/me/pin', { token, body: { current: '123456', next: '555555' } })).status, 200)
    assert.equal((await s.call('GET', '/me', { token })).status, 200)
    assert.equal((await s.call('GET', '/me', { token: other })).status, 401)
    assert.equal((await s.call('POST', '/login', { body: { name: 'Bob', pin: '555555' } })).status, 200)
  })

  test('photo : envoi, lecture publique en cache, suppression', async () => {
    const { token, id } = await s.register('Bob')
    assert.equal((await s.call('PUT', '/me/avatar', { token, body: { dataUrl: 'javascript:alert(1)' } })).status, 400)
    const up = await s.call('PUT', '/me/avatar', { token, body: { dataUrl: PNG } })
    assert.ok(up.body.avatar_v > 0)
    const img = await s.call('GET', `/avatar/${id}`)
    assert.equal(img.status, 200)
    assert.equal(img.headers.get('content-type'), 'image/png')
    assert.match(img.headers.get('cache-control'), /immutable/)
    await s.call('DELETE', '/me/avatar', { token })
    assert.equal((await s.call('GET', `/avatar/${id}`)).status, 404)
  })
})

describe('journal : note, avis, photo', () => {
  const MONSTER = { name: 'Monster Ultra', cat: 'energy', cl: 50, abv: 0 }

  test('conso notée avec avis et photo, complétée après coup, photo servie par sa clé', async () => {
    const a = await s.register('Alice')
    const r = await s.drink(a.token, '2026-11-02', { rating: 8, review: 'Bien fraîche', photo: PNG })
    assert.equal(r.status, 200)
    assert.equal(r.body.rating, 8)
    assert.equal(r.body.review, 'Bien fraîche')
    assert.match(r.body.photo_key, /^[0-9a-f]{24}$/)
    assert.equal(r.body.photo, undefined) // la photo elle-même n'est pas renvoyée
    const img = await fetch(s.base + `/photos/${r.body.photo_key}`)
    assert.equal(img.status, 200)
    assert.equal(img.headers.get('content-type'), 'image/png')
    assert.equal((await s.call('GET', '/photos/inconnue')).status, 404)

    const b = await s.register('Bob')
    assert.equal((await s.call('PATCH', `/drinks/${r.body.id}`, { token: b.token, body: { rating: 1 } })).status, 404)
    const p = await s.call('PATCH', `/drinks/${r.body.id}`, { token: a.token, body: { rating: 3, photo: null, day: '2026-11-01' } })
    assert.equal(p.status, 200)
    assert.deepEqual([p.body.rating, p.body.review, p.body.photo_key, p.body.day], [3, 'Bien fraîche', null, '2026-11-01'])
    assert.equal((await fetch(s.base + `/photos/${r.body.photo_key}`)).status, 404) // ancienne photo plus servie
    assert.equal((await s.call('PATCH', `/drinks/${r.body.id}`, { token: a.token, body: { rating: 12 } })).status, 400)
  })

  test('sans alcool (Monster) : noté, dans le fil, mais hors score', async () => {
    const a = await s.register('Alice')
    await s.drink(a.token, '2026-11-02', { ...MONSTER, rating: 9 })
    await s.drink(a.token, '2026-11-02')
    const lb = (await s.call('GET', '/leaderboard?from=2026-11-02&to=2026-11-02', { token: a.token })).body
    assert.deepEqual([lb[0].total, lb[0].count], [2, 1])
    const feed = (await s.call('GET', '/feed', { token: a.token })).body
    assert.deepEqual(feed.items.filter(drinksOnly).map((d) => d.name), ['Pinte', 'Monster Ultra'])
    const stats = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.deepEqual([stats.units, stats.count, stats.rated], [2, 1, 1])
  })

  test('fil de la bande : membres seulement, pagination par curseur', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Chloé', '123456', { group: false })
    for (let i = 0; i < 5; i++) {
      s.clock.t += 60e3
      await s.drink(i % 2 ? b.token : a.token, '2026-11-03', { name: `Bière ${i}` })
    }
    await s.drink(c.token, '2026-11-03', { name: 'Secrète' })
    const p1 = (await s.call('GET', '/feed?limit=3', { token: a.token })).body
    assert.deepEqual(p1.items.filter(drinksOnly).map((d) => [d.name, d.user_name]), [['Bière 4', 'Alice'], ['Bière 3', 'Bob'], ['Bière 2', 'Alice']])
    const p2 = (await s.call('GET', `/feed?limit=3&before=${p1.next}`, { token: a.token })).body
    assert.deepEqual(p2.items.filter(drinksOnly).map((d) => d.name), ['Bière 1', 'Bière 0'])
    assert.equal(p2.next, null)
    // Succès (« Premier verre » d'Alice et de Bob) : chacun une seule fois sur l'ensemble des pages
    const unlocked = [...p1.items, ...p2.items].filter((x) => x.kind === 'badges').map((x) => x.user_name).sort()
    assert.deepEqual(unlocked, ['Alice', 'Bob'])
    // Chloé, seule : son propre fil
    assert.deepEqual((await s.call('GET', '/feed', { token: c.token })).body.items.filter(drinksOnly).map((d) => d.name), ['Secrète'])
  })

  test('journal : par soirée, plus récentes d’abord, visible hors bande', async () => {
    const a = await s.register('Alice')
    const c = await s.register('Chloé', '123456', { group: false })
    await s.drink(a.token, '2026-10-30', { name: 'Vieille' })
    await s.drink(a.token, '2026-11-02', { name: 'Récente' })
    const d = (await s.call('GET', `/users/${a.id}/diary?limit=1`, { token: a.token })).body
    assert.deepEqual([d.items.map((x) => x.name), d.more], [['Récente'], true])
    const d2 = (await s.call('GET', `/users/${a.id}/diary?limit=1&offset=1`, { token: a.token })).body
    assert.deepEqual([d2.items.map((x) => x.name), d2.more], [['Vieille'], false])
    assert.equal((await s.call('GET', `/users/${a.id}/diary`, { token: c.token })).body.items.length, 2)
    assert.equal((await s.call('GET', '/users/9999/diary', { token: c.token })).status, 404)
  })

  test('fiche produit : consos rattachées, note moyenne, répartition, avis des potes seulement', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const c = await s.register('Chloé', '123456', { group: false })
    // Bue avant d'être sur la carte : rattachée quand on l'ajoute
    await s.drink(a.token, '2026-11-01', { ...MONSTER, rating: 6 })
    const p = (await s.call('POST', '/products', { token: a.token, body: MONSTER })).body
    await s.drink(b.token, '2026-11-02', { product_id: p.id, rating: 10, review: 'La meilleure' })
    await s.drink(c.token, '2026-11-02', { product_id: p.id, rating: 2, review: 'Bof' })
    const f = (await s.call('GET', `/products/${p.id}`, { token: a.token })).body
    assert.deepEqual([f.logs, f.drinkers, f.rating, f.ratings, f.mine], [3, 3, 6, 3, 1])
    assert.deepEqual([f.hist[1], f.hist[5], f.hist[9]], [1, 1, 1])
    assert.deepEqual(f.reviews.map((r) => r.user_name), ['Bob', 'Alice']) // Chloé n'est pas dans ma bande
    assert.equal((await s.call('GET', '/products/9999', { token: a.token })).status, 404)
    const list = (await s.call('GET', '/products', { token: a.token })).body
    assert.equal(list[0].rating, 6)
  })

  test('top 4 : 4 places, produits de la carte, sans doublon, visible dans la fiche', async () => {
    const a = await s.register('Alice')
    const p1 = (await s.call('POST', '/products', { token: a.token, body: MONSTER })).body
    const p2 = (await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Chouffe', abv: 8 } })).body
    assert.equal((await s.call('PUT', '/me/tops', { token: a.token, body: { slots: [p1.id] } })).status, 400)
    assert.equal((await s.call('PUT', '/me/tops', { token: a.token, body: { slots: [p1.id, p1.id, null, null] } })).status, 400)
    assert.equal((await s.call('PUT', '/me/tops', { token: a.token, body: { slots: [9999, null, null, null] } })).status, 404)
    assert.equal((await s.call('PUT', '/me/tops', { token: a.token, body: { slots: [null, p2.id, null, p1.id] } })).status, 200)
    const tops = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body.tops
    assert.deepEqual(tops.map((t) => t?.name ?? null), [null, 'Chouffe', null, 'Monster Ultra'])
    // Produit retiré de la carte : sa place se libère
    await s.call('DELETE', `/products/${p2.id}`, { token: a.token })
    assert.deepEqual((await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body.tops.map((t) => t?.name ?? null), [null, null, null, 'Monster Ultra'])
  })
})

describe('photos de la carte', () => {
  test('à la création, puis : tout le monde peut en mettre une s’il n’y en a pas, seul l’auteur la change', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const withPhoto = (await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Chouffe', photo: PNG } })).body
    assert.match(withPhoto.photo_key, /^[0-9a-f]{24}$/)
    assert.equal((await fetch(s.base + `/photos/${withPhoto.photo_key}`)).status, 200)
    const bare = (await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Leffe' } })).body
    assert.equal(bare.photo_key, null)
    // Bob ajoute la photo manquante
    const r = await s.call('PUT', `/products/${bare.id}/photo`, { token: b.token, body: { photo: PNG } })
    assert.equal(r.status, 200)
    assert.ok(r.body.photo_key)
    // …mais ne peut ni la changer ni la retirer ; Alice (l'autrice) oui
    assert.equal((await s.call('PUT', `/products/${bare.id}/photo`, { token: b.token, body: { photo: PNG } })).status, 403)
    assert.equal((await s.call('PUT', `/products/${bare.id}/photo`, { token: b.token, body: { photo: null } })).status, 403)
    assert.equal((await s.call('PUT', `/products/${bare.id}/photo`, { token: a.token, body: { photo: null } })).body.photo_key, null)
    assert.equal((await s.call('PUT', `/products/${bare.id}/photo`, { token: a.token, body: { photo: 'pas une image' } })).status, 400)
  })
})

describe('boissons d’un profil', () => {
  test('regroupées (sans la casse), compteurs, note moyenne, avis ; détail d’une boisson ; visible hors bande', async () => {
    const a = await s.register('Alice')
    const c = await s.register('Chloé', '123456', { group: false })
    await s.drink(a.token, '2026-10-30', { name: 'Chouffe', abv: 8, rating: 8, review: 'Top' })
    await s.drink(a.token, '2026-11-02', { name: 'chouffe', abv: 8, rating: 6 })
    await s.drink(a.token, '2026-11-02', { name: 'Chouffe', abv: 8 })
    await s.drink(a.token, '2026-11-02', SHOT)
    const list = (await s.call('GET', `/users/${a.id}/drinks`, { token: a.token })).body
    assert.equal(list.length, 2)
    const ch = list[0]
    assert.deepEqual([ch.count, ch.rating, ch.ratings, ch.reviews, ch.first_day, ch.last_day, ch.units], [3, 7, 2, 1, '2026-10-30', '2026-11-02', 9.6])
    const logs = (await s.call('GET', `/users/${a.id}/drinks/logs?name=Chouffe&cl=50&abv=8`, { token: a.token })).body
    assert.equal(logs.length, 3)
    assert.equal(logs.at(-1).review, 'Top')
    assert.equal((await s.call('GET', `/users/${a.id}/drinks`, { token: c.token })).body.length, 2)
    assert.equal((await s.call('GET', `/users/${a.id}/drinks/logs?name=Chouffe`, { token: a.token })).status, 400)
  })
  test('une boisson de la carte reste une seule ligne même si volume ou degré diffèrent entre les consos', async () => {
    const a = await s.register('Alice')
    const p = (await s.call('POST', '/products', { token: a.token, body: { name: 'Russe noir', cat: 'cocktail', cl: 8, abv: 30 } })).body
    // Une vieille conso saisie avant que la fiche ne soit corrigée (6 cl à 18,6 %)
    const old = (await s.drink(a.token, '2026-11-01', { product_id: p.id, cl: 6 })).body.id
    s.db.prepare('UPDATE drinks SET abv = 18.6 WHERE id = ?').run(old)
    await s.drink(a.token, '2026-11-02', { product_id: p.id, cl: 8 }, 2)
    const list = (await s.call('GET', `/users/${a.id}/drinks`, { token: a.token })).body
    assert.deepEqual(list.map((d) => [d.name, d.count, d.cl, d.abv, d.product_id]), [['Russe noir', 3, 8, 30, p.id]])
    assert.equal(list[0].units, Math.round((6 * 18.6 + 2 * 8 * 30) * 0.008 * 10) / 10)
    assert.equal((await s.call('GET', `/users/${a.id}/drinks/logs?product_id=${p.id}`, { token: a.token })).body.length, 3)
    // Pareil dans « Les plus bues » du profil
    const top = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body.top
    assert.deepEqual(top.map((t) => [t.name, t.count, t.cl, t.abv]), [['Russe noir', 3, 8, 30]])
  })
})

describe('page d’une boisson', () => {
  test('infos renseignées à la création, corrigées par l’auteur ; potes qui l’ont bue ; similaires ; ma note', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const body = { ...PINTE, name: 'Chouffe', abv: 8, maker: "Brasserie d'Achouffe", origin: 'Belgique', style: 'Blonde forte', description: 'Le lutin.\nFruitée.' }
    const p = (await s.call('POST', '/products', { token: a.token, body })).body
    assert.deepEqual([p.maker, p.origin, p.style, p.description], [body.maker, 'Belgique', 'Blonde forte', 'Le lutin.\nFruitée.'])
    assert.equal((await s.call('POST', '/products', { token: a.token, body: { ...body, name: 'X', style: 'y'.repeat(41) } })).status, 400)
    // Patch partiel : seule l'origine change, la description est vidée
    const up = await s.call('PATCH', `/products/${p.id}`, { token: a.token, body: { ...PINTE, name: 'Chouffe', abv: 8, origin: 'Wallonie', description: '' } })
    assert.deepEqual([up.body.maker, up.body.origin, up.body.description], [body.maker, 'Wallonie', null])
    assert.equal((await s.call('PATCH', `/products/${p.id}`, { token: b.token, body: { ...PINTE, name: 'Chouffe', abv: 8, origin: 'Lune' } })).status, 403)
    await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Karmeliet', abv: 8.4 } })
    await s.drink(b.token, '2026-11-02', { product_id: p.id, rating: 9 })
    await s.drink(b.token, '2026-11-02', { product_id: p.id })
    await s.drink(a.token, '2026-11-02', { product_id: p.id, rating: 4 })
    const f = (await s.call('GET', `/products/${p.id}`, { token: a.token })).body
    assert.deepEqual(f.people.map((x) => [x.name, x.count, x.rating]), [['Bob', 2, 9], ['Alice', 1, 4]])
    assert.deepEqual(f.similar.map((x) => x.name), ['Karmeliet'])
    assert.equal(f.myRating, 4)
  })
})

test('infos : n’importe qui complète un champ vide, seul l’auteur change un champ rempli', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  const p = (await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Chouffe', origin: 'Belgique' } })).body
  const r = await s.call('PUT', `/products/${p.id}/info`, { token: b.token, body: { maker: "Brasserie d'Achouffe", origin: 'Belgique' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.maker, "Brasserie d'Achouffe")
  assert.equal((await s.call('PUT', `/products/${p.id}/info`, { token: b.token, body: { origin: 'France' } })).status, 403)
  assert.equal((await s.call('PUT', `/products/${p.id}/info`, { token: a.token, body: { origin: 'Wallonie', maker: null } })).body.maker, null)
})

test('stats et analyses d’un profil gardées en mémoire, mais à jour dès qu’une conso change', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  await s.drink(a.token, '2026-11-02')
  const count = async () => (await s.call('GET', `/users/${a.id}/insights`, { token: b.token })).body.calendar.reduce((n, d) => n + d.count, 0)
  const badges = async () => (await s.call('GET', `/users/${a.id}/stats`, { token: b.token })).body.badges.filter((x) => x.got).length
  assert.equal(await count(), 1)
  const before = await badges()
  assert.equal(await count(), 1) // (servi depuis la mémoire)
  for (let i = 0; i < 5; i++) await s.drink(a.token, '2026-11-02', { name: `Bière ${i}` })
  assert.equal(await count(), 6)
  assert.ok((await badges()) > before)
})

test('recherche : personnes (même hors bande, sans accents) et boissons (nom ou producteur)', async () => {
  const a = await s.register('Alice')
  await s.register('Élodie')
  await s.register('Chloé', '123456', { group: false })
  await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Chouffe', maker: "Brasserie d'Achouffe" } })
  await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Leffe' } })
  const r = (await s.call('GET', '/search?q=elo', { token: a.token })).body
  assert.deepEqual(r.users.map((u) => [u.name, u.inBand]), [['Élodie', true]])
  const c = (await s.call('GET', '/search?q=chlo', { token: a.token })).body
  assert.deepEqual(c.users.map((u) => [u.name, u.inBand]), [['Chloé', false]])
  assert.deepEqual((await s.call('GET', '/search?q=achouffe', { token: a.token })).body.products.map((p) => p.name), ['Chouffe'])
  assert.deepEqual((await s.call('GET', '/search?q=', { token: a.token })).body, { users: [], products: [], places: [] })
  // Fiche complète des boissons trouvées (comme sur la carte), la plus bue d'abord à égalité de nom
  const leffe = (await s.call('GET', '/search?q=leffe', { token: a.token })).body.products[0]
  await s.drink(a.token, '2026-11-02', { product_id: leffe.id })
  const [p] = (await s.call('GET', '/search?q=leffe', { token: a.token })).body.products
  assert.deepEqual([p.name, p.logs, p.fav, p.favs, typeof p.units], ['Leffe', 1, false, 0, 'number'])
  assert.deepEqual((await s.call('GET', '/search?q=ffe', { token: a.token })).body.products.map((x) => x.name), ['Leffe', 'Chouffe'])
})

test('« déjà bue » : sans date ni note, hors score et hors journal ; compte dans les buveurs et le profil', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  const p = (await s.call('POST', '/products', { token: a.token, body: { ...PINTE, name: 'Chouffe', abv: 8 } })).body
  assert.equal((await s.call('PUT', `/products/${p.id}/tried`, { token: b.token })).status, 200)
  assert.equal((await s.call('PUT', `/products/${p.id}/tried`, { token: b.token })).status, 200) // idempotent
  assert.equal((await s.call('PUT', '/products/9999/tried', { token: b.token })).status, 404)
  const f = (await s.call('GET', `/products/${p.id}`, { token: b.token })).body
  assert.deepEqual([f.marked, f.tried, f.mine, f.drinkers, f.logs], [true, true, 0, 1, 0])
  assert.deepEqual(f.people.map((x) => [x.name, x.count]), [['Bob', 0]])
  assert.equal((await s.call('GET', '/products', { token: b.token })).body.find((x) => x.id === p.id).tried, true)
  assert.equal((await s.call('GET', '/products', { token: a.token })).body.find((x) => x.id === p.id).tried, false)
  // Dans ses boissons : 0 conso, marquée ; rien dans le journal ni au classement
  const list = (await s.call('GET', `/users/${b.id}/drinks`, { token: a.token })).body
  assert.deepEqual(list.map((d) => [d.name, d.count, d.marked]), [['Chouffe', 0, true]])
  assert.deepEqual((await s.call('GET', `/users/${b.id}/diary`, { token: b.token })).body.items, [])
  // Une vraie conso ensuite : plus de doublon dans ses boissons
  await s.drink(b.token, '2026-11-02', { product_id: p.id })
  assert.deepEqual((await s.call('GET', `/users/${b.id}/drinks`, { token: b.token })).body.map((d) => d.count), [1])
  assert.equal((await s.call('DELETE', `/products/${p.id}/tried`, { token: b.token })).body.marked, false)
})

test('follow : suivre hors bande, fil « abonnements », avis des gens suivis, compteurs', async () => {
  const a = await s.register('Alice')
  const c = await s.register('Chloé', '123456', { group: false })
  const p = (await s.call('POST', '/products', { token: c.token, body: { ...PINTE, name: 'Chouffe' } })).body
  await s.drink(c.token, '2026-11-02', { product_id: p.id, rating: 8, review: 'Top' })
  assert.equal((await s.call('PUT', `/users/${a.id}/follow`, { token: a.token })).status, 400)
  assert.equal((await s.call('GET', `/products/${p.id}`, { token: a.token })).body.reviews.length, 0)
  assert.equal((await s.call('PUT', `/users/${c.id}/follow`, { token: a.token })).body.iFollow, true)
  assert.deepEqual((await s.call('GET', '/feed?scope=follow', { token: a.token })).body.items.filter(drinksOnly).map((d) => d.user_name), ['Chloé'])
  assert.deepEqual((await s.call('GET', '/feed', { token: a.token })).body.items.filter(drinksOnly), []) // fil de la bande : inchangé
  assert.equal((await s.call('GET', `/products/${p.id}`, { token: a.token })).body.reviews[0].review, 'Top')
  const st = (await s.call('GET', `/users/${c.id}/stats`, { token: a.token })).body
  assert.deepEqual([st.followers, st.following, st.iFollow], [1, 0, true])
  assert.deepEqual((await s.call('GET', `/users/${c.id}/followers`, { token: c.token })).body.map((u) => [u.name, u.iFollow]), [['Alice', false]])
  assert.deepEqual((await s.call('GET', `/users/${a.id}/following`, { token: a.token })).body.map((u) => [u.name, u.iFollow]), [['Chloé', true]])
  await s.call('DELETE', `/users/${c.id}/follow`, { token: a.token })
  assert.equal((await s.call('GET', `/users/${c.id}/stats`, { token: a.token })).body.iFollow, false)
})

test('profil privé : invisible hors bande, demande d’abonnement acceptée ou refusée, visible en bande', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob') // même bande qu'Alice
  const c = await s.register('Chloé', '123456', { group: false }) // hors bande
  const d = await s.register('Dan', '123456', { group: false })
  const r = await s.drink(a.token, '2026-11-02', { name: 'Chouffe', rating: 8, review: 'Top', place: 'Le Bar' })
  assert.equal((await s.call('PUT', '/me/private', { token: a.token, body: { private: true } })).body.user.private, true)
  assert.equal((await s.call('GET', '/me', { token: a.token })).body.user.private, true)
  // Hors bande : profil verrouillé, rien de ses consos
  const st = (await s.call('GET', `/users/${a.id}/stats`, { token: c.token })).body
  assert.deepEqual([st.locked, st.user.private, st.follow, st.count], [true, true, 'none', undefined])
  for (const path of [`/users/${a.id}/drinks`, `/users/${a.id}/diary`, `/users/${a.id}/insights`, `/users/${a.id}/followers`]) {
    assert.equal((await s.call('GET', path, { token: c.token })).status, 403, path)
  }
  assert.equal((await s.call('GET', `/drinks/${r.body.id}`, { token: c.token })).status, 404)
  assert.equal((await s.call('GET', `/drinks/${r.body.id}/comments`, { token: c.token })).status, 404)
  assert.equal((await s.call('PUT', `/drinks/${r.body.id}/like`, { token: c.token })).status, 404)
  const place = (await s.call('GET', `/places/${r.body.place_id}`, { token: c.token })).body
  assert.deepEqual([place.people.length, place.recent.length], [0, 0])
  // Même bande : tout est visible, et le suivre ne demande rien
  assert.equal((await s.call('GET', `/users/${a.id}/stats`, { token: b.token })).body.count, 1)
  assert.equal((await s.call('GET', `/drinks/${r.body.id}`, { token: b.token })).status, 200)
  assert.equal((await s.call('PUT', `/users/${a.id}/follow`, { token: b.token })).body.follow, 'yes')
  // Hors bande : suivre = une demande (notif chez Alice), toujours rien de visible en attendant
  assert.deepEqual((await s.call('PUT', `/users/${a.id}/follow`, { token: c.token })).body, { follow: 'pending', iFollow: false })
  assert.equal((await s.call('GET', `/users/${a.id}/stats`, { token: c.token })).body.follow, 'pending')
  assert.equal((await s.call('GET', '/feed?scope=follow', { token: c.token })).body.items.filter(drinksOnly).length, 0)
  assert.deepEqual((await s.call('GET', '/me/follow-requests', { token: a.token })).body.map((u) => u.name), ['Chloé'])
  assert.ok((await s.call('GET', '/notifications', { token: a.token })).body.items.some((n) => n.kind === 'follow_request' && n.actor_name === 'Chloé'))
  assert.equal((await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body.followers, 1) // Bob seulement : la demande ne compte pas
  // Acceptée : Chloé voit tout, et elle est prévenue
  assert.equal((await s.call('POST', `/me/follow-requests/${c.id}`, { token: a.token })).status, 200)
  assert.equal((await s.call('GET', `/users/${a.id}/stats`, { token: c.token })).body.count, 1)
  assert.equal((await s.call('GET', '/feed?scope=follow', { token: c.token })).body.items.filter(drinksOnly).length, 1)
  assert.ok((await s.call('GET', '/notifications', { token: c.token })).body.items.some((n) => n.kind === 'follow_accept'))
  assert.ok(!(await s.call('GET', '/notifications', { token: a.token })).body.items.some((n) => n.kind === 'follow_request'))
  // Refusée : rien ne change pour Dan ; annuler sa demande la retire
  await s.call('PUT', `/users/${a.id}/follow`, { token: d.token })
  assert.equal((await s.call('DELETE', `/me/follow-requests/${d.id}`, { token: a.token })).status, 200)
  assert.equal((await s.call('GET', `/users/${a.id}/stats`, { token: d.token })).body.follow, 'none')
  await s.call('PUT', `/users/${a.id}/follow`, { token: d.token })
  await s.call('DELETE', `/users/${a.id}/follow`, { token: d.token })
  assert.deepEqual((await s.call('GET', '/me/follow-requests', { token: a.token })).body, [])
  // Repasser en public : les demandes en attente sont acceptées, tout redevient visible
  await s.call('PUT', `/users/${a.id}/follow`, { token: d.token })
  await s.call('PUT', '/me/private', { token: a.token, body: { private: false } })
  assert.deepEqual([(await s.call('GET', `/users/${a.id}/stats`, { token: d.token })).body.follow, (await s.call('GET', `/users/${a.id}/stats`, { token: d.token })).body.locked], ['yes', undefined])
})

test('lieu d’une conso : à l’ajout, modifiable, suggestions de mes lieux', async () => {
  const a = await s.register('Alice')
  const r = await s.drink(a.token, '2026-11-02', { place: '  Le Bar du Coin ' })
  assert.equal(r.body.place, 'Le Bar du Coin')
  s.clock.t += 60e3
  await s.drink(a.token, '2026-11-02', { place: 'Chez Max' })
  assert.deepEqual((await s.call('GET', '/drinks/places', { token: a.token })).body.map((p) => p.place), ['Chez Max', 'Le Bar du Coin'])
  assert.equal((await s.call('PATCH', `/drinks/${r.body.id}`, { token: a.token, body: { place: '' } })).body.place, null)
  assert.equal((await s.drink(a.token, '2026-11-02', { place: 'x'.repeat(61) })).status, 400)
  // Lieux partagés (même lieu sans la casse = même lieu), prêts pour une carte (lat/lng vides)
  const b = await s.register('Bob')
  await s.drink(b.token, '2026-11-02', { place: 'chez max' })
  const all = (await s.call('GET', '/places', { token: a.token })).body
  assert.deepEqual(all.map((p) => [p.name, p.logs, p.drinkers, p.lat, p.private]), [['Chez Max', 2, 2, null, false], ['Le Bar du Coin', 0, 0, null, false]])
  assert.deepEqual((await s.call('GET', '/places?mine=1', { token: a.token })).body.map((p) => p.name), ['Chez Max'])
  // Suggestions : aussi les lieux des autres (après les miens, ceux de ma bande avant les autres),
  // mais un lieu privé seulement si je fais partie de ses bandes
  await s.drink(b.token, '2026-11-02', { place: 'Le Zinc' })
  await s.drink(b.token, '2026-11-02', { place: 'Chez Bob', place_private: true })
  const sugg = async (t) => (await s.call('GET', '/drinks/places', { token: t })).body.map((p) => [p.place, p.mine])
  assert.deepEqual(await sugg(a.token), [['Chez Max', true], ['Chez Bob', false], ['Le Zinc', false], ['Le Bar du Coin', false]])
  const c = await s.register('Chloé', '123456', { group: false })
  assert.deepEqual(await sugg(c.token), [['Chez Max', false], ['Le Zinc', false], ['Le Bar du Coin', false]])
})

test('migration : ancien lieu en texte sur les consos → table places', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alcool-'))
  const file = path.join(dir, 'a.db')
  const first = createApp({ dbPath: file })
  first.db.exec("INSERT INTO users (name, pin_hash) VALUES ('A', 'x:y')")
  first.db.exec('ALTER TABLE drinks ADD COLUMN place TEXT')
  first.db.exec("INSERT INTO drinks (user_id, day, at, name, cat, cl, abv, place) VALUES (1, '2026-11-01', 1, 'B', 'biere', 50, 5, 'Le Rade'), (1, '2026-11-01', 2, 'B', 'biere', 50, 5, 'le rade')")
  first.close()
  const again = createApp({ dbPath: file })
  const rows = again.db.prepare('SELECT d.place_id, pl.name FROM drinks d JOIN places pl ON pl.id = d.place_id').all()
  assert.deepEqual(rows.map((r) => r.name), ['Le Rade', 'Le Rade'])
  assert.ok(!again.db.prepare('PRAGMA table_info(drinks)').all().some((c) => c.name === 'place'))
  again.close()
  rmSync(dir, { recursive: true })
})

test('lieu privé : visible par moi et les bandes autorisées seulement (nom masqué ailleurs, même sur les consos)', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob') // même bande qu'Alice
  const c = await s.register('Chloé', '123456', { group: false })
  const r = await s.drink(a.token, '2026-11-02', { place: 'Chez moi', place_private: true })
  assert.equal(r.body.place, 'Chez moi')
  const seen = async (t) => (await s.call('GET', '/places', { token: t })).body.map((p) => p.name)
  assert.deepEqual(await seen(b.token), ['Chez Alice']) // partagé avec la bande courante d'Alice, vu avec son pseudo
  assert.deepEqual(await seen(c.token), [])
  assert.equal((await s.call('GET', `/users/${a.id}/diary`, { token: c.token })).body.items[0].place, null)
  assert.equal((await s.call('GET', `/users/${a.id}/diary`, { token: b.token })).body.items[0].place, 'Chez Alice')
  // Le « Chez moi » de Chloé est un autre lieu
  await s.drink(c.token, '2026-11-02', { place: 'Chez moi', place_private: true })
  assert.deepEqual(await seen(c.token), ['Chez moi'])
  const mine = (await s.call('GET', '/places', { token: a.token })).body.find((p) => p.mine)
  assert.equal(mine.groups.length, 1)
  // Retirer la bande : Bob ne le voit plus ; Bob ne peut pas changer la visibilité
  assert.equal((await s.call('PATCH', `/places/${mine.id}`, { token: b.token, body: { private: false } })).status, 403)
  await s.call('PATCH', `/places/${mine.id}`, { token: a.token, body: { private: true, groups: [] } })
  assert.deepEqual(await seen(b.token), [])
  // Rendu public : tout le monde le voit
  await s.call('PATCH', `/places/${mine.id}`, { token: a.token, body: { private: false } })
  assert.deepEqual(await seen(c.token), ['Chez Alice', 'Chez moi'])
})

test('modifier un lieu : nom et position par le créateur ; les autres ajoutent seulement une position manquante', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  await s.drink(a.token, '2026-11-02', { place: 'Le Rade' })
  const id = (await s.call('GET', '/places', { token: a.token })).body[0].id
  const patch = (t, body) => s.call('PATCH', `/places/${id}`, { token: t, body })
  assert.equal((await patch(b.token, { name: 'Autre' })).status, 403)
  assert.equal((await patch(b.token, { lat: 48.8566, lng: 2.3522 })).status, 200) // position manquante : OK
  assert.equal((await patch(b.token, { lat: 1, lng: 1 })).status, 403) // déjà renseignée
  assert.equal((await patch(a.token, { lat: 91, lng: 0 })).status, 400)
  assert.equal((await patch(a.token, { name: 'Le Vieux Rade', lat: 45.764043, lng: 4.835659 })).status, 200)
  const p = (await s.call('GET', '/places', { token: b.token })).body[0]
  assert.deepEqual([p.name, p.lat, p.lng], ['Le Vieux Rade', 45.764043, 4.835659])
  assert.equal((await s.call('GET', `/users/${a.id}/diary`, { token: a.token })).body.items[0].place, 'Le Vieux Rade') // les consos suivent
  assert.equal((await patch(a.token, { lat: null, lng: null })).status, 200)
  assert.equal((await patch(a.token, { name: '' })).status, 400)
})

test('créer un lieu sans verre : public par défaut, privé partagé à ses bandes, noms uniques par portée', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob') // même bande qu'Alice
  const c = await s.register('Chloé', '123456', { group: false })
  const post = (t, body) => s.call('POST', '/places', { token: t, body })
  assert.equal((await post(a.token, {})).status, 400)
  assert.equal((await post(a.token, { name: 'Chez moi' })).status, 400)
  assert.equal((await post(a.token, { name: 'Le Rade', lat: 91, lng: 0 })).status, 400)
  const r = await post(a.token, { name: 'Le Rade', address: '1 rue du Bar', lat: 45.76, lng: 4.83, photo: PNG })
  assert.equal(r.status, 200)
  assert.deepEqual([r.body.name, r.body.private, r.body.mine, r.body.address, r.body.lat, r.body.logs], ['Le Rade', false, true, '1 rue du Bar', 45.76, 0])
  assert.ok(r.body.photo_key)
  assert.equal((await post(b.token, { name: 'le rade' })).status, 409) // public déjà pris
  // Un verre noté « Le Rade » rejoint ce lieu
  await s.drink(b.token, '2026-11-02', { place: 'Le Rade' })
  assert.equal((await s.call('GET', '/places', { token: c.token })).body.find((p) => p.name === 'Le Rade').logs, 1)
  // Privé, partagé avec la bande d'Alice : Bob le voit, Chloé non
  const g = (await s.call('GET', '/groups', { token: a.token })).body[0]
  assert.equal((await post(a.token, { name: 'Ma cave', private: true, groups: [g.id] })).status, 200)
  assert.ok((await s.call('GET', '/places', { token: b.token })).body.some((p) => p.name === 'Ma cave'))
  assert.ok(!(await s.call('GET', '/places', { token: c.token })).body.some((p) => p.name === 'Ma cave'))
  assert.equal((await post(c.token, { name: 'Ma cave', private: true, groups: [g.id] })).status, 403) // pas sa bande
  assert.equal((await post(c.token, { name: 'Ma cave', private: true })).status, 200) // son propre lieu privé
})

describe('gestion des bandes', () => {
  test('le patron renomme, change le code, exclut, passe la main ; les autres non', async () => {
    const a = await s.register('Alice') // patronne de la bande de test
    const b = await s.register('Bob')
    const c = await s.register('Chloé')
    const g = (await s.call('GET', '/groups', { token: a.token })).body[0]
    // Bob n'est pas patron
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: b.token, body: { name: 'Pirates' } })).status, 403)
    assert.equal((await s.call('DELETE', `/groups/${g.id}/members/${c.id}`, { token: b.token })).status, 403)
    // Renommer
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: a.token, body: { name: 'x' } })).status, 400)
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: a.token, body: { name: 'Pirates' } })).body.name, 'Pirates')
    // Membres
    assert.deepEqual((await s.call('GET', `/groups/${g.id}/members`, { token: a.token })).body.map((m) => m.name), ['Alice', 'Bob', 'Chloé'])
    // Nouveau code : l'ancien ne marche plus
    const code = (await s.call('POST', `/groups/${g.id}/code`, { token: a.token })).body.code
    assert.notEqual(code, g.code)
    // Exclure Chloé (pas soi-même) ; elle ne revient pas avec l'ancien code, mais avec le nouveau
    assert.equal((await s.call('DELETE', `/groups/${g.id}/members/${a.id}`, { token: a.token })).status, 400)
    assert.equal((await s.call('DELETE', `/groups/${g.id}/members/${c.id}`, { token: a.token })).body.members, 2)
    assert.deepEqual((await s.call('GET', '/groups', { token: c.token })).body, [])
    assert.equal((await s.call('POST', '/groups/join', { token: c.token, body: { code: g.code } })).status, 404)
    assert.equal((await s.call('POST', '/groups/join', { token: c.token, body: { code } })).status, 200)
    // Passer la main à Bob : Alice ne gère plus, Bob si ; on ne peut pas exclure le patron
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: a.token, body: { owner_id: 999 } })).status, 400)
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: a.token, body: { owner_id: b.id } })).body.owner_id, b.id)
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: a.token, body: { name: 'Alice' } })).status, 403)
    assert.equal((await s.call('DELETE', `/groups/${g.id}/members/${b.id}`, { token: b.token })).status, 400)
    // Seul un admin choisit la bande par défaut
    assert.equal((await s.call('PATCH', `/groups/${g.id}`, { token: b.token, body: { is_default: true } })).status, 403)
  })

  test('un admin qui corrige une conso dont il ne voit pas le lieu ne l’efface pas', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const boss = await s2.register('Boss', '123456', { group: false })
      const max = await s2.register('Max', '123456', { group: false })
      const r = (await s2.call('POST', '/drinks', { token: max.token, body: { day: '2026-11-03', ...PINTE, place: 'Chez moi', place_private: true } })).body
      assert.ok(r.place_id)
      // L'écran de l'admin montre le lieu vide (il ne le voit pas) et renvoie place: ''
      assert.equal((await s2.call('PATCH', `/drinks/${r.id}`, { token: boss.token, body: { cl: 25, place: '' } })).status, 200)
      const after = s2.db.prepare('SELECT cl, place_id FROM drinks WHERE id = ?').get(r.id)
      assert.deepEqual([after.cl, after.place_id], [25, r.place_id])
      // Max, lui, peut toujours retirer le lieu
      await s2.call('PATCH', `/drinks/${r.id}`, { token: max.token, body: { place: '' } })
      assert.equal(s2.db.prepare('SELECT place_id FROM drinks WHERE id = ?').get(r.id).place_id, null)
    } finally {
      await s2.stop()
    }
  })

  test('bande proposée : personne n’y est mis d’office, on la rejoint sans code ; un admin gère toute bande', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const boss = await s2.register('Boss', '123456', { group: false })
      const main = (await s2.call('POST', '/groups', { token: boss.token, body: { name: 'Bande' } })).body
      const other = (await s2.call('POST', '/groups', { token: boss.token, body: { name: 'Autre' } })).body
      // Sans bande proposée : rien à rejoindre sans code
      const a = await s2.register('Alice', '123456', { group: false })
      assert.equal((await s2.call('GET', '/groups/suggested', { token: a.token })).body, null)
      assert.equal((await s2.call('POST', '/groups/join', { token: a.token, body: { suggested: true } })).status, 404)
      // Bande proposée (une seule à la fois)
      assert.equal((await s2.call('PATCH', `/groups/${other.id}`, { token: boss.token, body: { is_default: true } })).body.is_default, true)
      assert.equal((await s2.call('PATCH', `/groups/${main.id}`, { token: boss.token, body: { is_default: true } })).body.is_default, true)
      assert.deepEqual((await s2.call('GET', '/groups', { token: boss.token })).body.map((g) => [g.name, g.is_default]), [['Bande', true], ['Autre', false]])
      // Un nouveau n'y est pas mis d'office : il la voit proposée et la rejoint en un tap
      const b = await s2.register('Bob', '123456', { group: false })
      assert.deepEqual((await s2.call('GET', '/groups', { token: b.token })).body, [])
      assert.deepEqual((await s2.call('GET', '/groups/suggested', { token: b.token })).body, { id: main.id, name: 'Bande', members: 1, joined: false })
      assert.equal((await s2.call('POST', '/groups/join', { token: b.token, body: { suggested: true } })).body.name, 'Bande')
      assert.equal((await s2.call('GET', '/groups/suggested', { token: b.token })).body.joined, true)
      // Arrivé par un lien d'invitation : seulement cette bande-là
      const c = (await s2.call('POST', '/register', { body: { name: 'Chloé', pin: '123456', group: other.code } })).body
      assert.deepEqual((await s2.call('GET', '/groups', { token: c.token })).body.map((g) => g.name), ['Autre'])
      // Un admin gère une bande dont il n'est pas patron
      const own = (await s2.call('POST', '/groups', { token: b.token, body: { name: 'Chez Bob' } })).body
      assert.equal((await s2.call('PATCH', `/groups/${own.id}`, { token: boss.token, body: { name: 'Chez Bobby' } })).body.name, 'Chez Bobby')
    } finally {
      await s2.stop()
    }
  })
})

describe('chez moi', () => {
  test('« Chez moi » : un lieu par personne, « Chez <pseudo> » pour les autres, position cachée, pas renommable', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const r = await s.drink(a.token, '2026-11-02', { place: 'chez moi' })
    assert.equal(r.body.place, 'Chez moi')
    // Bob voit « Chez Alice », et peut le choisir tel quel : c'est le même lieu
    const sugg = (await s.call('GET', '/drinks/places', { token: b.token })).body
    assert.deepEqual(sugg.map((p) => [p.place, p.home]), [['Chez Alice', true]])
    const rb = await s.drink(b.token, '2026-11-02', { place: 'Chez Alice' })
    assert.equal(rb.body.place_id, r.body.place_id)
    // Le « Chez moi » de Bob est un autre lieu
    const rb2 = await s.drink(b.token, '2026-11-02', { place: 'Chez moi' })
    assert.notEqual(rb2.body.place_id, r.body.place_id)
    assert.equal(rb2.body.place, 'Chez moi')
    // Position : visible par Alice seulement ; personne d'autre ne peut la remplir
    const id = r.body.place_id
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: b.token, body: { lat: 48.1, lng: 2.1 } })).status, 403)
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: a.token, body: { lat: 48.1, lng: 2.1 } })).status, 200)
    const of = async (t) => (await s.call('GET', '/places', { token: t })).body.find((p) => p.id === id)
    assert.deepEqual([(await of(a.token)).name, (await of(a.token)).lat], ['Chez moi', 48.1])
    assert.deepEqual([(await of(b.token)).name, (await of(b.token)).lat, (await of(b.token)).lng], ['Chez Alice', null, null])
    // Un nom libre, vu par les autres (ses habitants voient toujours « Chez moi ») ; vide = automatique.
    // Pas de « Chez <quelqu'un> » inventé ; Bob ne peut pas le renommer ; « Chez moi » réservé pour les autres lieux
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: a.token, body: { name: 'Chez Bob' } })).status, 400)
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: b.token, body: { name: 'Squat' } })).status, 403)
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: a.token, body: { name: 'Mon appart' } })).status, 200)
    assert.deepEqual([(await of(a.token)).name, (await of(b.token)).name], ['Chez moi', 'Mon appart'])
    assert.equal((await s.call('PATCH', `/places/${id}`, { token: a.token, body: { name: '' } })).status, 200)
    assert.equal((await of(b.token)).name, 'Chez Alice')
    await s.drink(a.token, '2026-11-02', { place: 'Le Rade' })
    const rade = (await s.call('GET', '/places', { token: a.token })).body.find((p) => p.name === 'Le Rade')
    assert.equal((await s.call('PATCH', `/places/${rade.id}`, { token: a.token, body: { name: 'Chez moi' } })).status, 400)
    // Le libellé suit le pseudo
    await s.call('PATCH', '/me', { token: a.token, body: { name: 'Alicia' } })
    assert.equal((await of(b.token)).name, 'Chez Alicia')
  })

  test('lieux génériques : un seul lieu public par nom, pas modifiable, pas de compagnons de verre', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const ra = await s.drink(a.token, '2026-11-01', { place: 'en manif', place_private: true })
    const rb = await s.drink(b.token, '2026-11-01', { place: 'EN MANIF' })
    assert.equal(ra.body.place_id, rb.body.place_id)
    assert.equal(ra.body.place, 'En manif')
    const sugg = (await s.call('GET', '/drinks/places', { token: b.token })).body
    assert.deepEqual(sugg.map((p) => [p.place, p.generic, p.private]), [['En manif', true, 0]])
    assert.equal((await s.call('PATCH', `/places/${ra.body.place_id}`, { token: a.token, body: { lat: 48, lng: 2 } })).status, 403)
    assert.equal((await s.call('POST', '/places', { token: a.token, body: { name: 'Dans la rue' } })).status, 400)
    assert.deepEqual((await s.call('GET', `/users/${a.id}/insights`, { token: b.token })).body.buddies, [])
  })

  test('migration : un lieu « Chez moi » créé à la main devient le chez-soi de son créateur', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-'))
    const file = path.join(dir, 'a.db')
    const first = createApp({ dbPath: file })
    first.db.exec("INSERT INTO users (name, pin_hash) VALUES ('Quentin', 'x:y')")
    first.db.exec("INSERT INTO places (name, private, created_by, created_at) VALUES ('chez moi', 0, 1, 0)")
    first.close()
    const again = createApp({ dbPath: file })
    assert.deepEqual({ ...again.db.prepare('SELECT name, home_of FROM places').get() }, { name: 'Chez moi', home_of: 1 })
    again.close()
    rmSync(dir, { recursive: true })
  })
})

describe('supprimer un compte', () => {
  test('soi-même avec son PIN ; un admin pour les autres ; ses bandes passent la main', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const boss = await s2.register('Boss')
      const a = await s2.register('Alice')
      const solo = (await s2.call('POST', '/groups', { token: a.token, body: { name: 'Solo' } })).body
      const shared = (await s2.call('POST', '/groups', { token: a.token, body: { name: 'Partagée' } })).body
      await s2.call('POST', '/groups/join', { token: boss.token, body: { code: shared.code } })
      await s2.drink(a.token, '2026-11-02', { place: 'Chez moi' })
      // Mauvais PIN ; un non-admin ne supprime pas les autres ; un admin pas lui-même par là
      assert.equal((await s2.call('DELETE', '/me', { token: a.token, body: { pin: '000000' } })).status, 403)
      assert.equal((await s2.call('DELETE', `/users/${boss.id}`, { token: a.token })).status, 403)
      assert.equal((await s2.call('DELETE', `/users/${boss.id}`, { token: boss.token })).status, 400)
      // Alice se supprime : sa bande solo disparaît, l'autre passe à Boss, son « chez moi » aussi disparaît
      assert.equal((await s2.call('DELETE', '/me', { token: a.token, body: { pin: '123456' } })).status, 200)
      assert.equal((await s2.call('GET', '/me', { token: a.token })).status, 401)
      const groups = (await s2.call('GET', '/groups', { token: boss.token })).body
      assert.ok(!groups.some((g) => g.id === solo.id))
      assert.equal(groups.find((g) => g.id === shared.id).owner_id, boss.id)
      assert.deepEqual((await s2.call('GET', '/places', { token: boss.token })).body, [])
      // Un admin supprime quelqu'un
      const b = await s2.register('Bob')
      assert.equal((await s2.call('DELETE', `/users/${b.id}`, { token: boss.token })).status, 200)
      assert.equal((await s2.call('GET', '/me', { token: b.token })).status, 401)
      assert.equal((await s2.call('DELETE', `/users/${b.id}`, { token: boss.token })).status, 404)
    } finally {
      await s2.stop()
    }
  })
})

test('un lieu privé n’est jamais partagé avec la bande proposée à tous', async () => {
  const s2 = await start({ admins: ['boss'] })
  try {
    const boss = await s2.register('Boss')
    const a = await s2.register('Alice') // même bande de test que Boss
    const g = (await s2.call('GET', '/groups', { token: boss.token })).body[0]
    await s2.call('PATCH', `/groups/${g.id}`, { token: boss.token, body: { is_default: true } })
    // Créé en privé depuis la bande ouverte : visible par Alice seule
    await s2.drink(a.token, '2026-11-02', { place: 'Le Garage', place_private: true })
    const mine = (await s2.call('GET', '/places', { token: a.token })).body[0]
    assert.deepEqual(mine.groups, [])
    assert.deepEqual((await s2.call('GET', '/places', { token: boss.token })).body, [])
    // Impossible de le lui partager après coup
    assert.equal((await s2.call('PATCH', `/places/${mine.id}`, { token: a.token, body: { private: true, groups: [g.id] } })).status, 400)
    // Une bande qui devient ouverte perd les lieux privés qu'on lui avait partagés
    const other = (await s2.call('POST', '/groups', { token: a.token, body: { name: 'Potes' } })).body
    await s2.call('POST', '/groups/join', { token: boss.token, body: { code: other.code } })
    await s2.call('PATCH', `/places/${mine.id}`, { token: a.token, body: { private: true, groups: [other.id] } })
    assert.equal((await s2.call('GET', '/places', { token: boss.token })).body.length, 1)
    await s2.call('PATCH', `/groups/${other.id}`, { token: boss.token, body: { is_default: true } })
    assert.deepEqual((await s2.call('GET', '/places', { token: boss.token })).body, [])
  } finally {
    await s2.stop()
  }
})

test('migration : une fiche par contenance → une fiche par boisson (verres, favoris, tops, déjà bue suivent)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alcool-'))
  const file = path.join(dir, 'a.db')
  // Base actuelle, puis table products remise à l'ancienne : unicité (nom, volume, degré)
  const first = createApp({ dbPath: file })
  first.db.exec(`PRAGMA foreign_keys = OFF;
    DROP TABLE products;
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE, cat TEXT NOT NULL, cl REAL NOT NULL, abv REAL NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      photo TEXT, photo_key TEXT, maker TEXT, origin TEXT, style TEXT, description TEXT,
      UNIQUE (name, cl, abv));
    PRAGMA foreign_keys = ON;`)
  first.db.exec(`INSERT INTO products (id, name, cat, cl, abv) VALUES
    (1, 'Kro', 'biere', 25, 4.2), (2, 'Kro', 'biere', 50, 4.2), (3, 'Helles', 'biere', 33, 4.9), (4, 'helles', 'biere', 50, 4.9), (5, 'Kro', 'biere', 50, 6)`)
  first.db.exec("UPDATE products SET photo = 'data:image/png;base64,AA', photo_key = 'k1' WHERE id = 2")
  first.db.exec("INSERT INTO users (id, name, pin_hash) VALUES (1, 'A', 'x:y')")
  first.db.exec(`INSERT INTO drinks (user_id, day, at, name, cat, cl, abv, product_id) VALUES
    (1, '2026-11-01', 1, 'Helles', 'biere', 50, 4.9, 4), (1, '2026-11-01', 2, 'Helles', 'biere', 50, 4.9, 4), (1, '2026-11-01', 3, 'Helles', 'biere', 33, 4.9, 3)`)
  first.db.exec('INSERT INTO product_favs (user_id, product_id, created_at) VALUES (1, 1, 0), (1, 2, 0)')
  first.db.exec('INSERT INTO product_tried (user_id, product_id, created_at) VALUES (1, 3, 0)')
  first.db.exec('INSERT INTO user_tops (user_id, slot, product_id) VALUES (1, 0, 3), (1, 1, 4)')
  first.close()
  const again = createApp({ dbPath: file })
  const prods = again.db.prepare('SELECT id, name, cl, abv, photo_key FROM products ORDER BY id').all().map((r) => ({ ...r }))
  // Helles : la 50 cl (la plus bue) est gardée ; Kro 4,2 % : la plus ancienne, qui reprend la photo du doublon ; Kro 6 % : autre boisson
  assert.deepEqual(prods, [
    { id: 1, name: 'Kro', cl: 25, abv: 4.2, photo_key: 'k1' },
    { id: 4, name: 'helles', cl: 50, abv: 4.9, photo_key: null },
    { id: 5, name: 'Kro', cl: 50, abv: 6, photo_key: null },
  ])
  assert.deepEqual(again.db.prepare('SELECT DISTINCT product_id FROM drinks').all().map((r) => r.product_id), [4])
  assert.deepEqual(again.db.prepare('SELECT product_id FROM product_favs').all().map((r) => r.product_id), [1])
  assert.deepEqual(again.db.prepare('SELECT slot, product_id FROM user_tops ORDER BY slot').all().map((r) => [r.slot, r.product_id]), [[1, 4]])
  assert.deepEqual(again.db.prepare('SELECT product_id FROM product_tried').all().map((r) => r.product_id), [4])
  assert.ok(/UNIQUE \(name, abv\)/.test(again.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'products'").get().sql))
  again.close()
  rmSync(dir, { recursive: true })
})

test('page d’un lieu : fiche, ce qu’on y boit, qui y boit, dernières consos ; 404 si privé et non autorisé', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  const c = await s.register('Chloé', '123456', { group: false })
  await s.drink(a.token, '2026-11-01', { place: 'Le Rade', rating: 8 })
  await s.drink(b.token, '2026-11-02', { place: 'le rade', rating: 4 })
  await s.drink(b.token, '2026-11-02', { ...SHOT, place: 'Le Rade' })
  const id = (await s.call('GET', '/places', { token: a.token })).body.find((p) => p.name === 'Le Rade').id
  const f = (await s.call('GET', `/places/${id}`, { token: c.token })).body
  assert.deepEqual([f.name, f.logs, f.drinkers, f.rating, f.first_day, f.creator], ['Le Rade', 3, 2, 6, '2026-11-01', 'Alice'])
  assert.deepEqual(f.drinks.map((d) => [d.name, d.count]), [['Pinte', 2], ['Shot', 1]])
  assert.deepEqual(f.people.map((u) => [u.name, u.count]), [['Bob', 2], ['Alice', 1]])
  assert.equal(f.recent.length, 3)
  assert.deepEqual((await s.call('GET', '/search?q=rade', { token: c.token })).body.places.map((p) => p.name), ['Le Rade'])
  // Lieu privé : introuvable pour qui n'est pas autorisé, même par son id
  await s.drink(a.token, '2026-11-02', { place: 'Planque', place_private: true })
  const priv = (await s.call('GET', '/places', { token: a.token })).body.find((p) => p.name === 'Planque').id
  assert.equal((await s.call('GET', `/places/${priv}`, { token: a.token })).status, 200)
  assert.equal((await s.call('GET', `/places/${priv}`, { token: c.token })).status, 404)
  assert.deepEqual((await s.call('GET', '/search?q=planque', { token: c.token })).body.places, [])
})

test('fiche d’un lieu : photo, description, adresse ; les autres complètent ce qui manque ; lieux les plus visités du profil', async () => {
  const a = await s.register('Alice')
  const b = await s.register('Bob')
  await s.drink(a.token, '2026-11-01', { place: 'Le Rade' })
  await s.drink(a.token, '2026-11-02', { place: 'Le Rade' })
  await s.drink(a.token, '2026-11-02', { place: 'Le Zinc' })
  const id = (await s.call('GET', '/places', { token: a.token })).body.find((p) => p.name === 'Le Rade').id
  const patch = (t, body) => s.call('PATCH', `/places/${id}`, { token: t, body })
  assert.equal((await patch(b.token, { address: '12 rue du Bar, Lyon', photo: PNG })).status, 200) // champs vides : OK
  assert.equal((await patch(b.token, { address: 'Ailleurs' })).status, 403) // déjà rempli
  assert.equal((await patch(a.token, { description: 'Le rade du coin.\nPinte à 4 €.', address: '14 rue du Bar' })).status, 200)
  assert.equal((await patch(a.token, { address: 'x'.repeat(151) })).status, 400)
  const f = (await s.call('GET', `/places/${id}`, { token: b.token })).body
  assert.deepEqual([f.address, f.description], ['14 rue du Bar', 'Le rade du coin.\nPinte à 4 €.'])
  assert.equal((await fetch(s.base + `/photos/${f.photo_key}`)).status, 200)
  const st = (await s.call('GET', `/users/${a.id}/stats`, { token: b.token })).body
  assert.deepEqual(st.places.map((p) => [p.name, p.nights, p.count]), [['Le Rade', 2, 2], ['Le Zinc', 1, 1]])
})

describe('sécurité', () => {
  test('jetons de session stockés hachés ; session inutilisée 90 jours = expirée', async () => {
    const a = await s.register('Alice')
    const stored = s.db.prepare('SELECT token FROM sessions').all().map((r) => r.token)
    assert.ok(!stored.includes(a.token)) // le jeton en clair n'est pas en base
    s.clock.t += 89 * 864e5
    assert.equal((await s.call('GET', '/me', { token: a.token })).status, 200) // utilisée : prolongée
    s.clock.t += 89 * 864e5
    assert.equal((await s.call('GET', '/me', { token: a.token })).status, 200)
    s.clock.t += 91 * 864e5
    assert.equal((await s.call('GET', '/me', { token: a.token })).status, 401)
  })

  test('profils privés : ni compagnon de verre, ni habitant nommé, ni palier ou titre ; leurs commentaires pas likables', async () => {
    // Bob (privé) et Dave sont dans une bande ; Carl, seul, voit Dave (public) mais pas Bob
    const bob = await s.register('Bob')
    const dave = await s.register('Dave')
    const carl = await s.register('Carl', '123456', { group: false })
    await s.call('PUT', '/me/private', { token: bob.token, body: { private: true } })
    await s.drink(bob.token, '2026-11-02', { place: 'Le Rade' })
    await s.drink(dave.token, '2026-11-02', { place: 'Le Rade' })
    assert.deepEqual((await s.call('GET', `/users/${dave.id}/insights`, { token: dave.token })).body.buddies.map((b) => b.name), ['Bob'])
    assert.deepEqual((await s.call('GET', `/users/${dave.id}/insights`, { token: carl.token })).body.buddies, [])
    // Logis de Dave et Bob : Carl ne voit que Dave
    await s.call('POST', '/home/invites', { token: dave.token, body: { name: 'Bob' } })
    const home = (await s.call('POST', `/home/invites/from/${dave.id}/accept`, { token: bob.token, body: {} })).body.place_id
    const page = (await s.call('GET', `/places/${home}`, { token: carl.token })).body
    assert.deepEqual([page.name, page.household.members.map((m) => m.name), page.household.hidden], ['Chez Dave et 1 autre', ['Dave'], 1])
    assert.equal((await s.call('GET', `/places/${home}`, { token: dave.token })).body.household.hidden, 0)
    // « Chez Bob » tapé par Carl : pas le chez-soi de Bob (il ne le voit pas), un lieu à lui
    assert.notEqual((await s.drink(carl.token, '2026-11-03', { place: 'Chez Bob' })).body.place_id, home)
    // Palier et titre : pas ceux de Bob pour Carl
    const ranks = (await s.call('GET', '/ranks', { token: carl.token })).body
    assert.ok(!(bob.id in ranks.counts) && dave.id in ranks.counts)
    // Like d'un commentaire d'une conso de Bob : introuvable pour Carl, comme la conso
    const drinkId = (await s.drink(bob.token, '2026-11-03')).body.id
    await s.call('POST', `/drinks/${drinkId}/comments`, { token: dave.token, body: { body: 'Santé' } })
    const c = s.db.prepare('SELECT id FROM drink_comments WHERE drink_id = ?').get(drinkId)
    assert.equal((await s.call('PUT', `/comments/${c.id}/like`, { token: carl.token })).status, 404)
    assert.equal((await s.call('PUT', `/comments/${c.id}/like`, { token: bob.token })).status, 200)
  })

  test('mauvais PIN répétés sur mon pseudo depuis ailleurs : je me connecte quand même de chez moi', async () => {
    const s2 = await start({ trustProxy: true })
    try {
      await s2.register('Alice', '999999', { group: false })
      const from = (ip) => ({ 'X-Forwarded-For': ip })
      for (let i = 0; i < 6; i++) await s2.call('POST', '/login', { body: { name: 'alice', pin: '000000' }, headers: from('10.0.0.9') })
      assert.equal((await s2.call('POST', '/login', { body: { name: 'alice', pin: '999999' }, headers: from('10.0.0.9') })).status, 429)
      assert.equal((await s2.call('POST', '/login', { body: { name: 'alice', pin: '999999' }, headers: from('10.0.0.1') })).status, 200)
    } finally {
      await s2.stop()
    }
  })

  test('PIN essayés sur plein de comptes depuis une même IP : bloqué après 30 échecs', async () => {
    for (let i = 0; i < 8; i++) await s.register(`U${i}`, '999999', { group: false })
    let last
    for (let i = 0; i < 31; i++) last = await s.call('POST', '/login', { body: { name: `U${i % 8}`, pin: '123456' } })
    assert.equal(last.status, 429)
    // Même avec le bon PIN, cette IP attend
    assert.equal((await s.call('POST', '/login', { body: { name: 'U0', pin: '999999' } })).status, 429)
  })

  test('codes de bande : 20 codes faux par heure et par IP, puis bloqué', async () => {
    const a = await s.register('Alice', '123456', { group: false })
    let last
    for (let i = 0; i < 21; i++) last = await s.call('POST', '/groups/join', { token: a.token, body: { code: `ZZZZ${String(i).padStart(2, '0')}` } })
    assert.equal(last.status, 429)
  })

  test('en-têtes de sécurité, pas de x-powered-by', async () => {
    const r = await s.call('GET', '/config')
    assert.equal(r.headers.get('x-powered-by'), null)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r.headers.get('x-frame-options'), 'DENY')
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/)
  })

  test('migration : anciens jetons en clair convertis en empreintes, toujours valides', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-'))
    const file = path.join(dir, 'a.db')
    const raw = new DatabaseSync(file)
    raw.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pin_hash TEXT NOT NULL,
      avatar TEXT, avatar_v INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE);
      INSERT INTO users (name, pin_hash) VALUES ('A', 'x:y');
      INSERT INTO sessions VALUES ('${'ab'.repeat(24)}', 1);`)
    raw.close()
    const app = createApp({ dbPath: file })
    const t = app.db.prepare('SELECT token FROM sessions').get().token
    assert.equal(t.length, 64)
    app.close()
    rmSync(dir, { recursive: true })
  })
})

test('inscriptions : 10 par heure et par IP', async () => {
  for (let i = 0; i < 10; i++) await s.register(`V${i}`, '123456', { group: false })
  assert.equal((await s.call('POST', '/register', { body: { name: 'V10', pin: '123456' } })).status, 429)
})

test('PIN : 6 chiffres minimum pour un nouveau PIN, les anciens PIN à 4 chiffres marchent toujours', async () => {
  assert.equal((await s.call('POST', '/register', { body: { name: 'Court', pin: '1234' } })).status, 400)
  const a = await s.register('Ancien')
  s.db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin('1234'), a.id) // compte d'avant la règle
  const login = await s.call('POST', '/login', { body: { name: 'Ancien', pin: '1234' } })
  assert.equal(login.status, 200)
  const t = login.body.token
  assert.equal((await s.call('PUT', '/me/pin', { token: t, body: { current: '1234', next: '4321' } })).status, 400)
  assert.equal((await s.call('PUT', '/me/pin', { token: t, body: { current: '1234', next: '654321' } })).status, 200)
})

describe('succès vus depuis une autre bande', () => {
  test('les victoires comptent dans la meilleure bande de la personne, pas dans celle de celui qui regarde', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    s.clock.t = Date.parse('2026-11-02T21:00:00+01:00')
    await s.drink(a.token, '2026-11-01')
    s.clock.t = Date.parse('2026-11-03T21:00:00+01:00')
    const st = (await s.call('GET', `/users/${a.id}/stats?winsBefore=2026-11-03`, { token: b.token })).body
    assert.ok(st.badges.find((x) => x.key === 'roi').got)
  })
})

describe('caféine', () => {
  test('mg par conso : donnée, sinon estimée ; une fiche de la carte la donne au prorata du volume', async () => {
    const { token } = await s.register('Bob')
    assert.equal((await s.drink(token, '2026-11-02', { name: 'Café', cat: 'chaud', cl: 5, abv: 0 })).body.caffeine, 80)
    assert.equal((await s.drink(token, '2026-11-02', { name: 'Café serré', cat: 'chaud', cl: 5, abv: 0, caffeine: 120 })).body.caffeine, 120)
    assert.equal((await s.drink(token, '2026-11-02')).body.caffeine, 0) // une pinte
    const p = (await s.call('POST', '/products', { token, body: { name: 'Cola maison', cat: 'soft', cl: 33, abv: 0, caffeine: 40 } })).body
    assert.equal(p.caffeine, 40)
    assert.equal((await s.call('POST', '/drinks', { token, body: { day: '2026-11-02', product_id: p.id, cl: 66 } })).body.caffeine, 80)
    // Un café garde sa dose quel que soit le volume (reprise d'un récent à 25 cl sur une fiche passée à 12 cl)
    const c = (await s.call('POST', '/products', { token, body: { name: 'Café allongé', cat: 'chaud', cl: 12, abv: 0, caffeine: 80 } })).body
    assert.equal((await s.call('POST', '/drinks', { token, body: { day: '2026-11-02', product_id: c.id, cl: 25 } })).body.caffeine, 80)
    // Fiche corrigée sans caféine dans le corps : la sienne est gardée
    const q = (await s.call('PATCH', `/products/${p.id}`, { token, body: { name: 'Cola maison', cat: 'soft', cl: 33, abv: 0 } })).body
    assert.equal(q.caffeine, 40)
    const list = (await s.call('GET', '/drinks/me?from=2026-11-02&to=2026-11-02', { token })).body
    assert.equal(list.reduce((t, d) => t + d.caffeine, 0), 360)
  })

  test('migration : caféine estimée pour l’existant, les « Shot » en alcool fort passent en shot', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alcool-test-'))
    const file = path.join(dir, 'old.db')
    const first = createApp({ dbPath: file })
    first.db.exec(`
      ALTER TABLE drinks DROP COLUMN caffeine; ALTER TABLE products DROP COLUMN caffeine;
      INSERT INTO users (name, pin_hash) VALUES ('Vieux', 'x:y');
      INSERT INTO drinks (user_id, day, at, name, cat, cl, abv) VALUES
        (1, '2026-10-01', 1, 'Monster', 'energy', 50, 0), (1, '2026-10-01', 2, 'Shot', 'fort', 4, 40),
        (1, '2026-10-01', 3, 'Whisky', 'fort', 4, 40), (1, '2026-10-01', 4, 'Café', 'chaud', 5, 0);
    `)
    first.close()
    const { db, close } = createApp({ dbPath: file })
    try {
      const rows = db.prepare('SELECT name, cat, caffeine FROM drinks ORDER BY id').all().map((r) => [r.name, r.cat, r.caffeine])
      assert.deepEqual(rows, [['Monster', 'energy', 160], ['Shot', 'shot', 0], ['Whisky', 'fort', 0], ['Café', 'chaud', 80]])
    } finally {
      close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('éviter et corriger les erreurs de saisie', () => {
  const DAY = '2026-11-03'

  test('anti-doublon : même boisson et même volume à l’instant → 409 DUP si dup_check, sinon ajoutée', async () => {
    const a = await s.register('Alice')
    assert.equal((await s.drink(a.token, DAY, { dup_check: true })).status, 200)
    s.clock.t += 30e3
    const dup = await s.drink(a.token, DAY, { dup_check: true })
    assert.equal(dup.status, 409)
    assert.equal(dup.body.code, 'DUP')
    assert.equal(dup.body.ago, 30)
    // Confirmée (renvoyée sans dup_check) : ajoutée
    assert.equal((await s.drink(a.token, DAY)).status, 200)
    // Autre volume ou autre boisson : pas un doublon
    assert.equal((await s.drink(a.token, DAY, { cl: 25, dup_check: true })).status, 200)
    assert.equal((await s.drink(a.token, DAY, { ...SHOT, dup_check: true })).status, 200)
    // Passé le délai : plus un doublon
    s.clock.t += 3 * 60e3
    assert.equal((await s.drink(a.token, DAY, { dup_check: true })).status, 200)
  })

  test('changer la boisson d’une conso la garde (likes, commentaires) et recalcule les verres', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const d = (await s.drink(a.token, DAY)).body
    await s.call('PUT', `/drinks/${d.id}/like`, { token: b.token })
    await s.call('POST', `/drinks/${d.id}/comments`, { token: b.token, body: { body: 'Santé' } })
    const r = await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { product_id: null, name: 'Demi', cl: 25 } })
    assert.equal(r.status, 200)
    assert.equal(r.body.id, d.id)
    assert.equal(r.body.name, 'Demi')
    assert.equal(r.body.cl, 25)
    assert.equal(r.body.abv, 5) // pas donné : on garde
    assert.equal(r.body.units, 1)
    assert.equal(r.body.likes, 1)
    assert.equal(r.body.comments, 1)
    // Valeurs invalides refusées
    assert.equal((await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { cl: 0 } })).status, 400)
    assert.equal((await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { cat: 'nimp' } })).status, 400)
  })

  test('conso de la carte : changer de format, ou passer sur une autre fiche', async () => {
    const a = await s.register('Alice')
    const chouffe = (await s.call('POST', '/products', { token: a.token, body: { name: 'Chouffe', cat: 'biere', cl: 33, abv: 8 } })).body
    const kro = (await s.call('POST', '/products', { token: a.token, body: { name: 'Kro', cat: 'biere', cl: 25, abv: 4.2 } })).body
    const d = (await s.call('POST', '/drinks', { token: a.token, body: { day: DAY, product_id: chouffe.id, cl: 50 } })).body
    const pinte = await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { product_id: chouffe.id, cl: 25 } })
    assert.equal(pinte.body.cl, 25)
    assert.equal(pinte.body.abv, 8)
    const other = await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { product_id: kro.id } })
    assert.equal(other.body.name, 'Kro')
    assert.equal(other.body.product_id, kro.id)
    assert.equal(other.body.cl, 25) // autre fiche sans volume donné : celui de la fiche
    assert.equal(other.body.abv, 4.2)
    assert.equal((await s.call('PATCH', `/drinks/${d.id}`, { token: a.token, body: { product_id: 9999 } })).status, 404)
  })

  test('sans être admin, impossible de corriger ou supprimer la conso d’un autre', async () => {
    const a = await s.register('Alice')
    const b = await s.register('Bob')
    const d = (await s.drink(a.token, DAY)).body
    assert.equal((await s.call('PATCH', `/drinks/${d.id}`, { token: b.token, body: { cl: 25 } })).status, 404)
    assert.equal((await s.call('DELETE', `/drinks/${d.id}`, { token: b.token })).status, 404)
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM drink_edits').get().n, 0)
  })

  test('un admin corrige ou supprime la conso de quelqu’un : tracé, et la personne est prévenue', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const a = await s2.register('Alice')
      const boss = await s2.register('Boss')
      const d = (await s2.drink(a.token, DAY)).body
      const r = await s2.call('PATCH', `/drinks/${d.id}`, { token: boss.token, body: { product_id: null, name: 'Demi', cl: 25 } })
      assert.equal(r.status, 200)
      assert.equal(r.body.user_id, a.id) // reste à Alice
      const edits = s2.db.prepare('SELECT * FROM drink_edits ORDER BY id').all()
      assert.equal(edits.length, 1)
      assert.equal(edits[0].action, 'edit')
      assert.equal(edits[0].actor_id, boss.id)
      assert.equal(JSON.parse(edits[0].before).name, 'Pinte')
      assert.equal(JSON.parse(edits[0].after).name, 'Demi')

      await s2.call('DELETE', `/drinks/${d.id}`, { token: boss.token })
      assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM drinks').get().n, 0)
      const del = s2.db.prepare("SELECT * FROM drink_edits WHERE action = 'delete'").get()
      assert.equal(JSON.parse(del.before).id, d.id) // de quoi la rétablir

      const notifs = (await s2.call('GET', '/notifications', { token: a.token })).body.items
      const kinds = notifs.map((n) => n.kind)
      assert.ok(kinds.includes('admin_delete'))
      const delNotif = notifs.find((n) => n.kind === 'admin_delete')
      assert.equal(delNotif.detail, 'Demi 25 cl à 5 % du 03/11')
      assert.equal(delNotif.actor_name, 'Boss')
      // La notif de correction disparaît avec la conso supprimée ; celle de suppression reste
      assert.ok(!kinds.includes('admin_edit'))
    } finally {
      await s2.stop()
    }
  })

  test('notif de correction par un admin : ce qui a changé', async () => {
    const s2 = await start({ admins: ['boss'] })
    try {
      const a = await s2.register('Alice')
      const boss = await s2.register('Boss')
      const d = (await s2.drink(a.token, DAY)).body
      await s2.call('PATCH', `/drinks/${d.id}`, { token: boss.token, body: { product_id: null, cl: 25, day: '2026-11-02', rating: 8 } })
      const n = (await s2.call('GET', '/notifications', { token: a.token })).body.items.find((x) => x.kind === 'admin_edit')
      assert.equal(n.detail, 'Pinte 50 cl à 5 % → Pinte 25 cl à 5 % · jour : 03/11 → 02/11 · note modifiée')
      assert.equal(n.drink_id, d.id)
      // L'admin qui corrige sa propre conso : pas de trace ni de notif
      const mine = (await s2.drink(boss.token, DAY)).body
      await s2.call('PATCH', `/drinks/${mine.id}`, { token: boss.token, body: { cl: 25 } })
      assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM drink_edits').get().n, 1)
    } finally {
      await s2.stop()
    }
  })
})

describe('pause d’alcool', () => {
  const stats = (s, who, token) => s.call('GET', `/users/${who.id}/stats`, { token }).then((r) => r.body.user)

  test('démarrer, voir sur le profil, prolonger (pas raccourcir) en gardant le début', async () => {
    const a = await s.register('Bob')
    const put = (body) => s.call('PUT', '/me/pause', { token: a.token, body })
    assert.equal((await put({ from: '2026-11-03', until: '2026-11-02' })).status, 400)
    assert.equal((await put({ from: '2026-11-03', until: '2028-01-01' })).status, 400)
    assert.equal((await put({ from: 'hier', until: '2026-11-09' })).status, 400)

    const r = await put({ from: '2026-11-03', until: '2026-11-09' })
    assert.deepEqual([r.body.user.pause_from, r.body.user.pause_until, r.body.user.pause_private], ['2026-11-03', '2026-11-09', false])
    const me = (await s.call('GET', '/me', { token: a.token })).body.user
    assert.deepEqual([me.pause_from, me.pause_until], ['2026-11-03', '2026-11-09'])
    assert.deepEqual((await stats(s, a, a.token)).pause, { from: '2026-11-03', until: '2026-11-09', private: false })

    s.clock.t += 2 * 864e5
    const longer = await put({ until: '2026-11-20' })
    assert.deepEqual([longer.body.user.pause_from, longer.body.user.pause_until], ['2026-11-03', '2026-11-20'])
    assert.equal((await put({ until: '2026-11-10' })).status, 400) // raccourcir : non
  })

  test('arrêter : dans le quart d’heure, effacée en silence ; après, abandon annoncé (fil, notif, profil)', async () => {
    const a = await s.register('Bob')
    const b = await s.register('Max')
    await s.call('PUT', `/users/${a.id}/follow`, { token: b.token, body: { follow: true } })
    const put = (body) => s.call('PUT', '/me/pause', { token: a.token, body })
    const pauseKinds = async () => (await s.call('GET', '/feed', { token: b.token })).body.items.filter((x) => x.kind?.startsWith('pause_')).map((x) => x.kind)

    await put({ from: '2026-11-03', until: '2026-11-09' })
    s.clock.t += 5 * 60e3
    assert.equal((await put({ until: null })).body.quit, undefined)
    assert.deepEqual(await pauseKinds(), [])

    await put({ from: '2026-11-03', until: '2026-11-09' })
    s.clock.t += 2 * 864e5
    assert.deepEqual((await put({ until: null })).body.quit, { n: 3, total: 7 })
    assert.equal((await s.call('GET', '/me', { token: a.token })).body.user.pause_until, null)
    assert.deepEqual(await pauseKinds(), ['pause_quit', 'pause_start'])
    const notif = (await s.call('GET', '/notifications', { token: b.token })).body.items.find((n) => n.kind === 'pause_quit')
    assert.equal(notif.detail, 'Au jour 3 sur 7')
    assert.deepEqual((await stats(s, a, b.token)).pause_end, { kind: 'quit', day: '2026-11-05', n: 3, total: 7, private: false })
    // Pas de réussite (ni de titre) pour une pause abandonnée
    s.clock.t = Date.parse('2026-11-20T12:00:00+01:00')
    assert.deepEqual(await pauseKinds(), ['pause_quit', 'pause_start'])
    assert.ok(!(await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body.titles.some((t) => t.key === 'moine'))
  })

  test('craquer : la pause s’arrête, annonce dans le fil, notif aux abonnés ; « Annuler » la fait reprendre', async () => {
    const a = await s.register('Bob')
    const b = await s.register('Max')
    await s.call('PUT', `/users/${a.id}/follow`, { token: b.token, body: { follow: true } })
    await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-02', until: '2026-11-07' } })
    // Sans alcool, ou bière sans alcool (≤ 1,2 %) : rien ne se passe
    assert.equal((await s.drink(a.token, '2026-11-03', { name: 'Coca', cat: 'soft', cl: 33, abv: 0 })).body.pause_broke, undefined)
    assert.equal((await s.drink(a.token, '2026-11-03', { name: 'Blonde 0,4', cl: 33, abv: 0.4 })).body.pause_broke, undefined)
    // Avant la pause : pas un craquage non plus
    assert.equal((await s.drink(a.token, '2026-11-01')).body.pause_broke, undefined)

    const r = await s.drink(a.token, '2026-11-03')
    assert.deepEqual(r.body.pause_broke, { n: 2, total: 6 })
    assert.equal((await s.call('GET', '/me', { token: a.token })).body.user.pause_until, null)
    const st = await stats(s, a, b.token)
    assert.deepEqual([st.pause, st.pause_end], [undefined, { kind: 'broke', day: '2026-11-03', n: 2, total: 6, private: false }])
    const item = (await s.call('GET', '/feed', { token: b.token })).body.items.find((x) => x.kind === 'pause_broke')
    assert.deepEqual([item.user_id, item.n, item.total, item.drink_id], [a.id, 2, 6, r.body.id])
    const notif = () => s.call('GET', '/notifications', { token: b.token }).then((x) => x.body.items.find((n) => n.kind === 'pause_broke'))
    assert.equal((await notif()).detail, 'Au jour 2 sur 6 de sa pause')
    assert.equal((await s.drink(a.token, '2026-11-03')).body.pause_broke, undefined) // déjà arrêtée

    await s.call('DELETE', `/drinks/${r.body.id}`, { token: a.token })
    assert.equal((await s.call('GET', '/me', { token: a.token })).body.user.pause_until, '2026-11-07')
    assert.ok(!(await s.call('GET', '/feed', { token: b.token })).body.items.some((x) => x.kind === 'pause_broke'))
    assert.equal(await notif(), undefined)
  })

  test('conso corrigée en sans alcool : la pause reprend', async () => {
    const a = await s.register('Bob')
    await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-02', until: '2026-11-07' } })
    const r = await s.drink(a.token, '2026-11-03')
    await s.call('PATCH', `/drinks/${r.body.id}`, { token: a.token, body: { abv: 0 } })
    assert.equal((await s.call('GET', '/me', { token: a.token })).body.user.pause_until, '2026-11-07')
  })

  test('pause : pas de départ dans le passé ; un verre noté après coup pendant la pause la casse au lieu de la réussir', async () => {
    const a = await s.register('Bob')
    assert.equal((await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-10-01', until: '2026-11-15' } })).status, 400)
    assert.equal((await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-03', until: '2026-11-04' } })).status, 200)
    s.clock.t = Date.parse('2026-11-06T12:00:00+01:00') // pause finie
    // Noté après coup pour le 4 novembre : pas vu au moment (la pause n'était plus en cours), mais rattrapé au bilan
    await s.drink(a.token, '2026-11-04')
    await s.call('GET', '/me', { token: a.token })
    const st = (await s.call('GET', `/users/${a.id}/stats`, { token: a.token })).body
    assert.equal(st.user.pause_end?.kind, 'broke')
    assert.ok(!st.titles.some((t) => t.key === 'moine'))
  })

  test('annonces dans le fil : pause commencée, puis réussie le lendemain de son dernier jour à 6h', async () => {
    const a = await s.register('Bob')
    const b = await s.register('Max')
    const kinds = async () => (await s.call('GET', '/feed', { token: b.token })).body.items.filter((x) => x.kind?.startsWith('pause_')).map((x) => [x.kind, x.total])
    await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-03', until: '2026-11-05' } })
    assert.deepEqual(await kinds(), [['pause_start', 3]])
    s.clock.t = Date.parse('2026-11-06T05:59:00+01:00') // encore la soirée du 5
    assert.deepEqual(await kinds(), [['pause_start', 3]])
    s.clock.t = Date.parse('2026-11-06T06:01:00+01:00')
    const items = (await s.call('GET', '/feed', { token: b.token })).body.items.filter((x) => x.kind === 'pause_done')
    assert.deepEqual(items.map((x) => [x.at, x.total]), [[Date.parse('2026-11-06T06:00:00+01:00'), 3]])
    assert.deepEqual((await stats(s, a, b.token)).pause_end, { kind: 'done', day: '2026-11-05', n: 3, total: 3, private: false })
  })

  test('pause gardée pour soi : ni annonce, ni notif, ni pastille pour les autres ; les titres restent', async () => {
    const a = await s.register('Bob')
    const b = await s.register('Max')
    await s.call('PUT', `/users/${a.id}/follow`, { token: b.token, body: { follow: true } })
    const r = await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-11-03', until: '2026-11-09', private: true } })
    assert.equal(r.body.user.pause_private, true)
    assert.equal((await stats(s, a, b.token)).pause, undefined)
    assert.equal((await stats(s, a, a.token)).pause.private, true)
    const d = await s.drink(a.token, '2026-11-03')
    assert.ok(d.body.pause_broke && d.body.badges.some((x) => x.key === 'fragile'))
    assert.ok(!(await s.call('GET', '/feed', { token: b.token })).body.items.some((x) => x.kind?.startsWith('pause_')))
    assert.ok(!(await s.call('GET', '/notifications', { token: b.token })).body.items.some((n) => n.kind?.startsWith('pause_')))
    assert.equal((await stats(s, a, b.token)).pause_end, undefined)
  })

  test('pause finie depuis longtemps : plus rien sur le profil', async () => {
    const a = await s.register('Bob')
    await s.call('PUT', '/me/pause', { token: a.token, body: { from: '2026-10-20', until: '2026-10-25' } })
    const u = await stats(s, a, a.token)
    assert.deepEqual([u.pause, u.pause_end], [undefined, undefined])
  })
})
