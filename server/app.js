import express from 'express'
import compression from 'compression'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import * as webpush from 'web-push'
import { computeBadgeState, BADGES, GROUPS, isLate, dayIn } from './badges.js'
import { computeTitles, TITLES, SANS_ALCOOL } from './titles.js'

// Chaque conso est enregistrée avec son volume et son degré : le score vient de l'alcool pur réellement bu.
// 1 verre standard = 10 g d'alcool pur ; grammes = cl × 10 × degré/100 × 0,8 (densité de l'éthanol).
// Catégories = couleurs des graphes ; pour en ajouter une : ici + côté client (utils.js) + style.css.
// Les premières sont alcoolisées (elles font le score) ; les suivantes sont là pour les dégustations
// (Monster, sodas, café…) : on les note comme le reste, mais elles ne comptent pas (degré 0).
export const ALCO = ['biere', 'vin', 'fort', 'shot', 'cocktail', 'autre']
export const SOFT = ['energy', 'soft', 'chaud']
export const CATS = [...ALCO, ...SOFT]
export const MAX_REVIEW = 1000
export const MAX_COMMENT = 500
export const MAX_PHOTO = 200_000 // data URL (~150 ko) : le client compresse à ~100 ko, au-delà on refuse
export const MAX_CL = 200 // par conso (une bouteille de 1,5 L de vin passe en plusieurs fois)
export const MAX_DRINKS_PER_DAY = 100
export const MAX_CAFFEINE = 1000 // mg par conso
// Même boisson notée deux fois en si peu de temps : sans doute un double tap, le client fait confirmer
export const DUP_WINDOW = 2 * 60e3
// Caféine (mg) estimée d'une boisson d'après son nom, sa catégorie et son volume, quand personne ne l'a donnée.
// Même règle côté client (utils.js) pour préremplir le champ. Repères : expresso 80 mg, thé 40 mg,
// énergisant 32 mg/100 ml (Monster 50 cl = 160 mg), cola 10 mg/100 ml.
export function guessCaffeine({ name = '', cat, cl = 0 }) {
  const n = fold(String(name))
  if (cat === 'chaud') {
    if (/tisane|infusion|verveine|camomille|rooibos/.test(n)) return 0
    if (/deca/.test(n)) return 3
    if (/chocolat|cacao/.test(n)) return 5
    if (/\bmate\b/.test(n)) return 80
    if (/\bthe\b|tea|chai|matcha/.test(n)) return 40
    return 80
  }
  if (cat === 'energy') return Math.round(cl * 3.2)
  if (cat === 'soft') {
    if (/cola|coca|pepsi/.test(n)) return Math.round(cl)
    if (/ice ?tea|the glace|\bmate\b/.test(n)) return Math.round(cl * 1.5)
    return 0
  }
  if (cat === 'cocktail' || cat === 'shot') {
    if (/espresso|expresso|cafe|coffee/.test(n)) return 80
    if (/red ?bull|monster|bomb|energ/.test(n)) return 80
  }
  return 0
}
// Caféine d'un verre servi depuis une fiche : elle suit le volume pour une canette ou un soda (mg/100 ml),
// pas pour un café, un thé ou un cocktail (allonger un café ne rajoute pas de caféine : c'est la dose qui compte)
export const CAF_FIXED = ['chaud', 'cocktail', 'shot']
export const cafOfGlass = (prod, cl) =>
  CAF_FIXED.includes(prod.cat) || !(Number(cl) > 0) || !(prod.cl > 0) ? prod.caffeine : Math.min(MAX_CAFFEINE, (prod.caffeine * Number(cl)) / prod.cl)
export const SUSPECT_UNITS = 30 // au-delà : badge « suspect » (on ne bloque pas, on affiche)
export const EXTRAS = ['eau', 'clope'] // comptés à part, hors score
// Lieux génériques : pas un endroit précis mais une situation (le boulot de chacun, la rue, une manif…).
// Un seul lieu public par nom, partagé par tous ; pas de position, pas de compagnons de verre. Même liste côté client.
export const GENERIC_PLACES = ['Au travail', 'Dans la rue', 'En manif', 'En voyage', 'En concert', 'En festival']
/** Nom canonique d'un lieu générique (insensible à la casse et aux accents), ou null */
export const genericPlace = (name) => GENERIC_PLACES.find((g) => fold(g) === fold(String(name ?? '').trim())) ?? null
// Code de bande : 6 caractères sans ambiguïté (pas de 0/O, 1/I/L)
/**
 * Fusionne la fiche `dupId` dans `keepId` puis la supprime : verres, favoris, « déjà bue », tops suivent ;
 * la photo et les infos manquantes de la fiche gardée sont reprises du doublon. À appeler dans une transaction.
 */
export function mergeProducts(db, keepId, dupId) {
  if (keepId === dupId) return
  db.prepare('UPDATE drinks SET product_id = ? WHERE product_id = ?').run(keepId, dupId)
  for (const t of ['product_favs', 'product_tried']) {
    db.prepare(`INSERT OR IGNORE INTO ${t} (user_id, product_id, created_at) SELECT user_id, ?, created_at FROM ${t} WHERE product_id = ?`).run(keepId, dupId)
    db.prepare(`DELETE FROM ${t} WHERE product_id = ?`).run(dupId)
  }
  // Top 4 : si la fiche gardée y est déjà, la place du doublon se libère
  db.prepare('DELETE FROM user_tops WHERE product_id = ? AND user_id IN (SELECT user_id FROM user_tops WHERE product_id = ?)').run(dupId, keepId)
  db.prepare('UPDATE user_tops SET product_id = ? WHERE product_id = ?').run(keepId, dupId)
  const dup = db.prepare('SELECT photo, photo_key, maker, origin, style, description FROM products WHERE id = ?').get(dupId)
  db.prepare('DELETE FROM products WHERE id = ?').run(dupId) // avant de reprendre sa photo (clé unique)
  if (dup) {
    db.prepare(`UPDATE products SET
      photo_key = CASE WHEN photo IS NULL THEN ? ELSE photo_key END, photo = COALESCE(photo, ?),
      maker = COALESCE(maker, ?), origin = COALESCE(origin, ?), style = COALESCE(style, ?), description = COALESCE(description, ?)
      WHERE id = ?`).run(dup.photo_key, dup.photo, dup.maker, dup.origin, dup.style, dup.description, keepId)
  }
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const newCode = () => Array.from(randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('')
// Verres standard d'une conso, en SQL (préfixe de table optionnel) et en JS
const UNITS = (p = '') => `(${p}cl * ${p}abv * 0.008)`
export const unitsOf = ({ cl, abv }) => cl * abv * 0.008
const round1 = (n) => Math.round(n * 10) / 10
// Pour comparer des noms : sans accents ni casse
const fold = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

// --- Fonctions pures (testées unitairement) ----------------------------------
export const hashPin = (pin) => {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(pin, salt, 32).toString('hex')}`
}
const checkPin = (pin, stored) => {
  const [salt, hash] = stored.split(':')
  const a = Buffer.from(hash, 'hex')
  const b = scryptSync(pin, salt, 32)
  return a.length === b.length && timingSafeEqual(a, b)
}
// YYYY-MM-DD et date réelle (rejette 2026-13-45, 2026-02-30…)
export const isDay = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}
export const checkName = (name) => {
  if (name.length < 2 || name.length > 20) return 'Pseudo entre 2 et 20 caractères'
  if (/\p{Cc}/u.test(name)) return 'Caractères invisibles interdits dans le pseudo'
  return null
}
// Valide une conso envoyée par le client ; renvoie { drink } ou { error }
export const checkDrink = (b) => {
  const name = String(b.name ?? '').trim()
  const cat = String(b.cat ?? '')
  const cl = Number(b.cl)
  const abv = Number(b.abv)
  if (!name || name.length > 40 || /\p{Cc}/u.test(name)) return { error: 'Nom de boisson entre 1 et 40 caractères' }
  if (!CATS.includes(cat)) return { error: 'Catégorie inconnue' }
  if (!Number.isFinite(cl) || cl <= 0 || cl > MAX_CL) return { error: `Volume entre 0 et ${MAX_CL} cl` }
  if (!Number.isFinite(abv) || abv < 0 || abv > 100) return { error: 'Degré entre 0 et 100 %' }
  // Caféine en mg : donnée, sinon estimée
  const caffeine = b.caffeine == null || b.caffeine === '' ? guessCaffeine({ name, cat, cl }) : Number(b.caffeine)
  if (!Number.isFinite(caffeine) || caffeine < 0 || caffeine > MAX_CAFFEINE) return { error: `Caféine entre 0 et ${MAX_CAFFEINE} mg` }
  return { drink: { name, cat, cl: round1(cl), abv: SOFT.includes(cat) ? 0 : round1(abv), caffeine: Math.round(caffeine) } }
}
// Infos d'une boisson de la carte, renseignées par qui l'ajoute (toutes facultatives) : comme la fiche d'un film.
// Seuls les champs présents dans b sont renvoyés (pour un PATCH partiel). Renvoie { info } ou { error }.
export const INFO_FIELDS = { maker: ['Producteur', 60], origin: ['Origine', 40], style: ['Style', 40], description: ['Description', 1000] }
export const checkInfo = (b) => {
  const info = {}
  for (const [k, [label, max]] of Object.entries(INFO_FIELDS)) {
    if (!(k in b)) continue
    const v = b[k] == null ? '' : String(b[k]).trim()
    if (v.length > max) return { error: `${label} : ${max} caractères maximum` }
    if (k === 'description' ? /[\p{Cc}--[\n\r\t]]/v.test(v) : /\p{Cc}/u.test(v)) return { error: `${label} : caractères invisibles interdits` }
    info[k] = v || null
  }
  return { info }
}

// Note (1 à 10 = demi-étoiles), avis, photo : tous facultatifs. Renvoie { log } ou { error }.
// Seuls les champs présents dans b sont renvoyés (pour un PATCH partiel).
export const checkLog = (b) => {
  const log = {}
  if ('rating' in b) {
    const r = b.rating == null || b.rating === 0 ? null : Number(b.rating)
    if (r !== null && !(Number.isInteger(r) && r >= 1 && r <= 10)) return { error: 'Note entre ½ et 5 étoiles' }
    log.rating = r
  }
  if ('review' in b) {
    const t = b.review == null ? '' : String(b.review).trim()
    if (t.length > MAX_REVIEW) return { error: `Avis de ${MAX_REVIEW} caractères maximum` }
    log.review = t || null
  }
  if ('place' in b) {
    const t = b.place == null ? '' : String(b.place).trim()
    if (t.length > 60 || /\p{Cc}/u.test(t)) return { error: 'Lieu de 60 caractères maximum' }
    log.place = t || null
  }
  if ('photo' in b) {
    const p = b.photo == null ? null : String(b.photo)
    if (p !== null && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p)) return { error: 'Photo invalide' }
    if (p && p.length > MAX_PHOTO) return { error: 'Photo trop lourde' }
    log.photo = p
  }
  return { log }
}

// Nouveau PIN (inscription, changement) : 6 à 8 chiffres. Les PIN plus courts créés avant restent valides
// pour se connecter : la règle n'est pas rétroactive, ils seront à 6 chiffres au prochain changement.
export const PIN_RULE = /^\d{6,8}$/
const PIN_MSG = 'Le PIN doit faire 6 à 8 chiffres'
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg })
const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '')
const lockedMsg = (s) => `Trop d'essais, réessaie dans ${s > 60 ? `${Math.ceil(s / 60)} min` : `${s} s`}`
// Hash factice : la connexion prend le même temps que le pseudo existe ou non
const DUMMY_HASH = hashPin('0000')

/**
 * Crée l'app Express et sa base.
 * @param {object} o
 * @param {string} [o.dbPath]      fichier SQLite (':memory:' pour les tests)
 * @param {string} [o.inviteCode]  si défini, requis pour s'inscrire
 * @param {() => number} [o.now]   horloge en ms, injectable pour les tests
 * @param {string} [o.distDir]     front buildé à servir (prod)
 * @param {string[]} [o.admins]   pseudos admin (peuvent retirer/modifier n'importe quel produit de la carte)
 * @param {string} [o.tz]          fuseau des soirées (badges « couche-tard »…)
 * @param {string|number|boolean} [o.trustProxy]  derrière un reverse proxy : réglage Express « trust proxy »
 *                                 (ex. 1), pour que les limites par IP voient la vraie IP des visiteurs
 * @param {number} [o.sessionDays] une session inutilisée pendant ce nombre de jours expire (90 par défaut)
 */
export function createApp({ dbPath = ':memory:', inviteCode = '', now = Date.now, distDir, admins = [], tz = 'Europe/Paris', trustProxy = false, sessionDays = 90, push = null } = {}) {
  const db = new DatabaseSync(dbPath)
  // Écritures annulées (ROLLBACK) : total_changes ne redescend pas, on oublie donc à la main les calculs gardés en
  // mémoire (untilWrite), qui ont pu voir des données jamais enregistrées
  let cacheEpoch = 0
  const rollback = () => { db.exec('ROLLBACK'); cacheEpoch++ }
  const hasTable = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
  const hadGroups = hasTable('groups')
  const hadProducts = hasTable('products')
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL; -- recommandé avec WAL : moins d'écritures disque forcées, rien de perdu en cas de plantage de l'appli
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pin_hash TEXT NOT NULL,
      avatar TEXT,
      avatar_v INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- token = empreinte SHA-256 du jeton (le jeton lui-même n'est connu que du navigateur)
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS drinks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,   -- journée (YYYY-MM-DD), décidée par le client : jusqu'à 6h on compte la veille
      at INTEGER NOT NULL, -- ms
      name TEXT NOT NULL,
      cat TEXT NOT NULL,
      cl REAL NOT NULL,
      abv REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS drinks_user_day ON drinks(user_id, day);
    CREATE INDEX IF NOT EXISTS drinks_day ON drinks(day);
    -- Eau et clopes : comptées à part, hors score
    CREATE TABLE IF NOT EXISTS extras (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS extras_user_day ON extras(user_id, day);
    -- Bandes : chacune sa compet et sa carte ; on y entre avec un code
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, user_id)
    );
    -- La carte : une seule, commune à tout le monde (quelle que soit la bande), remplie par tous
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE,
      cat TEXT NOT NULL,
      cl REAL NOT NULL,
      abv REAL NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (name, abv) -- une fiche par boisson ; cl = format proposé par défaut, chaque verre a le sien
    );
    -- Favoris de chacun : raccourcis sur l'accueil
    CREATE TABLE IF NOT EXISTS product_favs (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, product_id)
    );
  `)
  // Admins : listés par pseudo dans la config (ADMINS=…), mais le droit est attaché au COMPTE qui a eu ce pseudo
  // en premier (admin_claims), pas au pseudo : si l'admin change de pseudo ou supprime son compte, personne ne
  // devient admin en reprenant le pseudo. Un pseudo d'admin déjà attribué est réservé (inscription et renommage).
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name)
  if (!userCols.includes('is_admin')) db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0')
  db.exec(`CREATE TABLE IF NOT EXISTS admin_claims (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL : compte supprimé, le pseudo reste réservé
    claimed_at INTEGER NOT NULL
  )`)
  const adminNames = admins.map((a) => a.trim().toLowerCase()).filter(Boolean)
  const isAdminName = (name) => adminNames.includes(name.toLowerCase())
  const claimOf = (name) => db.prepare('SELECT user_id FROM admin_claims WHERE name = ?').get(name)
  // Au démarrage : un pseudo d'admin pas encore attribué l'est au compte qui le porte (s'il existe)
  for (const a of adminNames) {
    const u = db.prepare('SELECT id FROM users WHERE name = ?').get(a)
    if (u && !claimOf(a)) db.prepare('INSERT INTO admin_claims (name, user_id, claimed_at) VALUES (?, ?, ?)').run(a, u.id, now())
  }
  const syncAdmins = () => {
    db.exec('UPDATE users SET is_admin = 0')
    const set = db.prepare('UPDATE users SET is_admin = 1 WHERE id = (SELECT user_id FROM admin_claims WHERE name = ?)')
    for (const a of adminNames) set.run(a)
  }
  syncAdmins()
  // Pseudo réservé : c'est un pseudo d'admin déjà attribué à un autre compte (ou à un compte supprimé)
  const reservedFor = (name, userId = null) => {
    if (!isAdminName(name)) return false
    const c = claimOf(name)
    return !!c && c.user_id !== userId
  }

  // Migration : avant les bandes, tout le monde était dans une seule compet → bande « La bande » pour tous
  if (hadProducts && !hadGroups) {
    const first = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get()
    if (first) {
      db.exec('BEGIN')
      const gid = Number(db.prepare('INSERT INTO groups (name, code, owner_id) VALUES (?, ?, ?)').run('La bande', newCode(), first.id).lastInsertRowid)
      db.prepare('INSERT INTO group_members (group_id, user_id, joined_at) SELECT ?, id, ? FROM users').run(gid, now())
      db.exec('COMMIT')
    }
  }
  // Migration : une carte par bande → une carte commune. Les doublons (même nom, volume, degré) sont
  // fusionnés sur le plus ancien ; les favoris suivent. Table recréée pour l'unicité globale.
  const productCols = db.prepare('PRAGMA table_info(products)').all().map((c) => c.name)
  if (productCols.includes('group_id')) {
    db.exec(`
      PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE products_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE, cat TEXT NOT NULL, cl REAL NOT NULL, abv REAL NOT NULL,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (name, cl, abv)
      );
      CREATE TEMP TABLE product_map AS
        SELECT p.id AS old_id, (SELECT MIN(q.id) FROM products q WHERE q.name = p.name AND q.cl = p.cl AND q.abv = p.abv) AS new_id
        FROM products p;
      INSERT INTO products_new (id, name, cat, cl, abv, created_by, created_at)
        SELECT id, name, cat, cl, abv, created_by, created_at FROM products WHERE id IN (SELECT new_id FROM product_map);
      CREATE TEMP TABLE favs_old AS SELECT * FROM product_favs;
      DELETE FROM product_favs;
      INSERT OR IGNORE INTO product_favs (user_id, product_id, created_at)
        SELECT f.user_id, m.new_id, MIN(f.created_at) FROM favs_old f JOIN product_map m ON m.old_id = f.product_id
        GROUP BY f.user_id, m.new_id;
      DROP TABLE favs_old; DROP TABLE product_map;
      DROP TABLE products; ALTER TABLE products_new RENAME TO products;
      COMMIT; PRAGMA foreign_keys = ON;
    `)
  }

  // Migration : ancienne table « entries » (compteurs par type) → une conso par verre
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get()) {
    const OLD = {
      biere: ['Demi', 'biere', 25, 5], pinte: ['Pinte', 'biere', 50, 5], vin: ['Verre de vin', 'vin', 12, 12],
      shot: ['Shot', 'shot', 3, 40], cocktail: ['Cocktail', 'cocktail', 20, 10],
    }
    const cols = db.prepare('PRAGMA table_info(entries)').all().map((c) => c.name)
    const ins = db.prepare('INSERT INTO drinks (user_id, day, at, name, cat, cl, abv) VALUES (?, ?, ?, ?, ?, ?, ?)')
    db.exec('BEGIN')
    for (const row of db.prepare('SELECT * FROM entries').all()) {
      const at = Date.parse(`${row.day}T20:00:00Z`)
      for (const [k, d] of Object.entries(OLD)) for (let i = 0; cols.includes(k) && i < row[k]; i++) ins.run(row.user_id, row.day, at, ...d)
    }
    db.exec('DROP TABLE entries; COMMIT')
  }

  // Journal façon carnet de dégustation : chaque conso peut avoir une note, un avis, une photo, et pointer
  // vers le produit de la carte (pour les avis d'un produit). Photos servies par une clé aléatoire.
  const addCols = (table, cols) => {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
    for (const [name, def] of cols) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`)
  }
  // Bande proposée (une au plus, choisie par un admin) : offerte à l'arrivée et en solo, rejoignable sans code
  addCols('groups', [['is_default', 'INTEGER NOT NULL DEFAULT 0']])
  const drinkColsBefore = db.prepare('PRAGMA table_info(drinks)').all().map((c) => c.name)
  // Lieux : une table à part, partagée par tout le monde (comme la carte), pour pouvoir un jour les placer
  // sur une carte géographique : lat/lng facultatifs, vides tant que personne ne les a renseignés.
  db.exec(`
    CREATE TABLE IF NOT EXISTS places (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE,
      lat REAL CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
      lng REAL CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
      private INTEGER NOT NULL DEFAULT 0, -- 1 : visible seulement par son créateur et les bandes autorisées
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );
  `)
  // Migration : lieux d'avant la confidentialité (nom unique partout) → colonne private, unicité par portée
  if (!db.prepare('PRAGMA table_info(places)').all().some((c) => c.name === 'private')) {
    db.exec(`PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE places_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE,
      lat REAL CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
      lng REAL CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
      private INTEGER NOT NULL DEFAULT 0, -- 1 : visible seulement par son créateur et les bandes autorisées
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
      );
      INSERT INTO places_new (id, name, lat, lng, created_by, created_at) SELECT id, name, lat, lng, created_by, created_at FROM places;
      DROP TABLE places; ALTER TABLE places_new RENAME TO places;
      COMMIT; PRAGMA foreign_keys = ON;`)
  }
  db.exec(`
    -- Unicité des noms : voir places_scope2 plus bas (un public par nom, un privé par nom et créateur, un chez-soi par personne)
    -- Bandes qui voient un lieu privé
    CREATE TABLE IF NOT EXISTS place_groups (
      place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      PRIMARY KEY (place_id, group_id)
    );
  `)
  addCols('drinks', [
    ['product_id', 'INTEGER REFERENCES products(id) ON DELETE SET NULL'],
    ['rating', 'INTEGER'],
    ['review', 'TEXT'],
    ['photo', 'TEXT'],
    ['photo_key', 'TEXT'],
    ['place_id', 'INTEGER REFERENCES places(id) ON DELETE SET NULL'], // où on l'a bue, facultatif
  ])
  // Migration : ancien lieu en texte libre sur chaque conso → table places
  if (db.prepare('PRAGMA table_info(drinks)').all().some((c) => c.name === 'place')) {
    db.exec('BEGIN')
    for (const r of db.prepare('SELECT DISTINCT place FROM drinks WHERE place IS NOT NULL').all()) {
      db.prepare('INSERT OR IGNORE INTO places (name, created_at) VALUES (?, ?)').run(r.place, now())
    }
    db.exec(`UPDATE drinks SET place_id = (SELECT id FROM places WHERE name = drinks.place) WHERE place IS NOT NULL;
      ALTER TABLE drinks DROP COLUMN place; COMMIT`)
  }
  db.exec('CREATE INDEX IF NOT EXISTS drinks_place ON drinks(place_id)')

  // « Chez moi » : un lieu par personne (home_of), affiché « Chez moi » à son propriétaire et « Chez <pseudo> »
  // aux autres (suit les changements de pseudo). Nom stocké « Chez moi » ; l'unicité est par propriétaire.
  // Sa position n'est jamais montrée aux autres (c'est une adresse perso).
  addCols('places', [['home_of', 'INTEGER REFERENCES users(id) ON DELETE CASCADE']])
  // Fiche d'un lieu : photo, description, adresse (toutes facultatives)
  addCols('places', [['photo', 'TEXT'], ['photo_key', 'TEXT'], ['description', 'TEXT'], ['address', 'TEXT']])
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS places_photo_key ON places(photo_key)')
  // Logis : un chez-soi à plusieurs (colocs, couple). home_of = qui l'a ouvert (passe à un autre habitant s'il part) ;
  // home_members = qui y habite (un seul chez-soi par personne). Un chez-soi sans habitant est un ancien chez-soi
  // (on a rejoint un logis sans y fusionner ses verres) : il garde son historique.
  const homeMembersNew = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_members'").get()
  db.exec(`
    DROP INDEX IF EXISTS places_scope;
    DROP INDEX IF EXISTS places_scope2;
    DROP INDEX IF EXISTS places_home;
    CREATE UNIQUE INDEX IF NOT EXISTS places_scope3 ON places(name COLLATE NOCASE,
      (CASE WHEN home_of IS NOT NULL THEN -id WHEN private THEN created_by ELSE 0 END));
    CREATE TABLE IF NOT EXISTS home_members (
      place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (place_id, user_id)
    );
    -- Invitations à rejoindre un logis (by_id : l'habitant qui invite)
    CREATE TABLE IF NOT EXISTS home_invites (
      place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      by_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      PRIMARY KEY (place_id, user_id)
    );
  `)
  // Migration : les lieux « Chez moi » créés à la main deviennent le chez-soi de leur créateur (un par personne)
  for (const r of db.prepare(`SELECT id, created_by FROM places WHERE home_of IS NULL AND created_by IS NOT NULL
    AND name = 'Chez moi' COLLATE NOCASE ORDER BY id`).all()) {
    if (!db.prepare('SELECT 1 FROM places WHERE home_of = ?').get(r.created_by)) {
      db.prepare("UPDATE places SET home_of = created_by, name = 'Chez moi' WHERE id = ?").run(r.id)
    }
  }
  // Table nouvelle : chaque chez-soi existant a son propriétaire pour seul habitant (une fois : après, on peut en partir)
  if (homeMembersNew) db.exec('INSERT OR IGNORE INTO home_members (place_id, user_id, joined_at) SELECT id, home_of, created_at FROM places WHERE home_of IS NOT NULL')
  addCols('products', [['photo', 'TEXT'], ['photo_key', 'TEXT'], ['maker', 'TEXT'], ['origin', 'TEXT'], ['style', 'TEXT'], ['description', 'TEXT']])
  db.exec(`
    CREATE INDEX IF NOT EXISTS drinks_at ON drinks(at);
    CREATE UNIQUE INDEX IF NOT EXISTS drinks_photo_key ON drinks(photo_key);
    CREATE UNIQUE INDEX IF NOT EXISTS products_photo_key ON products(photo_key);
    -- Top 4 de chacun (4 places, un produit de la carte par place)
    -- « Déjà bue » : je l'ai bue un jour, sans date ni note (hors score, hors journal)
    CREATE TABLE IF NOT EXISTS product_tried (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, product_id)
    );
    -- Abonnements (follow) : à côté des bandes ; le fil « Abonnements » et les avis viennent aussi des gens suivis
    CREATE TABLE IF NOT EXISTS follows (
      follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (follower_id, followee_id)
    );
    CREATE TABLE IF NOT EXISTS user_tops (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 3),
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, slot)
    );
    -- Commentaires sous les consos des gens (partent avec la conso ou le compte)
    CREATE TABLE IF NOT EXISTS drink_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      drink_id INTEGER NOT NULL REFERENCES drinks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS drink_comments_drink ON drink_comments(drink_id, at);
    -- Likes sur les consos (un par personne)
    CREATE TABLE IF NOT EXISTS drink_likes (
      drink_id INTEGER NOT NULL REFERENCES drinks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      PRIMARY KEY (drink_id, user_id)
    );
    -- Likes sur les commentaires
    CREATE TABLE IF NOT EXISTS comment_likes (
      comment_id INTEGER NOT NULL REFERENCES drink_comments(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      PRIMARY KEY (comment_id, user_id)
    );
    -- Notifs : quelqu'un a liké / commenté ma conso, répondu sous une conso que j'ai commentée, m'a suivi.
    -- Elles disparaissent avec ce qui les a causées (like retiré, commentaire supprimé, conso supprimée…).
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      drink_id INTEGER REFERENCES drinks(id) ON DELETE CASCADE,
      comment_id INTEGER REFERENCES drink_comments(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      read INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, at);
  `)
  // Succès déjà débloqués (pour ne notifier qu'une fois). Table nouvelle : on la remplira sans notifier (voir plus bas).
  const badgesTableNew = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_badges'").get()
  db.exec(`CREATE TABLE IF NOT EXISTS user_badges (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
  )`)
  addCols('notifications', [['badge', 'TEXT']]) // kind = 'badge' : clé du succès débloqué (kind = 'title' : clé du titre)
  // kind = 'admin_edit' / 'admin_delete' : ce qu'un admin a corrigé (« Pinte 50 cl → Demi 25 cl »), lisible même conso supprimée
  addCols('notifications', [['detail', 'TEXT']])
  // Journal des corrections faites par un admin sur la conso de quelqu'un d'autre : avant / après (JSON),
  // de quoi retrouver ou rétablir une conso sans fouiller les sauvegardes
  db.exec(`CREATE TABLE IF NOT EXISTS drink_edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drink_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    before TEXT NOT NULL,
    after TEXT,
    at INTEGER NOT NULL
  )`)
  // Titres cachés débloqués (voir titles.js) ; users.title = celui affiché sous le pseudo
  // (NULL : pas encore choisi, le prochain débloqué s'affiche ; '' : aucun, choisi exprès)
  const titlesTableNew = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_titles'").get()
  db.exec(`CREATE TABLE IF NOT EXISTS user_titles (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
  )`)
  addCols('users', [['title', 'TEXT']])
  // Profil privé : seuls ceux qui partagent une de ses bandes et ses abonnés acceptés voient ses consos.
  // Suivre un profil privé envoie une demande (follows.pending = 1) qu'il accepte ou refuse.
  addCols('users', [['private', 'INTEGER NOT NULL DEFAULT 0']])
  addCols('follows', [['pending', 'INTEGER NOT NULL DEFAULT 0']])
  // Pauses d'alcool : du jour from_day au jour until_day inclus (journées YYYY-MM-DD, comme les consos).
  // broke_drink_id : le verre d'alcool noté pendant la pause, qui l'a arrêtée. Verre supprimé (« Annuler ») = pause qui reprend.
  // quit_day / quit_at : arrêtée avant la fin depuis les réglages (abandon, annoncé). private : rien d'annoncé ni d'affiché.
  db.exec(`CREATE TABLE IF NOT EXISTS pauses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    from_day TEXT NOT NULL,
    until_day TEXT NOT NULL,
    broke_drink_id INTEGER REFERENCES drinks(id) ON DELETE SET NULL,
    credited INTEGER NOT NULL DEFAULT 0, -- réussie et comptée pour les titres
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pauses_user ON pauses(user_id, id);
  CREATE INDEX IF NOT EXISTS pauses_broke ON pauses(broke_drink_id)`)
  addCols('pauses', [['credited', 'INTEGER NOT NULL DEFAULT 0'], ['quit_day', 'TEXT'], ['quit_at', 'INTEGER'], ['private', 'INTEGER NOT NULL DEFAULT 0']])
  // shown = annoncé dans le fil d'activité (0 pour ceux enregistrés en silence : déjà là avant, pas « nouveaux »)
  if (!db.prepare('PRAGMA table_info(user_badges)').all().some((c) => c.name === 'shown')) {
    db.exec('ALTER TABLE user_badges ADD COLUMN shown INTEGER NOT NULL DEFAULT 0')
  }
  // Consos d'avant : rattachées au produit de la carte de même nom, volume et degré
  if (!drinkColsBefore.includes('product_id')) {
    db.exec(`UPDATE drinks SET product_id = (
      SELECT p.id FROM products p WHERE p.name = drinks.name COLLATE NOCASE AND p.cl = drinks.cl AND p.abv = drinks.abv
    )`)
  }
  // Migration : une fiche par boisson, plus une par contenance (« Kronenbourg 25 cl » et « 50 cl » → une seule).
  // Les doublons (même nom sans la casse, même degré) sont fusionnés sur la fiche la plus bue (puis la plus ancienne),
  // puis la table est recréée avec l'unicité (nom, degré).
  const productsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'products'").get().sql
  if (/UNIQUE \(name, cl, abv\)/.test(productsSql)) {
    const groups = db.prepare(`
      SELECT p.id, p.name, p.abv, (SELECT COUNT(*) FROM drinks d WHERE d.product_id = p.id) AS n FROM products p
      ORDER BY lower(p.name), p.abv, n DESC, p.id
    `).all()
    const keepOf = new Map()
    db.exec('BEGIN')
    for (const p of groups) {
      const k = `${p.name.toLowerCase()}|${p.abv}`
      if (!keepOf.has(k)) keepOf.set(k, p.id)
      else mergeProducts(db, keepOf.get(k), p.id)
    }
    db.exec('COMMIT')
    db.exec(`
      PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE products_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE, cat TEXT NOT NULL, cl REAL NOT NULL, abv REAL NOT NULL,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        photo TEXT, photo_key TEXT, maker TEXT, origin TEXT, style TEXT, description TEXT,
        UNIQUE (name, abv)
      );
      INSERT INTO products_new (id, name, cat, cl, abv, created_by, created_at, photo, photo_key, maker, origin, style, description)
        SELECT id, name, cat, cl, abv, created_by, created_at, photo, photo_key, maker, origin, style, description FROM products;
      DROP TABLE products; ALTER TABLE products_new RENAME TO products;
      CREATE UNIQUE INDEX IF NOT EXISTS products_photo_key ON products(photo_key);
      COMMIT; PRAGMA foreign_keys = ON;
    `)
  }
  // Caféine (mg) de chaque conso et de chaque fiche de la carte. À l'ajout de la colonne : estimée pour l'existant,
  // et les « Shot » notés en alcool fort (avant la catégorie shot) y passent.
  if (!db.prepare('PRAGMA table_info(drinks)').all().some((c) => c.name === 'caffeine')) {
    db.exec('BEGIN')
    for (const t of ['drinks', 'products']) {
      db.exec(`ALTER TABLE ${t} ADD COLUMN caffeine INTEGER NOT NULL DEFAULT 0`)
      db.exec(`UPDATE ${t} SET cat = 'shot' WHERE cat = 'fort' AND name = 'Shot' COLLATE NOCASE`)
      const set = db.prepare(`UPDATE ${t} SET caffeine = ? WHERE id = ?`)
      for (const r of db.prepare(`SELECT id, name, cat, cl FROM ${t} WHERE cat IN ('chaud', 'energy', 'soft', 'cocktail', 'shot')`).all()) {
        const mg = guessCaffeine(r)
        if (mg) set.run(mg, r.id)
      }
    }
    db.exec('COMMIT')
  }
  const photoKey = () => randomBytes(12).toString('hex')

  // Dernier jour saisissable : demain en UTC, pour laisser de la marge aux fuseaux horaires
  const maxEntryDay = () => new Date(now() + 36 * 3600e3).toISOString().slice(0, 10)
  // Sessions : on ne garde en base que l'empreinte du jeton (une fuite de la base ne donne pas de sessions),
  // et une session inutilisée pendant `sessionDays` jours expire.
  const tokenHash = (t) => createHash('sha256').update(t).digest('hex')
  if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'last_used')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0')
    // Anciens jetons stockés en clair (48 caractères) → leur empreinte (64)
    for (const r of db.prepare('SELECT token FROM sessions WHERE length(token) = 48').all()) {
      db.prepare('UPDATE sessions SET token = ?, last_used = ? WHERE token = ?').run(tokenHash(r.token), now(), r.token)
    }
  }
  const SESSION_TTL = sessionDays * 864e5
  const newSession = (userId) => {
    const token = randomBytes(32).toString('hex')
    db.prepare('INSERT INTO sessions (token, user_id, last_used) VALUES (?, ?, ?)').run(tokenHash(token), userId, now())
    return token
  }

  // Anti-bruteforce du PIN : après 5 échecs, blocage croissant (30 s, 1 min, 2 min… max 15 min)
  const attempts = new Map() // clé -> { fails, until, last }
  const lockedFor = (key) => {
    const a = attempts.get(key)
    return a && a.until > Date.now() ? Math.ceil((a.until - Date.now()) / 1000) : 0
  }
  const recordFail = (key) => {
    const a = attempts.get(key) || { fails: 0, until: 0 }
    a.fails++
    a.last = Date.now()
    if (a.fails >= 5) a.until = Date.now() + Math.min(15 * 60e3, 30e3 * 2 ** (a.fails - 5))
    attempts.set(key, a)
  }
  // Limites par adresse IP (fenêtre glissante simple) : essais de PIN ratés tous comptes confondus (contre le
  // « 1234 sur tous les pseudos »), inscriptions, codes de bande faux (contre l'énumération des codes).
  const hits = new Map() // clé -> { n, reset }
  const overLimit = (key, max) => (hits.get(key)?.reset > Date.now() ? hits.get(key).n >= max : false)
  const hit = (key, windowMs) => {
    const h = hits.get(key)
    if (h && h.reset > Date.now()) h.n++
    else hits.set(key, { n: 1, reset: Date.now() + windowMs })
  }
  const LIMITS = { loginFail: [30, 15 * 60e3], loginName: [100, 3600e3], register: [10, 3600e3], joinFail: [20, 3600e3] }
  const blocked = (kind, req) => overLimit(`${kind}:${req.ip}`, LIMITS[kind][0])
  const count = (kind, req) => hit(`${kind}:${req.ip}`, LIMITS[kind][1])
  const purge = setInterval(() => {
    for (const [k, a] of attempts) if (Date.now() - a.last > 3600e3) attempts.delete(k)
    for (const [k, h] of hits) if (h.reset < Date.now()) hits.delete(k)
    // Garde-fou mémoire : des milliers de pseudos inventés ne font pas gonfler la table indéfiniment
    if (attempts.size > 10_000) attempts.clear()
    if (hits.size > 50_000) hits.clear()
  }, 600e3)
  purge.unref()

  // Lieux privés : visibles par leur créateur et les membres des bandes autorisées. `viewer` = qui fait la requête
  // (fixé par auth ; les requêtes SQLite sont synchrones, donc pas de mélange entre deux requêtes HTTP).
  let viewer = 0
  // (un logis privé : aussi tous ses habitants)
  const canSeePlaceStmt = db.prepare(`SELECT 1 FROM places pl WHERE pl.id = :id AND (pl.private = 0 OR pl.created_by = :u
    OR EXISTS (SELECT 1 FROM home_members hm WHERE hm.place_id = pl.id AND hm.user_id = :u)
    OR EXISTS (SELECT 1 FROM place_groups pg JOIN group_members gm ON gm.group_id = pg.group_id WHERE pg.place_id = pl.id AND gm.user_id = :u))`)
  const canSeePlace = { get: (id, u) => canSeePlaceStmt.get({ id, u }) }
  // La carte : mon dernier format de chaque bière (my_cl), sa note, ses favoris, sans relire tous les verres
  db.exec(`
    CREATE INDEX IF NOT EXISTS drinks_product_user_at ON drinks(product_id, user_id, at, id);
    CREATE INDEX IF NOT EXISTS drinks_product_rating ON drinks(product_id, rating);
    CREATE INDEX IF NOT EXISTS product_favs_product ON product_favs(product_id);
    -- remplacé par les deux ci-dessus (qui commencent aussi par product_id)
    DROP INDEX IF EXISTS drinks_product;
  `)
  // (index drinks_product_user_at imposé : celui des consos d'une personne lui ferait relire tous ses verres)
  const lastCl = db.prepare('SELECT cl FROM drinks INDEXED BY drinks_product_user_at WHERE product_id = ? AND user_id = ? ORDER BY at DESC, id DESC LIMIT 1')
  db.function('my_cl', (pid) => lastCl.get(pid, viewer)?.cl ?? null)
  db.function('viewer_id', () => viewer)
  db.function('place_visible', (id) => (id != null && canSeePlace.get(id, viewer, viewer) ? 1 : 0))
  // Nom affiché d'un lieu. Un chez-soi : « Chez moi » pour ses habitants ; pour les autres, son nom s'il en a un
  // (« La coloc »), sinon « Chez Max », « Chez Max et Léa », « Chez Max, Léa et Tom » (suit les pseudos).
  // Sans habitant (ancien chez-soi) : « Mon ancien chez-moi » / « Ancien chez Max ».
  const placeRow = db.prepare('SELECT pl.name, pl.home_of, u.name AS owner FROM places pl LEFT JOIN users u ON u.id = pl.home_of WHERE pl.id = ?')
  const homeMembers = db.prepare('SELECT u.id, u.name, u.avatar_v FROM home_members hm JOIN users u ON u.id = hm.user_id WHERE hm.place_id = ? ORDER BY hm.joined_at, u.id')
  const andList = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} et ${names.at(-1)}`)
  // Un habitant au profil privé que `who` ne voit pas n'est pas nommé (« Chez Max et 1 autre », « Un chez-soi »).
  const labelOf = (id, who) => {
    const r = id == null ? null : placeRow.get(id)
    if (!r) return null
    if (r.home_of == null) return r.name
    const members = homeMembers.all(id)
    if (members.some((m) => m.id === who)) return 'Chez moi'
    if (!/^chez moi$/i.test(r.name)) return r.name
    if (!members.length) return r.home_of === who ? 'Mon ancien chez-moi' : seesUser(who, r.home_of) ? `Ancien chez ${r.owner}` : 'Un ancien chez-soi'
    const shown = members.filter((m) => seesUser(who, m.id)).map((m) => m.name)
    const hidden = members.length - shown.length
    if (!shown.length) return 'Un chez-soi'
    return `Chez ${andList(hidden ? [...shown, `${hidden} autre${hidden > 1 ? 's' : ''}`] : shown)}`
  }
  db.function('place_label', (id) => labelOf(id, viewer))
  // Comme SEES (plus bas), pour un spectateur donné : `who` voit-il le profil de `target` ?
  const seesStmt = db.prepare(`SELECT 1 FROM users u WHERE u.id = :t AND (u.id = :w OR u.private = 0
    OR u.id IN (SELECT m2.user_id FROM group_members m1 JOIN group_members m2 ON m2.group_id = m1.group_id WHERE m1.user_id = :w)
    OR u.id IN (SELECT followee_id FROM follows WHERE follower_id = :w AND pending = 0))`)
  const seesUser = (who, target) => !!seesStmt.get({ w: who, t: target })
  // J'y habite (sa position et son adresse ne sont montrées qu'à ses habitants)
  const livesIn = db.prepare('SELECT 1 FROM home_members WHERE place_id = ? AND user_id = ?')
  db.function('my_home', (id) => (id != null && livesIn.get(id, viewer) ? 1 : 0))
  // Mon chez-soi (id), ou undefined
  const homeOf = (userId) => db.prepare('SELECT place_id FROM home_members WHERE user_id = ?').get(userId)?.place_id

  const auth = (req, res, next) => {
    const token = bearer(req)
    const hash = token ? tokenHash(token) : null
    const user = hash
      ? db.prepare('SELECT u.id, u.name, u.avatar_v, u.is_admin, u.private, p.from_day AS pause_from, p.until_day AS pause_until, p.private AS pause_private, s.last_used FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN pauses p ON p.id = (SELECT MAX(id) FROM pauses WHERE user_id = u.id AND broke_drink_id IS NULL AND quit_day IS NULL) WHERE s.token = ?').get(hash)
      : null
    if (user && now() - user.last_used > SESSION_TTL) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(hash)
      return bad(res, 'Session expirée, reconnecte-toi', 401)
    }
    if (!user) return bad(res, 'Non connecté', 401)
    // Dernière utilisation, mise à jour au plus une fois par heure
    if (now() - user.last_used > 3600e3) db.prepare('UPDATE sessions SET last_used = ? WHERE token = ?').run(now(), hash)
    delete user.last_used
    req.user = { ...user, is_admin: !!user.is_admin, private: !!user.private, pause_private: !!user.pause_private }
    viewer = user.id
    next()
  }

  // Bande courante : en-tête X-Group (sinon la première rejointe). Les routes « de bande » en ont besoin.
  const myGroups = (userId) => db.prepare(`
    SELECT g.id, g.name, g.code, g.owner_id, g.is_default, (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS members
    FROM group_members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = ? ORDER BY m.joined_at, g.id
  `).all(userId)
  const userExists = (id) => !!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)
  // Bande proposée à tous : rejoignable sans code, donc jamais destinataire d'un lieu privé
  const isOpenGroup = (id) => !!db.prepare('SELECT 1 FROM groups WHERE id = ? AND is_default = 1').get(Number(id))
  const isMember = (groupId, userId) => !!db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId)
  const group = (req, res, next) => {
    const wanted = Number(req.headers['x-group'])
    const g = wanted
      ? db.prepare('SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE g.id = ? AND m.user_id = ?').get(wanted, req.user.id)
      : myGroups(req.user.id)[0]
    if (!g) return res.status(409).json({ error: wanted ? "Tu n'es pas dans cette bande" : 'Rejoins ou crée une bande', code: 'NO_GROUP' })
    req.group = g
    req.memberIds = db.prepare('SELECT user_id FROM group_members WHERE group_id = ?').all(g.id).map((r) => r.user_id)
    next()
  }
  // Variante tolérante : sans bande, on continue en solo (req.group = null, seul membre = soi)
  const groupOrSolo = (req, res, next) => {
    if (req.headers['x-group'] || myGroups(req.user.id).length) return group(req, res, next)
    req.group = null
    req.memberIds = [req.user.id]
    next()
  }
  // Qui voit les consos de qui : soi, les profils publics, ceux avec qui on partage une bande, ceux dont on est
  // abonné accepté. En SQL (colonne d'id d'utilisateur), pour filtrer les listes ; et pour une personne donnée.
  const SEES = (col) => `(${col} = viewer_id() OR ${col} IN (SELECT id FROM users WHERE private = 0)
    OR ${col} IN (SELECT m2.user_id FROM group_members m1 JOIN group_members m2 ON m2.group_id = m1.group_id WHERE m1.user_id = viewer_id())
    OR ${col} IN (SELECT followee_id FROM follows WHERE follower_id = viewer_id() AND pending = 0))`
  const canSee = (userId) => !!db.prepare(`SELECT ${SEES('u.id')} AS ok FROM users u WHERE u.id = ?`).get(userId)?.ok
  const sharesBand = (a, b) => !!db.prepare(`SELECT 1 FROM group_members m1 JOIN group_members m2 ON m2.group_id = m1.group_id
    WHERE m1.user_id = ? AND m2.user_id = ?`).get(a, b)
  // Route d'un profil (:id) : 404 s'il n'existe pas, 403 s'il est privé et que je ne le vois pas
  const visibleUser = (req, res, next) => {
    const id = Number(req.params.id)
    if (!userExists(id)) return bad(res, 'Joueur introuvable', 404)
    if (!canSee(id)) return bad(res, 'Profil privé', 403)
    next()
  }
  // Une conso : visible si son auteur l'est (sinon 404 : on ne confirme pas qu'elle existe)
  const visibleDrink = (req, res, next) => {
    const owner = db.prepare('SELECT user_id FROM drinks WHERE id = ?').get(Number(req.params.id))?.user_id
    if (!owner || !canSee(owner)) return bad(res, 'Conso introuvable', 404)
    next()
  }
  // Où j'en suis avec quelqu'un : 'yes' (abonné), 'pending' (demande envoyée) ou 'none'
  const followState = (followerId, followeeId) => {
    const f = db.prepare('SELECT pending FROM follows WHERE follower_id = ? AND followee_id = ?').get(followerId, followeeId)
    return !f ? 'none' : f.pending ? 'pending' : 'yes'
  }
  // Peut modifier/retirer un produit de la carte commune : son auteur, ou un admin
  const canManage = (p, req) => p.created_by === req.user.id || req.user.is_admin
  const joinGroup = (groupId, userId) =>
    db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)').run(groupId, userId, now())
  const groupOut = (g) => ({ id: g.id, name: g.name, code: g.code, owner_id: g.owner_id, members: g.members, is_default: !!g.is_default })
  const freshCode = () => {
    let code
    do code = newCode()
    while (db.prepare('SELECT 1 FROM groups WHERE code = ?').get(code))
    return code
  }
  const badGroupName = (name) => name.length < 2 || name.length > 30 || /\p{Cc}/u.test(name)

  // Badges d'une personne ; `newBadges(userId, fn)` donne ceux débloqués par fn()
  const historyOf = (userId) => ({
    drinks: db.prepare(`
      SELECT d.day, d.at, d.name, d.cat, d.cl, d.abv, d.caffeine, d.rating, d.review, d.photo_key IS NOT NULL AS photo, d.place_id,
        pl.home_of IS NOT NULL AS home, pl.home_of IS NULL AND pl.name IN (${GENERIC_PLACES.map(() => '?').join(',')}) AS generic
      FROM drinks d LEFT JOIN places pl ON pl.id = d.place_id WHERE d.user_id = ?
    `).all(...GENERIC_PLACES, userId),
    extras: db.prepare('SELECT day, at, kind FROM extras WHERE user_id = ?').all(userId),
    social: {
      comments: db.prepare('SELECT COUNT(*) AS n FROM drink_comments WHERE user_id = ?').get(userId).n,
      likes: db.prepare('SELECT COUNT(*) AS n FROM drink_likes k JOIN drinks d ON d.id = k.drink_id WHERE d.user_id = ? AND k.user_id != ?').get(userId, userId).n,
      followers: db.prepare('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ? AND pending = 0').get(userId).n,
    },
    tz,
  })
  // --- Notifs push (Web Push) : la notif arrive aussi sur le téléphone, appli fermée ---------------------------
  // Désactivées sans clés VAPID (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY). Un abonnement = un navigateur, rattaché à la
  // session qui l'a créé : déconnexion, changement de PIN, session expirée → plus rien n'arrive sur ce téléphone.
  // Coût : une requête sortante par notif et par téléphone abonné, au moment où elle est créée. Rien en boucle.
  db.exec(`CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY,
    session TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);`)
  // Index ajoutés après coup (créés au démarrage s'ils manquent : rapide, sans toucher aux données)
  //  - fil d'activité : les dernières consos de quelques personnes, dans l'ordre ;
  //  - notifications retirées avec leur conso, leur commentaire ou leur auteur ; chez-soi d'une personne.
  db.exec(`
    CREATE INDEX IF NOT EXISTS drinks_user_at ON drinks(user_id, at, id);
    CREATE INDEX IF NOT EXISTS drinks_place_at ON drinks(place_id, at, id);
    CREATE INDEX IF NOT EXISTS notifications_drink ON notifications(drink_id);
    CREATE INDEX IF NOT EXISTS notifications_comment ON notifications(comment_id);
    CREATE INDEX IF NOT EXISTS notifications_actor ON notifications(actor_id);
    CREATE INDEX IF NOT EXISTS places_home_of ON places(home_of);
  `)
  const pushOn = !!(push?.publicKey && push?.privateKey)
  if (pushOn && !push.send) webpush.setVapidDetails(push.subject || 'mailto:ardoise@example.com', push.publicKey, push.privateKey)
  const pushSend = push?.send ?? ((sub, body, opts) => webpush.sendNotification(sub, body, opts)) // `send` : remplaçable (tests)
  const recentPush = new Map() // anti-rafale : like, unlike, like… → une seule notif par 10 min
  /** Envoie { title, body, url, tag } aux téléphones abonnés de la personne (sans attendre la réponse) */
  function pushTo(userId, payload) {
    if (!pushOn || !userId) return 0
    const key = `${userId}:${payload.tag}`
    if (now() - (recentPush.get(key) ?? -Infinity) < 10 * 60e3) return 0
    if (recentPush.size > 5000) recentPush.clear()
    recentPush.set(key, now())
    const subs = db.prepare(`
      SELECT p.endpoint, p.p256dh, p.auth FROM push_subs p JOIN sessions s ON s.token = p.session
      WHERE p.user_id = ? AND s.last_used > ?
    `).all(userId, now() - SESSION_TTL)
    for (const sub of subs) {
      Promise.resolve()
        .then(() => pushSend({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: 86400, urgency: 'normal' }))
        .catch((err) => {
          // 404 / 410 : appli désinstallée, notifs coupées… l'abonnement est mort
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            try { db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(sub.endpoint) } catch { /* base fermée */ }
          } else console.warn('Notif push non envoyée :', err?.statusCode ?? err?.message)
        })
    }
    return subs.length
  }
  // Même texte que la page Notifs du client
  const PUSH_TEXT = {
    like: 'a liké ta conso', comment: 'a commenté ta conso', reply: 'a aussi commenté', comment_like: 'a liké ton commentaire', follow: 'te suit',
    follow_request: 'veut te suivre', follow_accept: 'a accepté ta demande d’abonnement',
    admin_edit: 'a corrigé ta conso', admin_delete: 'a supprimé ta conso', pause_broke: 'a craqué 🌱', pause_quit: 'a abandonné sa pause 🌱',
    home_invite: 't’invite dans son logis 🏠', home_accept: 'a rejoint ton logis 🏠',
  }
  function pushNotif(userId, actorId, kind, drinkId, commentId, detail = null) {
    if (!pushOn || !PUSH_TEXT[kind]) return
    const actor = db.prepare('SELECT name FROM users WHERE id = ?').get(actorId)?.name ?? 'Quelqu’un'
    const drink = drinkId ? db.prepare('SELECT name FROM drinks WHERE id = ?').get(drinkId)?.name : null
    const comment = commentId ? db.prepare('SELECT SUBSTR(body, 1, 140) AS b FROM drink_comments WHERE id = ?').get(commentId)?.b : null
    pushTo(userId, {
      title: `${actor} ${PUSH_TEXT[kind]}`,
      body: detail ?? (comment ? (kind === 'comment_like' ? `« ${comment} »` : `${drink ? `${drink} · ` : ''}« ${comment} »`) : drink ?? ''),
      url: drinkId ? `/conso/${drinkId}` : ['follow_request', 'admin_delete', 'home_invite'].includes(kind) ? '/notifs' : `/profil/${actorId}`,
      tag: [kind, drinkId, commentId, actorId].join(':'),
    })
  }

  // Journée en cours (jusqu'à 6h on compte la veille) : les victoires comptent les journées terminées
  const todayDay = () => dayIn(now(), tz)
  // Calculs lourds refaits tant que rien n'a changé (succès d'un profil, victoires d'une bande) : gardés jusqu'à la
  // prochaine écriture en base (total_changes : toute écriture de l'appli passe par cette connexion) ou au changement
  // de journée. Les écritures sont rares (une conso, un like…), les consultations nombreuses.
  const changesStmt = db.prepare('SELECT total_changes() AS n')
  const untilWrite = (fn) => {
    let ver = null
    let memo = new Map()
    return (...args) => {
      const v = `${changesStmt.get().n}|${cacheEpoch}|${todayDay()}`
      if (v !== ver) { ver = v; memo = new Map() }
      const k = args.filter((a) => typeof a !== 'function').join('|')
      if (!memo.has(k)) memo.set(k, fn(...args))
      return memo.get(k)
    }
  }
  // Victoires pour les succès : la meilleure de ses bandes
  const bestWins = (userId) => Math.max(0, ...db.prepare('SELECT group_id FROM group_members WHERE user_id = ?').all(userId)
    .map(({ group_id }) => winsMap(todayDay(), group_id)[userId] || 0))
  const BADGE = new Map(BADGES.map((b) => [b.key, b]))
  // Succès d'une personne calculés sur tout son historique (gardés jusqu'à la prochaine écriture, voir untilWrite)
  // (hist renvoyé aussi : syncTitles s'en sert)
  const badgeStateOf = untilWrite((userId) => {
    const hist = historyOf(userId)
    return { ...computeBadgeState({ ...hist, wins: bestWins(userId) }), hist }
  })
  // Enregistre les succès nouvellement obtenus et les notifie (une seule fois, même si on les reperd puis regagne).
  // read : déjà fêtés à l'écran (toast après une conso) → la notif arrive lue. silent : pas de notif (remplissage initial).
  const syncBadges = (userId, { read = false, silent = false } = {}) => {
    const { got, hist } = badgeStateOf(userId)
    const have = new Set(db.prepare('SELECT key FROM user_badges WHERE user_id = ?').all(userId).map((r) => r.key))
    const fresh = BADGES.filter((b) => got.has(b.key) && !have.has(b.key))
    const at = now()
    for (const b of fresh) {
      db.prepare('INSERT OR IGNORE INTO user_badges (user_id, key, at, shown) VALUES (?, ?, ?, ?)').run(userId, b.key, at, silent ? 0 : 1)
      if (!silent) db.prepare("INSERT INTO notifications (user_id, actor_id, kind, badge, at, read) VALUES (?, ?, 'badge', ?, ?, ?)").run(userId, userId, b.key, at, read ? 1 : 0)
    }
    // Sur le téléphone, sauf s'ils viennent d'être fêtés à l'écran (read) : une notif pour le lot
    if (fresh.length && !silent && !read) {
      pushTo(userId, {
        title: fresh.length === 1 ? `${fresh[0].icon} Succès débloqué : ${fresh[0].label}` : `🏅 ${fresh.length} succès débloqués`,
        body: fresh.length === 1 ? fresh[0].desc : fresh.map((b) => `${b.icon} ${b.label}`).join(' · '),
        url: `/profil/${userId}?onglet=badges`,
        tag: `badge:${fresh.map((b) => b.key).join(',')}`,
      })
    }
    return [...fresh, ...syncTitles(userId, hist, { read, silent })]
  }
  // Pauses d'alcool d'une personne pour les titres : réussies (finies sans craquer ni abandonner) ou cassées (au jour n)
  const pausesOf = (userId) => db.prepare(`
    SELECT p.from_day, p.until_day, p.quit_day, d.day AS broke FROM pauses p LEFT JOIN drinks d ON d.id = p.broke_drink_id WHERE p.user_id = ?
  `).all(userId).map((p) => ({
    total: (Date.parse(p.until_day) - Date.parse(p.from_day)) / 864e5 + 1,
    done: !p.broke && !p.quit_day && p.until_day < todayDay(),
    brokeDay: p.broke ? (Date.parse(p.broke) - Date.parse(p.from_day)) / 864e5 + 1 : null,
  }))
  // Titres cachés : même principe que les succès. Renvoie les nouveaux, au format { kind: 'title', key, label, how, icon }.
  const TITLE = new Map(TITLES.map((t) => [t.key, t]))
  const titleOut = (key) => { const t = TITLE.get(key); return t && { kind: 'title', key, label: t.label, how: t.how, icon: '🏷️' } }
  // hist : son historique s'il est déjà chargé (syncBadges : { drinks, extras }), sinon relu
  const syncTitles = (userId, hist, { read = false, silent = false } = {}) => {
    const got = computeTitles({
      drinks: hist?.drinks ?? db.prepare('SELECT name, cat, abv, day, caffeine FROM drinks WHERE user_id = ?').all(userId),
      // Clopes et verres d'eau : { clope: n, eau: n }
      extras: hist ? hist.extras.reduce((m, x) => ((m[x.kind] = (m[x.kind] ?? 0) + 1), m), {})
        : Object.fromEntries(db.prepare('SELECT kind, COUNT(*) AS n FROM extras WHERE user_id = ? GROUP BY kind').all(userId).map((r) => [r.kind, r.n])),
      pauses: pausesOf(userId),
    })
    const have = new Set(db.prepare('SELECT key FROM user_titles WHERE user_id = ?').all(userId).map((r) => r.key))
    const fresh = TITLES.filter((t) => got.has(t.key) && !have.has(t.key))
    if (!fresh.length) return []
    const at = now()
    for (const t of fresh) {
      db.prepare('INSERT OR IGNORE INTO user_titles (user_id, key, at) VALUES (?, ?, ?)').run(userId, t.key, at)
      if (!silent) db.prepare("INSERT INTO notifications (user_id, actor_id, kind, badge, at, read) VALUES (?, ?, 'title', ?, ?, ?)").run(userId, userId, t.key, at, read ? 1 : 0)
    }
    // Pas encore de titre choisi : le nouveau s'affiche (plusieurs d'un coup : le plus dur à avoir)
    const pick = [...fresh].sort((x, y) => y.n - x.n)[0]
    db.prepare('UPDATE users SET title = ? WHERE id = ? AND title IS NULL').run(pick.key, userId)
    if (!silent && !read) {
      pushTo(userId, {
        title: fresh.length === 1 ? `🏷️ Titre débloqué : ${fresh[0].label}` : `🏷️ ${fresh.length} titres débloqués`,
        body: fresh.map((t) => `${t.label} (${t.how})`).join(' · '),
        url: `/profil/${userId}?onglet=badges`,
        tag: `title:${fresh.map((t) => t.key).join(',')}`,
      })
    }
    return fresh.map((t) => titleOut(t.key))
  }
  // Titre affiché d'une personne (libellé), s'il est choisi et débloqué
  const shownTitle = (userId) => {
    const k = db.prepare('SELECT u.title FROM users u JOIN user_titles t ON t.user_id = u.id AND t.key = u.title WHERE u.id = ?').get(userId)?.title
    return k ? TITLE.get(k)?.label ?? null : null
  }
  // Succès qui tombent sans conso (victoires…) : rattrapés par la cloche, au plus toutes les 15 min par personne
  const lastSync = new Map()
  const syncBadgesLazy = (userId) => {
    if (now() - (lastSync.get(userId) ?? 0) < 15 * 60e3) return
    lastSync.set(userId, now())
    syncBadges(userId)
  }
  const newBadges = (userId, fn) => {
    const out = fn()
    return { out, badges: syncBadges(userId, { read: true }) }
  }

  const app = express()
  app.disable('x-powered-by')
  // Compression gzip (JS/CSS/JSON ~3× plus légers) : le reverse proxy transmet tel quel ce qui arrive déjà compressé
  app.use(compression())
  if (trustProxy) app.set('trust proxy', trustProxy)
  // Temps passé par le serveur sur chaque requête de l'API : en-tête Server-Timing (visible dans l'onglet Réseau du
  // navigateur, « Timing ») et ligne dans les logs au-delà de 200 ms. Pour savoir si une lenteur vient du serveur ou du
  // réseau, sans rien deviner.
  app.use('/api', (req, res, next) => {
    const t0 = performance.now()
    const writeHead = res.writeHead
    res.writeHead = function (...args) {
      const ms = performance.now() - t0
      if (!res.headersSent) res.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`)
      if (ms > 200) console.warn(`[lent] ${req.method} ${req.originalUrl.split('?')[0]} ${Math.round(ms)} ms`)
      return writeHead.apply(this, args)
    }
    next()
  })
  // En-têtes de sécurité (HTML et API) + remise à zéro du « viewer » des fonctions SQL à chaque requête
  const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", // styles en ligne : Vue et Leaflet
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://tile.openstreetmap.org",
    "connect-src 'self'",
    "frame-src 'none'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'",
  ].join('; ')
  app.use((_req, res, next) => {
    viewer = 0
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=(), payment=()',
    })
    next()
  })
  app.use(express.json({ limit: '300kb' })) // une photo compressée tient largement dedans
  app.use((req, _res, next) => {
    req.body ??= {} // requête sans corps JSON
    next()
  })

  app.get('/api/config', (_req, res) => res.json({ inviteRequired: !!inviteCode }))

  app.post('/api/register', (req, res) => {
    if (blocked('register', req)) return bad(res, "Trop d'inscriptions depuis cette connexion, réessaie plus tard", 429)
    const name = String(req.body.name || '').trim()
    const pin = String(req.body.pin || '')
    if (inviteCode && req.body.invite !== inviteCode) return bad(res, "Code d'invitation invalide", 403)
    if (checkName(name)) return bad(res, checkName(name))
    if (!PIN_RULE.test(pin)) return bad(res, PIN_MSG)
    if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(name) || reservedFor(name)) return bad(res, 'Pseudo déjà pris', 409)
    // Code de bande facultatif : on rejoint directement la bande des potes
    const code = String(req.body.group || '').trim().toUpperCase()
    const g = code ? db.prepare('SELECT id FROM groups WHERE code = ?').get(code) : null
    if (code && blocked('joinFail', req)) return bad(res, 'Trop de codes faux, réessaie dans une heure', 429)
    if (code && !g) {
      count('joinFail', req)
      return bad(res, 'Code de bande inconnu', 404)
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO users (name, pin_hash, is_admin) VALUES (?, ?, 0)').run(name, hashPin(pin))
    const id = Number(lastInsertRowid)
    // Premier compte à prendre un pseudo d'admin (installation neuve) : il devient admin, et le pseudo lui est réservé
    if (isAdminName(name)) {
      db.prepare('INSERT INTO admin_claims (name, user_id, claimed_at) VALUES (?, ?, ?)').run(name.toLowerCase(), id, now())
      syncAdmins()
    }
    const isAdmin = !!db.prepare('SELECT is_admin FROM users WHERE id = ?').get(id).is_admin
    // Lien d'invitation → cette bande. Sinon personne n'est mis d'office dans une bande : la bande proposée
    // (is_default) est offerte à l'arrivée, chacun choisit d'entrer en compet avec tout le monde ou non.
    if (g) joinGroup(g.id, id)
    count('register', req)
    res.json({ token: newSession(id), user: { id, name, avatar_v: 0, is_admin: isAdmin } })
  })

  app.post('/api/login', (req, res) => {
    const name = String(req.body.name || '').trim()
    // Blocage par pseudo ET connexion : quelqu'un qui se trompe exprès sur mon pseudo ne m'empêche pas de me connecter de
    // chez moi. Plafond par pseudo toutes connexions confondues, bien plus haut, contre un essai réparti sur plein d'IP.
    const key = `login:${name.toLowerCase()}:${req.ip}`
    const wait = lockedFor(key)
    if (wait) return bad(res, lockedMsg(wait), 429)
    if (blocked('loginFail', req)) return bad(res, "Trop d'essais depuis cette connexion, réessaie dans 15 min", 429)
    if (overLimit(`loginName:${name.toLowerCase()}`, LIMITS.loginName[0])) return bad(res, 'Trop d’essais sur ce pseudo, réessaie dans une heure', 429)
    const user = db.prepare('SELECT * FROM users WHERE name = ?').get(name)
    const ok = checkPin(String(req.body.pin || ''), user?.pin_hash ?? DUMMY_HASH)
    if (!user || !ok) {
      recordFail(key)
      count('loginFail', req)
      hit(`loginName:${name.toLowerCase()}`, LIMITS.loginName[1])
      return bad(res, 'Pseudo ou PIN incorrect', 401)
    }
    attempts.delete(key)
    res.json({ token: newSession(user.id), user: { id: user.id, name: user.name, avatar_v: user.avatar_v, is_admin: !!user.is_admin } })
  })

  app.post('/api/logout', auth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenHash(bearer(req)))
    res.json({ ok: true })
  })

  app.get('/api/me', auth, (req, res) => {
    creditPauses(req.user.id)
    res.json({ user: req.user })
  })

  // Photo de profil : le client envoie une image déjà redimensionnée (data URL)
  app.put('/api/me/avatar', auth, (req, res) => {
    const dataUrl = String(req.body.dataUrl || '')
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) return bad(res, 'Image invalide')
    if (dataUrl.length > 300_000) return bad(res, 'Image trop lourde')
    const v = Date.now()
    db.prepare('UPDATE users SET avatar = ?, avatar_v = ? WHERE id = ?').run(dataUrl, v, req.user.id)
    res.json({ avatar_v: v })
  })
  app.delete('/api/me/avatar', auth, (req, res) => {
    db.prepare('UPDATE users SET avatar = NULL, avatar_v = 0 WHERE id = ?').run(req.user.id)
    res.json({ avatar_v: 0 })
  })
  // Public (une balise <img> n'envoie pas de token) ; URL versionnée => cache long
  app.get('/api/avatar/:id', (req, res) => {
    const row = db.prepare('SELECT avatar FROM users WHERE id = ?').get(Number(req.params.id))
    const m = row?.avatar?.match(/^data:(image\/\w+);base64,(.+)$/)
    if (!m) return res.status(404).end()
    res.set('Cache-Control', 'public, max-age=31536000, immutable').type(m[1]).send(Buffer.from(m[2], 'base64'))
  })

  // Profil : pseudo + PIN
  app.patch('/api/me', auth, (req, res) => {
    const name = String(req.body.name || '').trim()
    const err = checkName(name)
    if (err) return bad(res, err)
    if (db.prepare('SELECT 1 FROM users WHERE name = ? AND id != ?').get(name, req.user.id)) return bad(res, 'Pseudo déjà pris', 409)
    // Un pseudo d'admin ne se prend pas en se renommant (il est attribué à un compte, ou se gagne à l'inscription)
    if (isAdminName(name) && claimOf(name)?.user_id !== req.user.id) return bad(res, 'Pseudo réservé', 409)
    // Le statut admin reste attaché au compte : changer de pseudo ne le donne ni ne le retire
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, req.user.id)
    res.json({ user: { ...req.user, name } })
  })

  // Titre affiché sous mon pseudo : un de ceux que j'ai débloqués, ou aucun (null)
  app.put('/api/me/title', auth, (req, res) => {
    const key = req.body?.key == null || req.body.key === '' ? '' : String(req.body.key)
    if (key && !db.prepare('SELECT 1 FROM user_titles WHERE user_id = ? AND key = ?').get(req.user.id, key)) return bad(res, 'Titre pas encore débloqué')
    db.prepare('UPDATE users SET title = ? WHERE id = ?').run(key, req.user.id)
    res.json({ title: shownTitle(req.user.id) })
  })

  app.put('/api/me/pin', auth, (req, res) => {
    const key = `pin:${req.user.id}`
    const wait = lockedFor(key)
    if (wait) return bad(res, lockedMsg(wait), 429)
    const { pin_hash } = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(req.user.id)
    if (!checkPin(String(req.body.current || ''), pin_hash)) {
      recordFail(key)
      return bad(res, 'PIN actuel incorrect', 403)
    }
    attempts.delete(key)
    const next = String(req.body.next || '')
    if (!PIN_RULE.test(next)) return bad(res, PIN_MSG)
    db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(next), req.user.id)
    // Déconnecte les autres appareils, garde la session courante
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.id, tokenHash(bearer(req)))
    res.json({ ok: true })
  })

  // --- Supprimer un compte -------------------------------------------------------
  // Tout ce qui est à lui part avec (consos, sessions, bandes rejointes, abonnements, son « chez moi ») ;
  // ses bandes passent au plus ancien membre restant, ou disparaissent s'il était seul ;
  // les produits qu'il a ajoutés à la carte restent (sans auteur).
  const deleteUser = (id) => {
    db.exec('BEGIN')
    try {
      for (const g of db.prepare('SELECT id FROM groups WHERE owner_id = ?').all(id)) {
        const next = db.prepare('SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ? ORDER BY joined_at LIMIT 1').get(g.id, id)
        if (next) db.prepare('UPDATE groups SET owner_id = ? WHERE id = ?').run(next.user_id, g.id)
        else db.prepare('DELETE FROM groups WHERE id = ?').run(g.id)
      }
      // Un logis qu'elle a ouvert reste à ses autres habitants (sinon il partirait avec elle)
      for (const h of db.prepare('SELECT id FROM places WHERE home_of = ?').all(id)) handOverHome(h.id, id)
      db.prepare('DELETE FROM users WHERE id = ?').run(id)
      db.exec('COMMIT')
    } catch (e) {
      rollback()
      throw e
    }
  }
  // Moi : avec mon PIN (comme pour le changer)
  app.delete('/api/me', auth, (req, res) => {
    const key = `pin:${req.user.id}`
    const wait = lockedFor(key)
    if (wait) return bad(res, lockedMsg(wait), 429)
    const { pin_hash } = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(req.user.id)
    if (!checkPin(String(req.body?.pin || ''), pin_hash)) {
      recordFail(key)
      return bad(res, 'PIN incorrect', 403)
    }
    deleteUser(req.user.id)
    res.json({ ok: true })
  })
  // Quelqu'un d'autre : admin seulement
  app.delete('/api/users/:id', auth, (req, res) => {
    if (!req.user.is_admin) return bad(res, 'Réservé aux admins', 403)
    const id = Number(req.params.id)
    if (id === req.user.id) return bad(res, 'Pour ton propre compte, passe par tes réglages')
    if (!userExists(id)) return bad(res, 'Compte introuvable', 404)
    deleteUser(id)
    res.json({ ok: true })
  })

  // --- Bandes -------------------------------------------------------------------
  app.get('/api/groups', auth, (req, res) => res.json(myGroups(req.user.id).map(groupOut)))

  app.post('/api/groups', auth, (req, res) => {
    const name = String(req.body.name || '').trim()
    if (badGroupName(name)) return bad(res, 'Nom de bande entre 2 et 30 caractères')
    const id = Number(db.prepare('INSERT INTO groups (name, code, owner_id) VALUES (?, ?, ?)').run(name, freshCode(), req.user.id).lastInsertRowid)
    joinGroup(id, req.user.id)
    res.json(groupOut(myGroups(req.user.id).find((g) => g.id === id)))
  })

  // La bande proposée à tous (choisie par un admin), qu'on peut rejoindre sans code ; null s'il n'y en a pas
  const suggested = () => db.prepare(`
    SELECT g.id, g.name, (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS members FROM groups g WHERE g.is_default = 1
  `).get() ?? null
  app.get('/api/groups/suggested', auth, (req, res) => {
    const g = suggested()
    res.json(g && { ...g, joined: isMember(g.id, req.user.id) })
  })

  // Rejoindre une bande : avec son code, ou { suggested: true } pour la bande proposée
  app.post('/api/groups/join', auth, (req, res) => {
    if (blocked('joinFail', req)) return bad(res, 'Trop de codes faux, réessaie dans une heure', 429)
    const code = String(req.body.code || '').trim().toUpperCase()
    const g = req.body.suggested === true ? suggested() : db.prepare('SELECT id FROM groups WHERE code = ?').get(code)
    if (!g) {
      if (req.body.suggested !== true) count('joinFail', req)
      return bad(res, req.body.suggested === true ? 'Pas de bande proposée' : 'Code de bande inconnu', 404)
    }
    joinGroup(g.id, req.user.id)
    res.json(groupOut(myGroups(req.user.id).find((x) => x.id === g.id)))
  })

  // Quitter une bande ; le patron qui part passe la main au plus ancien, la dernière personne qui part la supprime
  app.delete('/api/groups/:id/members/me', auth, (req, res) => {
    const id = Number(req.params.id)
    const g = db.prepare('SELECT owner_id FROM groups WHERE id = ?').get(id)
    if (!g || !isMember(id, req.user.id)) return bad(res, 'Bande introuvable', 404)
    db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(id, req.user.id)
    const next = db.prepare('SELECT user_id FROM group_members WHERE group_id = ? ORDER BY joined_at LIMIT 1').get(id)
    if (!next) db.prepare('DELETE FROM groups WHERE id = ?').run(id)
    else if (g.owner_id === req.user.id) db.prepare('UPDATE groups SET owner_id = ? WHERE id = ?').run(next.user_id, id)
    res.json({ ok: true })
  })

  // --- Gestion d'une bande : son patron, ou un admin --------------------------------
  const managed = (req, res, next) => {
    const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(Number(req.params.id))
    if (!g || !(isMember(g.id, req.user.id) || req.user.is_admin)) return bad(res, 'Bande introuvable', 404)
    if (g.owner_id !== req.user.id && !req.user.is_admin) return bad(res, 'Réservé au patron de la bande', 403)
    req.managed = g
    next()
  }
  const managedOut = (id) =>
    groupOut(db.prepare('SELECT g.*, (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS members FROM groups g WHERE g.id = ?').get(id))

  // Membres d'une bande, pour la gérer (les plus anciens d'abord)
  app.get('/api/groups/:id/members', auth, managed, (req, res) => {
    res.json(db.prepare(`
      SELECT u.id, u.name, u.avatar_v, m.joined_at FROM group_members m JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? ORDER BY m.joined_at, u.id
    `).all(req.managed.id))
  })

  // Modifier une bande (tout facultatif) :
  //   name          renommer
  //   owner_id      passer la main à un autre membre
  //   is_default    en faire la bande proposée à tous, rejoignable sans code (une seule à la fois) — admin seulement
  app.patch('/api/groups/:id', auth, managed, (req, res) => {
    const g = req.managed
    const b = req.body
    const sets = {}
    if ('name' in b) {
      const name = String(b.name ?? '').trim()
      if (badGroupName(name)) return bad(res, 'Nom de bande entre 2 et 30 caractères')
      sets.name = name
    }
    if ('owner_id' in b) {
      const owner = Number(b.owner_id)
      if (!isMember(g.id, owner)) return bad(res, "Le nouveau patron doit être dans la bande")
      sets.owner_id = owner
    }
    if ('is_default' in b && !req.user.is_admin) return bad(res, 'Réservé aux admins', 403)
    db.exec('BEGIN')
    try {
      if ('is_default' in b) {
        if (b.is_default) {
          db.prepare('UPDATE groups SET is_default = 0 WHERE is_default = 1').run()
          // Devenue ouverte à tous : elle ne voit plus les lieux privés qu'on lui avait partagés
          db.prepare('DELETE FROM place_groups WHERE group_id = ?').run(g.id)
        }
        sets.is_default = b.is_default ? 1 : 0
      }
      for (const [col, v] of Object.entries(sets)) db.prepare(`UPDATE groups SET ${col} = ? WHERE id = ?`).run(v, g.id)
      db.exec('COMMIT')
    } catch (e) {
      rollback()
      throw e
    }
    res.json(managedOut(g.id))
  })

  // Nouveau code d'invitation (l'ancien et les liens déjà envoyés ne marchent plus)
  app.post('/api/groups/:id/code', auth, managed, (req, res) => {
    db.prepare('UPDATE groups SET code = ? WHERE id = ?').run(freshCode(), req.managed.id)
    res.json(managedOut(req.managed.id))
  })

  // Exclure quelqu'un de la bande (ses verres restent à lui ; il peut revenir avec le code, d'où « nouveau code »)
  app.delete('/api/groups/:id/members/:userId', auth, managed, (req, res) => {
    const uid = Number(req.params.userId)
    if (uid === req.user.id) return bad(res, 'Pour partir, quitte la bande')
    if (uid === req.managed.owner_id) return bad(res, 'Impossible d’exclure le patron')
    if (!db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(req.managed.id, uid).changes) {
      return bad(res, 'Pas dans cette bande', 404)
    }
    res.json(managedOut(req.managed.id))
  })

  // Membres de la bande courante
  app.get('/api/users', auth, group, (req, res) => {
    res.json(db.prepare(`
      SELECT u.id, u.name, u.avatar_v FROM users u JOIN group_members m ON m.user_id = u.id WHERE m.group_id = ? ORDER BY u.id
    `).all(req.group.id))
  })

  // Une conso telle que renvoyée au client (sans la photo elle-même : on donne sa clé)
  const LOG_COLS = `d.id, d.user_id, d.day, d.at, d.name, d.cat, d.cl, d.abv, d.caffeine, d.product_id, d.rating, d.review, d.photo_key,
    CASE WHEN place_visible(d.place_id) THEN d.place_id END AS place_id,
    CASE WHEN place_visible(d.place_id) THEN place_label(d.place_id) END AS place,
    p.photo_key AS product_photo_key,
    (SELECT COUNT(*) FROM drink_comments c WHERE c.drink_id = d.id) AS comments,
    (SELECT COUNT(*) FROM drink_likes k WHERE k.drink_id = d.id) AS likes,
    EXISTS (SELECT 1 FROM drink_likes k WHERE k.drink_id = d.id AND k.user_id = viewer_id()) AS liked`
  // Lieu d'une conso, retrouvé ou créé :
  //  - placeId : la puce choisie dans « Où ? » (si je la vois et que le texte n'a pas été changé depuis) ;
  //  - un lieu générique (« Dans la rue »…) : toujours le lieu public commun ;
  //  - « Chez moi » : mon chez-soi (créé au besoin) ; « Chez <pseudo> » : le chez-soi de cette personne, si je le vois ;
  //  - privé : le mien de ce nom (partagé avec la bande donnée) ; sinon mon lieu privé de ce nom s'il existe, puis le public.
  const placeIdFor = (name, userId, { priv = false, groupId: gid = null, placeId = null } = {}) => {
    if (!name) return null
    if (placeId && canSeePlace.get(placeId, viewer) && labelOf(placeId, viewer)?.toLowerCase() === name.toLowerCase()) return placeId
    const generic = genericPlace(name)
    if (generic) {
      db.prepare('INSERT OR IGNORE INTO places (name, private, created_by, created_at) VALUES (?, 0, ?, ?)').run(generic, userId, now())
      return db.prepare('SELECT id FROM places WHERE name = ? AND private = 0 AND home_of IS NULL').get(generic).id
    }
    // Un lieu privé n'est jamais partagé avec la bande proposée à tous (n'importe qui peut y entrer)
    const groupId = gid && !isOpenGroup(gid) ? gid : null
    if (/^chez moi$/i.test(name)) {
      let home = db.prepare('SELECT id, private FROM places WHERE id = ?').get(homeOf(userId) ?? 0)
      if (!home) home = { id: newHome(userId, priv), private: priv ? 1 : 0 }
      if (home.private && groupId && isMember(groupId, userId)) db.prepare('INSERT OR IGNORE INTO place_groups (place_id, group_id) VALUES (?, ?)').run(home.id, groupId)
      return home.id
    }
    const chez = /^chez (.+)$/i.exec(name)
    const owner = chez && db.prepare('SELECT id FROM users WHERE name = ? COLLATE NOCASE').get(chez[1].trim())
    const other = owner && seesUser(userId, owner.id) && homeOf(owner.id)
    if (other && canSeePlace.get(other, userId)) return other
    const mine = db.prepare('SELECT id FROM places WHERE name = ? AND private = 1 AND created_by = ? AND home_of IS NULL').get(name, userId)
    let id = mine?.id
    if (priv && !id) {
      id = Number(db.prepare('INSERT INTO places (name, private, created_by, created_at) VALUES (?, 1, ?, ?)').run(name, userId, now()).lastInsertRowid)
    }
    if (priv && groupId && isMember(groupId, userId)) db.prepare('INSERT OR IGNORE INTO place_groups (place_id, group_id) VALUES (?, ?)').run(id, groupId)
    if (id) return id
    db.prepare('INSERT OR IGNORE INTO places (name, private, created_by, created_at) VALUES (?, 0, ?, ?)').run(name, userId, now())
    return db.prepare('SELECT id FROM places WHERE name = ? AND private = 0 AND home_of IS NULL').get(name).id
  }
  // Nouveau chez-soi d'une personne (elle en est la seule habitante)
  const newHome = (userId, priv = false) => {
    const id = Number(db.prepare("INSERT INTO places (name, private, created_by, home_of, created_at) VALUES ('Chez moi', ?, ?, ?, ?)")
      .run(priv ? 1 : 0, userId, userId, now()).lastInsertRowid)
    db.prepare('INSERT INTO home_members (place_id, user_id, joined_at) VALUES (?, ?, ?)').run(id, userId, now())
    return id
  }
  const placeOpts = (req) => ({ priv: req.body.place_private === true, placeId: Number(req.body.place_id) || null, groupId: Number(req.headers['x-group']) || myGroups(req.user.id)[0]?.id || null })
  // late : notée après coup (pour une autre journée que celle de la saisie) → l'heure `at` n'est pas celle du verre
  const logOut = (r) => ({ ...r, units: round1(unitsOf(r)), late: isLate(r, tz), ...('liked' in r ? { liked: !!r.liked } : {}) })
  const getLog = (id) => db.prepare(`SELECT ${LOG_COLS} FROM drinks d LEFT JOIN products p ON p.id = d.product_id WHERE d.id = ?`).get(id)

  // Ajouter une conso (une par appel : un verre = un tap), avec en option note, avis et photo.
  // product_id : la boisson vient de la carte (nom, catégorie, volume, degré repris du produit).
  app.post('/api/drinks', auth, (req, res) => {
    const day = req.body.day
    if (!isDay(day)) return bad(res, 'Date invalide')
    if (day > maxEntryDay()) return bad(res, 'Pas de saisie dans le futur')
    let productId = req.body.product_id == null ? null : Number(req.body.product_id)
    const prod = productId ? db.prepare('SELECT name, cat, cl, abv, caffeine FROM products WHERE id = ?').get(productId) : null
    if (productId && !prod) return bad(res, 'Produit introuvable', 404)
    // Depuis la carte : nom, catégorie et degré du produit ; le volume est celui choisi (demi, pinte…), sinon celui de la fiche
    // (la caféine de la fiche suit le volume choisi)
    const cl = prod ? (req.body.cl ?? prod.cl) : null
    const { drink, error } = checkDrink(prod ? { ...prod, cl, caffeine: cafOfGlass(prod, cl) } : req.body)
    if (error) return bad(res, error)
    const { log, error: logError } = checkLog(req.body)
    if (logError) return bad(res, logError)
    // Pas de produit donné : on rattache quand même à la carte si la boisson y est
    productId ??= db.prepare('SELECT id FROM products WHERE name = ? AND abv = ?').get(drink.name, drink.abv)?.id ?? null
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM drinks WHERE user_id = ? AND day = ?').get(req.user.id, day)
    if (n >= MAX_DRINKS_PER_DAY) return bad(res, `Maximum ${MAX_DRINKS_PER_DAY} consos par jour`)
    // dup_check : le client demande si la même boisson (nom et volume) vient d'être notée ; il fait confirmer, puis renvoie sans
    if (req.body.dup_check === true) {
      const dup = db.prepare(`SELECT at FROM drinks WHERE user_id = ? AND day = ? AND name = ? COLLATE NOCASE AND cl = ? AND at > ?
        ORDER BY at DESC LIMIT 1`).get(req.user.id, day, drink.name, drink.cl, now() - DUP_WINDOW)
      if (dup) return res.status(409).json({ error: 'Déjà notée à l’instant', code: 'DUP', ago: Math.max(0, Math.round((now() - dup.at) / 1000)) })
    }
    const at = now()
    let pauseBroke = null
    const { out: id, badges } = newBadges(req.user.id, () => {
      const id = Number(db.prepare(`INSERT INTO drinks (user_id, day, at, name, cat, cl, abv, caffeine, product_id, rating, review, photo, photo_key, place_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(req.user.id, day, at, drink.name, drink.cat, drink.cl, drink.abv, drink.caffeine, productId,
          log.rating ?? null, log.review ?? null, log.photo ?? null, log.photo ? photoKey() : null, placeIdFor(log.place, req.user.id, placeOpts(req))).lastInsertRowid)
      pauseBroke = breakPause(req.user.id, id, day, drink.abv) // avant le calcul des titres (« Fragile »)
      return id
    })
    res.json({ ...logOut(getLog(id)), badges, ...(pauseBroke && { pause_broke: pauseBroke }) })
  })

  // Résumé lisible d'une conso, pour les notifs de correction : « Pinte 50 cl à 5 % »
  const fr = (x) => String(round1(x)).replace('.', ',')
  const drinkLabel = (r) => `${r.name} ${fr(r.cl)} cl${r.abv ? ` à ${fr(r.abv)} %` : ''}`
  const frDay = (d) => d.slice(8, 10) + '/' + d.slice(5, 7)
  // Ce qui a changé entre deux versions d'une conso, en une ligne
  const changesOf = (a, b) => {
    const out = []
    if (drinkLabel(a) !== drinkLabel(b) || a.cat !== b.cat) out.push(`${drinkLabel(a)} → ${drinkLabel(b)}`)
    if (a.day !== b.day) out.push(`jour : ${frDay(a.day)} → ${frDay(b.day)}`)
    const other = [['rating', 'note modifiée'], ['review', 'avis modifié'], ['photo_key', 'photo modifiée'], ['place_id', 'lieu modifié']]
    for (const [k, label] of other) if (a[k] !== b[k]) out.push(label)
    return out.join(' · ') || 'rien de visible'
  }
  // Conso que je peux corriger : la mienne, ou celle de n'importe qui pour un admin
  const editableDrink = (id, req) => {
    const d = db.prepare('SELECT * FROM drinks WHERE id = ?').get(id)
    return d && (d.user_id === req.user.id || req.user.is_admin) ? d : null
  }
  // Trace d'une correction d'admin (sans la photo elle-même, sauf pour une suppression : de quoi tout rétablir)
  const logEdit = (actorId, action, before, after) => {
    const strip = ({ photo, ...r }) => r
    db.prepare('INSERT INTO drink_edits (drink_id, user_id, actor_id, action, before, after, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(before.id, before.user_id, actorId, action, JSON.stringify(action === 'delete' ? before : strip(before)), after ? JSON.stringify(strip(after)) : null, now())
  }
  const DRINK_KEYS = ['product_id', 'name', 'cat', 'cl', 'abv', 'caffeine']

  // Corriger une conso après coup : note, avis, photo (null = retirer), soirée, et la boisson elle-même
  // (autre boisson, autre volume, autre degré) sans la supprimer : photo, likes et commentaires restent.
  // Un admin peut corriger celle de n'importe qui : c'est tracé (drink_edits) et la personne est prévenue.
  app.patch('/api/drinks/:id', auth, (req, res) => {
    const id = Number(req.params.id)
    const before = editableDrink(id, req)
    if (!before) return bad(res, 'Conso introuvable', 404)
    const owner = before.user_id
    const { log, error } = checkLog(req.body)
    if (error) return bad(res, error)
    if ('day' in req.body) {
      if (!isDay(req.body.day) || req.body.day > maxEntryDay()) return bad(res, 'Date invalide')
      log.day = req.body.day
    }
    if (DRINK_KEYS.some((k) => k in req.body)) {
      let productId = 'product_id' in req.body ? (req.body.product_id == null ? null : Number(req.body.product_id)) : before.product_id
      const prod = productId ? db.prepare('SELECT name, cat, cl, abv, caffeine FROM products WHERE id = ?').get(productId) : null
      if (productId && !prod) return bad(res, 'Produit introuvable', 404)
      let spec
      if (prod) {
        // Même règle qu'à l'ajout : le volume choisi (sinon celui de la conso si c'est la même fiche, sinon celui de la fiche)
        const cl = req.body.cl ?? (productId === before.product_id ? before.cl : prod.cl)
        spec = { ...prod, cl, caffeine: cafOfGlass(prod, cl) }
      } else {
        // Hors carte : on part de la conso telle quelle ; la caféine est réestimée si la boisson change sans qu'on la donne
        const pick = Object.fromEntries(DRINK_KEYS.filter((k) => k !== 'product_id' && k in req.body).map((k) => [k, req.body[k]]))
        const reguess = !('caffeine' in pick) && ['name', 'cat', 'cl'].some((k) => k in pick)
        spec = { name: before.name, cat: before.cat, cl: before.cl, abv: before.abv, caffeine: reguess ? null : before.caffeine, ...pick }
      }
      const { drink, error: drinkError } = checkDrink(spec)
      if (drinkError) return bad(res, drinkError)
      productId ??= db.prepare('SELECT id FROM products WHERE name = ? AND abv = ?').get(drink.name, drink.abv)?.id ?? null
      Object.assign(log, drink, { product_id: productId })
    }
    if ('photo' in log) log.photo_key = log.photo ? photoKey() : null
    if ('place' in log) {
      // Lieu vide envoyé par quelqu'un qui ne voit pas le lieu actuel (admin hors de la bande, lieu privé plus partagé
      // avec lui) : son écran le montrait vide, ce n'est pas une demande de le retirer
      const cur = db.prepare('SELECT place_id FROM drinks WHERE id = ?').get(id)?.place_id
      if (!log.place && cur != null && !canSeePlace.get(cur, viewer)) delete log.place
      else log.place_id = placeIdFor(log.place, owner, placeOpts(req))
      delete log.place
    }
    const keys = Object.keys(log)
    const { badges } = newBadges(owner, () => {
      if (keys.length) db.prepare(`UPDATE drinks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => log[k]), id)
    })
    recheckPause(id)
    if (owner !== req.user.id) {
      const after = db.prepare('SELECT * FROM drinks WHERE id = ?').get(id)
      logEdit(req.user.id, 'edit', before, after)
      notify(owner, req.user.id, 'admin_edit', { drinkId: id, detail: changesOf(before, after) })
    }
    res.json({ ...logOut(getLog(id)), ...(owner === req.user.id && { badges }) })
  })

  // Photos (consos et produits) : publiques mais introuvables sans leur clé aléatoire, qui change à chaque photo
  app.get('/api/photos/:key', (req, res) => {
    const key = String(req.params.key)
    const row = db.prepare('SELECT photo FROM drinks WHERE photo_key = ?').get(key) ?? db.prepare('SELECT photo FROM products WHERE photo_key = ?').get(key)
      ?? db.prepare('SELECT photo FROM places WHERE photo_key = ?').get(key)
    const m = row?.photo?.match(/^data:(image\/\w+);base64,(.+)$/)
    if (!m) return res.status(404).end()
    res.set('Cache-Control', 'public, max-age=31536000, immutable').type(m[1]).send(Buffer.from(m[2], 'base64'))
  })

  // Fil d'activité : les dernières consos des membres de la bande (soi seul en solo), plus récentes d'abord.
  // Pagination par curseur : ?before=<at>:<id> (renvoyé dans `next`).
  app.get('/api/feed', auth, groupOrSolo, (req, res) => {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20))
    const [bAt, bId] = String(req.query.before || '').split(':').map(Number)
    const cursor = Number.isFinite(bAt) && Number.isFinite(bId) && req.query.before
    const ids = req.query.scope === 'follow'
      ? [req.user.id, ...db.prepare('SELECT followee_id FROM follows WHERE follower_id = ? AND pending = 0').all(req.user.id).map((r) => r.followee_id)]
      : req.memberIds
    // La page d'abord (index drinks_user_at), les colonnes coûteuses (lieu, compteurs) ensuite, pour ses seules lignes
    const rows = db.prepare(`
      SELECT ${LOG_COLS}, u.name AS user_name, u.avatar_v FROM (
        SELECT id FROM drinks WHERE user_id IN (${ids.map(() => '?').join(',')}) ${cursor ? 'AND (at < ? OR (at = ? AND id < ?))' : ''}
        ORDER BY at DESC, id DESC LIMIT ?
      ) page JOIN drinks d ON d.id = page.id
      JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id
      ORDER BY d.at DESC, d.id DESC
    `).all(...ids, ...(cursor ? [bAt, bAt, bId] : []), limit + 1)
    const more = rows.length > limit
    const logs = rows.slice(0, limit).map(logOut)
    // Succès débloqués dans la même tranche de temps que cette page (bornes : curseur reçu, dernière conso de la page)
    const low = more ? logs.at(-1).at : 0
    const unlocked = db.prepare(`
      SELECT b.user_id, b.key, b.at, u.name AS user_name, u.avatar_v FROM user_badges b JOIN users u ON u.id = b.user_id
      WHERE b.shown = 1 AND b.user_id IN (${ids.map(() => '?').join(',')}) AND b.at >= ? ${cursor ? 'AND b.at < ?' : ''}
      ORDER BY b.at DESC
    `).all(...ids, low, ...(cursor ? [bAt] : []))
    const groups = new Map()
    for (const r of unlocked) {
      const b = BADGE.get(r.key)
      if (!b) continue
      const k = `${r.user_id}:${r.at}`
      if (!groups.has(k)) groups.set(k, { kind: 'badges', id: `b${k}`, user_id: r.user_id, user_name: r.user_name, avatar_v: r.avatar_v, at: r.at, badges: [] })
      groups.get(k).badges.push({ key: b.key, icon: b.icon, label: b.label, desc: b.desc })
    }
    // Pauses d'alcool (pas celles gardées pour soi) dans la même tranche de temps : commencées (à leur création),
    // cassées (au verre), abandonnées (à l'arrêt) et réussies (au lendemain de leur dernier jour, à 6h)
    const inPage = (at) => at >= low && at <= now() && (!cursor || at < bAt)
    const pauseItems = []
    const pauses = db.prepare(`
      SELECT p.*, d.id AS drink_id, d.name AS drink_name, d.cat AS drink_cat, d.day AS broke_day, d.at AS broke_at,
        u.name AS user_name, u.avatar_v
      FROM pauses p JOIN users u ON u.id = p.user_id LEFT JOIN drinks d ON d.id = p.broke_drink_id
      WHERE p.private = 0 AND p.user_id IN (${ids.map(() => '?').join(',')})
    `).all(...ids)
    for (const p of pauses) {
      const base = { user_id: p.user_id, user_name: p.user_name, avatar_v: p.avatar_v, total: pauseDay(p, p.until_day).total, until: p.until_day }
      if (inPage(p.created_at)) pauseItems.push({ kind: 'pause_start', id: `ps${p.id}`, at: p.created_at, ...base })
      if (p.drink_id && inPage(p.broke_at)) {
        pauseItems.push({ kind: 'pause_broke', id: `p${p.id}`, at: p.broke_at, ...base, n: pauseDay(p, p.broke_day).n,
          drink_id: p.drink_id, drink_name: p.drink_name, drink_cat: p.drink_cat })
      } else if (p.quit_day && inPage(p.quit_at)) {
        pauseItems.push({ kind: 'pause_quit', id: `pq${p.id}`, at: p.quit_at, ...base, n: pauseDay(p, p.quit_day).n })
      } else if (!p.drink_id && !p.quit_day && inPage(pauseEndAt(p))) {
        pauseItems.push({ kind: 'pause_done', id: `pd${p.id}`, at: pauseEndAt(p), ...base })
      }
    }
    // Même instant qu'une conso (débloqué par elle) : le succès ou le craquage au-dessus, comme plus récent
    const items = [...logs, ...groups.values(), ...pauseItems].sort((a, b) => b.at - a.at || !!b.kind - !!a.kind)
    res.json({ items, next: more ? `${logs.at(-1).at}:${logs.at(-1).id}` : null })
  })

  // Recherche : des personnes (toutes, bande ou pas) et des boissons de la carte, par nom (sans accents ni casse)
  app.get('/api/search', auth, groupOrSolo, (req, res) => {
    const q = fold(String(req.query.q || '').trim())
    if (!q) return res.json({ users: [], products: [], places: [] })
    const rank = (name) => (fold(name).startsWith(q) ? 0 : 1)
    const users = db.prepare('SELECT id, name, avatar_v, private FROM users').all()
      .filter((u) => fold(u.name).includes(q))
      .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
      .slice(0, 12)
      .map((u) => ({ ...u, private: !!u.private, inBand: req.memberIds.includes(u.id), me: u.id === req.user.id }))
    // Filtrer d'abord sur des colonnes légères, puis la fiche complète (favoris, note…) des seules boissons affichées
    const getProducts = (ids) => db.prepare(`SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN users u ON u.id = p.created_by
      WHERE p.id IN (${ids.map(() => '?').join(',')})`).all(req.user.id, ...ids)
    const hits = db.prepare('SELECT p.id, p.name, p.maker, (SELECT COUNT(*) FROM drinks WHERE product_id = p.id) AS logs FROM products p').all()
      .filter((p) => fold(p.name).includes(q) || (p.maker && fold(p.maker).includes(q)))
      .sort((a, b) => rank(a.name) - rank(b.name) || b.logs - a.logs || a.name.localeCompare(b.name))
      .slice(0, 20)
    const full = hits.length ? new Map(getProducts(hits.map((p) => p.id)).map((p) => [p.id, p])) : new Map()
    const products = hits.map((p) => productOut(full.get(p.id)))
    const places = db.prepare(`SELECT pl.id, place_label(pl.id) AS name, pl.home_of, pl.private, COUNT(d.id) AS logs
      FROM places pl LEFT JOIN drinks d ON d.place_id = pl.id WHERE place_visible(pl.id) GROUP BY pl.id`).all()
      .filter((p) => fold(p.name).includes(q))
      .sort((a, b) => rank(a.name) - rank(b.name) || b.logs - a.logs).slice(0, 10)
      .map(({ id, name, private: priv, home_of, logs }) => ({ id, name, private: !!priv, home: home_of != null, logs }))
    res.json({ users, products, places })
  })

  // Abonnés (qui le suit) et abonnements (qui il suit) d'une personne, avec « je le suis ? »
  for (const [path, col, other] of [['followers', 'followee_id', 'follower_id'], ['following', 'follower_id', 'followee_id']]) {
    // Profil privé : ses listes aussi (comme le reste) ; les demandes en attente n'y figurent pas
    app.get(`/api/users/:id/${path}`, auth, visibleUser, (req, res) => {
      const id = Number(req.params.id)
      res.json(db.prepare(`
        SELECT u.id, u.name, u.avatar_v, u.private,
          (SELECT CASE WHEN x.pending THEN 'pending' ELSE 'yes' END FROM follows x WHERE x.follower_id = ? AND x.followee_id = u.id) AS follow
        FROM follows f JOIN users u ON u.id = f.${other} WHERE f.${col} = ? AND f.pending = 0 ORDER BY f.created_at DESC
      `).all(req.user.id, id).map((u) => ({ ...u, private: !!u.private, follow: u.follow ?? 'none', iFollow: u.follow === 'yes' })))
    })
  }

  // Suivre quelqu'un (bande ou pas) / arrêter
  app.put('/api/users/:id/follow', auth, (req, res) => {
    const id = Number(req.params.id)
    if (!userExists(id)) return bad(res, 'Joueur introuvable', 404)
    if (id === req.user.id) return bad(res, 'Tu ne peux pas te suivre toi-même')
    // Profil privé (et pas dans une de mes bandes) : une demande, qu'il acceptera ou non
    const ask = !!db.prepare('SELECT private FROM users WHERE id = ?').get(id).private && !sharesBand(req.user.id, id)
    const { changes } = db.prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at, pending) VALUES (?, ?, ?, ?)')
      .run(req.user.id, id, now(), ask ? 1 : 0)
    if (changes && ask) notify(id, req.user.id, 'follow_request')
    else if (changes) { notify(id, req.user.id, 'follow'); syncBadges(id) } // Influenceur
    const follow = followState(req.user.id, id)
    res.json({ follow, iFollow: follow === 'yes' })
  })
  // Ne plus suivre, ou annuler sa demande
  app.delete('/api/users/:id/follow', auth, (req, res) => {
    const id = Number(req.params.id)
    db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(req.user.id, id)
    db.prepare("DELETE FROM notifications WHERE kind IN ('follow', 'follow_request') AND user_id = ? AND actor_id = ?").run(id, req.user.id)
    res.json({ follow: 'none', iFollow: false })
  })
  // Demandes d'abonnement reçues (profil privé) : la liste, accepter, refuser
  app.get('/api/me/follow-requests', auth, (req, res) => {
    res.json(db.prepare(`
      SELECT u.id, u.name, u.avatar_v, f.created_at AS at FROM follows f JOIN users u ON u.id = f.follower_id
      WHERE f.followee_id = ? AND f.pending = 1 ORDER BY f.created_at DESC
    `).all(req.user.id))
  })
  app.post('/api/me/follow-requests/:id', auth, (req, res) => {
    const id = Number(req.params.id)
    const { changes } = db.prepare('UPDATE follows SET pending = 0 WHERE follower_id = ? AND followee_id = ? AND pending = 1').run(id, req.user.id)
    if (!changes) return bad(res, 'Demande introuvable', 404)
    db.prepare("DELETE FROM notifications WHERE kind = 'follow_request' AND user_id = ? AND actor_id = ?").run(req.user.id, id)
    notify(id, req.user.id, 'follow_accept')
    syncBadges(req.user.id) // Influenceur
    res.json({ ok: true })
  })
  app.delete('/api/me/follow-requests/:id', auth, (req, res) => {
    const id = Number(req.params.id)
    db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ? AND pending = 1').run(id, req.user.id)
    db.prepare("DELETE FROM notifications WHERE kind = 'follow_request' AND user_id = ? AND actor_id = ?").run(req.user.id, id)
    res.json({ ok: true })
  })
  // Profil privé ou public. Repasser en public accepte toutes les demandes en attente.
  app.put('/api/me/private', auth, (req, res) => {
    const priv = req.body?.private === true
    db.prepare('UPDATE users SET private = ? WHERE id = ?').run(priv ? 1 : 0, req.user.id)
    if (!priv) {
      const accepted = db.prepare('UPDATE follows SET pending = 0 WHERE followee_id = ? AND pending = 1').run(req.user.id).changes
      db.prepare("UPDATE notifications SET kind = 'follow' WHERE kind = 'follow_request' AND user_id = ?").run(req.user.id)
      if (accepted) syncBadges(req.user.id)
    }
    res.json({ user: { ...req.user, private: priv } })
  })

  // Pause d'alcool : { from, until, private } (journées, until incluse, au plus un an) ; { until: null } pour l'arrêter.
  // Une pause en cours se prolonge, mais ne se raccourcit pas (sinon 30 jours ramenés à 14 = « Moine » à moindre frais).
  // L'arrêter avant la fin, c'est abandonner : annoncé comme un craquage (sauf dans le quart d'heure : erreur de manip).
  const activePause = (userId) => db.prepare('SELECT * FROM pauses WHERE user_id = ? AND broke_drink_id IS NULL AND quit_day IS NULL ORDER BY id DESC LIMIT 1').get(userId)
  const QUIT_GRACE = 15 * 60e3
  const pauseFollowers = (userId) => db.prepare('SELECT follower_id FROM follows WHERE followee_id = ? AND pending = 0').all(userId).map((r) => r.follower_id)
  app.put('/api/me/pause', auth, (req, res) => {
    const { from, until } = req.body ?? {}
    const cur = activePause(req.user.id)
    const live = cur && cur.until_day >= todayDay() ? cur : null
    const off = { pause_from: null, pause_until: null, pause_private: false }
    if (until === null) {
      if (!live) return res.json({ user: { ...req.user, ...off } })
      if (now() - live.created_at < QUIT_GRACE) {
        db.prepare('DELETE FROM pauses WHERE id = ?').run(live.id)
        return res.json({ user: { ...req.user, ...off } })
      }
      const day = todayDay() < live.from_day ? live.from_day : todayDay()
      db.prepare('UPDATE pauses SET quit_day = ?, quit_at = ? WHERE id = ?').run(day, now(), live.id)
      const { n, total } = pauseDay(live, day)
      if (!live.private) for (const f of pauseFollowers(req.user.id)) notify(f, req.user.id, 'pause_quit', { detail: `Au jour ${n} sur ${total}` })
      return res.json({ user: { ...req.user, ...off }, quit: { n, total } })
    }
    const priv = 'private' in (req.body ?? {}) ? req.body.private === true : !!live?.private
    if (!isDay(until) || (!live && !isDay(from))) return bad(res, 'Date invalide')
    const start = live ? live.from_day : from
    const span = (Date.parse(until) - Date.parse(start)) / 864e5
    if (span < 0) return bad(res, 'La fin de la pause doit venir après son début')
    if (span > 366) return bad(res, 'Une pause d’un an maximum')
    // Pas de pause qui commence dans le passé (hier toléré : décalage d'horloge, soirée qui déborde)
    if (!live && from < shiftDay(todayDay(), -1)) return bad(res, 'Une pause commence aujourd’hui (ou plus tard)')
    if (live && until < live.until_day) return bad(res, 'Une pause se prolonge, mais ne se raccourcit pas')
    if (live) db.prepare('UPDATE pauses SET until_day = ?, private = ? WHERE id = ?').run(until, priv ? 1 : 0, live.id)
    else db.prepare('INSERT INTO pauses (user_id, from_day, until_day, private, created_at) VALUES (?, ?, ?, ?, ?)').run(req.user.id, from, until, priv ? 1 : 0, now())
    res.json({ user: { ...req.user, pause_from: start, pause_until: until, pause_private: priv } })
  })
  const shiftDay = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10)
  // Instant où une journée commence (6h, heure locale) : une pause réussie se termine au début du lendemain de until_day
  const partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  const dayStartAt = (day) => {
    const guess = Date.parse(`${day}T06:00:00Z`)
    const p = Object.fromEntries(partsFmt.formatToParts(guess).map(({ type, value }) => [type, Number(value)]))
    return guess - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - guess)
  }
  const pauseEndAt = (p) => dayStartAt(shiftDay(p.until_day, 1))
  // Jour n sur total d'une pause, pour une journée
  const pauseDay = (p, day) => ({ n: (Date.parse(day) - Date.parse(p.from_day)) / 864e5 + 1, total: (Date.parse(p.until_day) - Date.parse(p.from_day)) / 864e5 + 1 })
  // Verre d'alcool (plus de 1,2 % : une bière sans alcool ne compte pas) noté pendant la pause en cours : elle s'arrête,
  // la bande le voit dans le fil, les abonnés ont une notif (sauf pause gardée pour soi)
  const breakPause = (userId, drinkId, day, abv) => {
    const p = activePause(userId)
    if (!p || !(abv > SANS_ALCOOL) || day < p.from_day || day > p.until_day) return null
    db.prepare('UPDATE pauses SET broke_drink_id = ? WHERE id = ?').run(drinkId, p.id)
    const { n, total } = pauseDay(p, day)
    if (!p.private) for (const f of pauseFollowers(userId)) notify(f, userId, 'pause_broke', { drinkId, detail: `Au jour ${n} sur ${total} de sa pause` })
    return { n, total }
  }
  // Pause finie sans craquer, pas encore comptée : titres à débloquer (« Moine »…). Rien ne se passe à la fin d'une pause
  // (pas de tâche de fond) : on le fait à l'ouverture de l'appli (GET /me) ou en regardant son profil.
  // Un verre d'alcool noté après coup sur une journée de la pause (pas vu par breakPause, qui ne regarde que la pause
  // en cours) : elle est cassée par ce verre-là, pas réussie.
  const creditPauses = (userId) => {
    const due = db.prepare('SELECT id, from_day, until_day FROM pauses WHERE user_id = ? AND credited = 0 AND broke_drink_id IS NULL AND quit_day IS NULL AND until_day < ?')
      .all(userId, todayDay())
    if (!due.length) return
    for (const p of due) {
      const drank = db.prepare('SELECT id FROM drinks WHERE user_id = ? AND abv > ? AND day BETWEEN ? AND ? ORDER BY at, id LIMIT 1').get(userId, SANS_ALCOOL, p.from_day, p.until_day)
      if (drank) db.prepare('UPDATE pauses SET broke_drink_id = ? WHERE id = ?').run(drank.id, p.id)
      else db.prepare('UPDATE pauses SET credited = 1 WHERE id = ?').run(p.id)
    }
    syncBadges(userId)
  }
  // Conso corrigée (plus d'alcool, autre journée) : si c'est elle qui avait cassé la pause, la pause reprend
  const recheckPause = (drinkId) => {
    const p = db.prepare('SELECT p.*, d.day, d.abv FROM pauses p JOIN drinks d ON d.id = p.broke_drink_id WHERE p.broke_drink_id = ?').get(drinkId)
    if (!p || (p.abv > SANS_ALCOOL && p.day >= p.from_day && p.day <= p.until_day)) return
    db.prepare('UPDATE pauses SET broke_drink_id = NULL WHERE id = ?').run(p.id)
    db.prepare("DELETE FROM notifications WHERE kind = 'pause_broke' AND drink_id = ?").run(drinkId)
  }

  // Toutes les boissons différentes d'une personne, avec ses chiffres : une boisson de la carte = une ligne, même si le
  // volume ou le degré d'une conso a changé (fiche corrigée, verre différent) ; hors carte, même nom, volume et degré
  app.get('/api/users/:id/drinks', auth, groupOrSolo, visibleUser, (req, res) => {
    const id = Number(req.params.id)
    if (!userExists(id)) return bad(res, 'Joueur introuvable', 404) // profils visibles par tous (recherche)
    const rows = db.prepare(`
      SELECT COALESCE(MAX(p.name), d.name) AS name, COALESCE(MAX(p.cat), d.cat) AS cat,
        COALESCE(MAX(p.cl), d.cl) AS cl, COALESCE(MAX(p.abv), d.abv) AS abv, COALESCE(MAX(p.caffeine), MAX(d.caffeine)) AS caffeine,
        d.product_id, MAX(p.photo_key) AS product_photo_key,
        COUNT(*) AS count, SUM(d.cl * d.abv * 0.008) AS units, ROUND(AVG(d.rating), 1) AS rating, COUNT(d.rating) AS ratings,
        COUNT(d.review) AS reviews, COUNT(d.photo_key) AS photos, MIN(d.day) AS first_day, MAX(d.day) AS last_day, MAX(d.at) AS last_at,
        d.name AS raw_name, d.cl AS raw_cl, d.abv AS raw_abv
      FROM drinks d LEFT JOIN products p ON p.id = d.product_id
      WHERE d.user_id = ?
      GROUP BY d.product_id, CASE WHEN d.product_id IS NULL THEN d.name END COLLATE NOCASE,
        CASE WHEN d.product_id IS NULL THEN d.cl END, CASE WHEN d.product_id IS NULL THEN d.abv END
      ORDER BY count DESC, last_at DESC
    `).all(id)
    // Dernière photo de chaque boisson, en une passe sur ses consos avec photo (pas une recherche par ligne)
    // (même regroupement que plus haut : la fiche, sinon nom sans la casse ASCII comme COLLATE NOCASE, volume, degré)
    const nocase = (t) => t.replace(/[A-Z]/g, (c) => c.toLowerCase())
    const keyOf = (r) => (r.product_id != null ? `p${r.product_id}` : `n${nocase(r.name)}|${r.cl}|${r.abv}`)
    const lastPhoto = new Map()
    for (const r of db.prepare('SELECT product_id, name, cl, abv, photo_key FROM drinks WHERE user_id = ? AND photo_key IS NOT NULL ORDER BY at DESC').all(id)) {
      if (!lastPhoto.has(keyOf(r))) lastPhoto.set(keyOf(r), r.photo_key)
    }
    for (const r of rows) {
      r.last_photo_key = lastPhoto.get(keyOf({ product_id: r.product_id, name: r.raw_name, cl: r.raw_cl, abv: r.raw_abv })) ?? null
      delete r.raw_name, delete r.raw_cl, delete r.raw_abv
    }
    const marked = db.prepare(`
      SELECT p.name, p.cat, p.cl, p.abv, p.id AS product_id, p.photo_key AS product_photo_key, t.created_at AS marked_at
      FROM product_tried t JOIN products p ON p.id = t.product_id WHERE t.user_id = ?
    `).all(id).filter((m) => !rows.some((r) => r.product_id === m.product_id || (fold(r.name) === fold(m.name) && r.cl === m.cl && r.abv === m.abv)))
    res.json([
      ...rows.map((r) => ({ ...r, units: round1(r.units) })),
      ...marked.map((m) => ({ ...m, count: 0, rating: null, ratings: 0, reviews: 0, photos: 0, first_day: null, last_day: null, last_at: null, last_photo_key: null, units: 0, marked: true })),
    ])
  })

  // Toutes les consos d'une personne pour une boisson donnée (?name=&cl=&abv=), plus récentes d'abord
  app.get('/api/users/:id/drinks/logs', auth, groupOrSolo, visibleUser, (req, res) => {
    const id = Number(req.params.id)
    if (!userExists(id)) return bad(res, 'Joueur introuvable', 404) // profils visibles par tous (recherche)
    // Boisson de la carte (?product_id=) : toutes ses consos ; sinon (?name=&cl=&abv=) celles hors carte
    const productId = Number(req.query.product_id)
    const { name } = req.query
    const cl = Number(req.query.cl)
    const abv = Number(req.query.abv)
    if (!(productId > 0) && (!name || !Number.isFinite(cl) || !Number.isFinite(abv))) return bad(res, 'Boisson invalide')
    const rows = productId > 0
      ? db.prepare(`
          SELECT ${LOG_COLS} FROM drinks d LEFT JOIN products p ON p.id = d.product_id
          WHERE d.user_id = ? AND d.product_id = ? ORDER BY d.at DESC, d.id DESC LIMIT 500
        `).all(id, productId)
      : db.prepare(`
          SELECT ${LOG_COLS} FROM drinks d LEFT JOIN products p ON p.id = d.product_id
          WHERE d.user_id = ? AND d.product_id IS NULL AND d.name = ? COLLATE NOCASE AND d.cl = ? AND d.abv = ?
          ORDER BY d.at DESC, d.id DESC LIMIT 500
        `).all(id, String(name), cl, abv)
    res.json(rows.map(logOut))
  })

  // Journal d'une personne : ses consos par soirée, plus récentes d'abord (?offset=&limit=)
  app.get('/api/users/:id/diary', auth, groupOrSolo, visibleUser, (req, res) => {
    const id = Number(req.params.id)
    if (!userExists(id)) return bad(res, 'Joueur introuvable', 404) // profils visibles par tous (recherche)
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const rows = db.prepare(`
      SELECT ${LOG_COLS} FROM drinks d LEFT JOIN products p ON p.id = d.product_id
      WHERE d.user_id = ? ORDER BY d.day DESC, d.at DESC, d.id DESC LIMIT ? OFFSET ?
    `).all(id, limit + 1, offset)
    res.json({ items: rows.slice(0, limit).map(logOut), more: rows.length > limit })
  })

  // Eau et clopes : un tap = un, hors score
  app.post('/api/extras', auth, (req, res) => {
    const { day, kind } = req.body
    if (!isDay(day) || day > maxEntryDay()) return bad(res, 'Date invalide')
    if (!EXTRAS.includes(kind)) return bad(res, 'Type inconnu (eau ou clope)')
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM extras WHERE user_id = ? AND day = ? AND kind = ?').get(req.user.id, day, kind)
    if (n >= MAX_DRINKS_PER_DAY) return bad(res, `Maximum ${MAX_DRINKS_PER_DAY} par jour`)
    const at = now()
    const { out: id, badges } = newBadges(req.user.id, () =>
      Number(db.prepare('INSERT INTO extras (user_id, day, at, kind) VALUES (?, ?, ?, ?)').run(req.user.id, day, at, kind).lastInsertRowid)
    )
    res.json({ id, day, at, kind, count: n + 1, badges })
  })
  app.delete('/api/extras/:id', auth, (req, res) => {
    const { changes } = db.prepare('DELETE FROM extras WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id)
    if (!changes) return bad(res, 'Introuvable', 404)
    res.json({ ok: true })
  })
  app.get('/api/extras/me', auth, (req, res) => {
    const { from, to } = req.query
    if (!isDay(from) || !isDay(to)) return bad(res, 'Période invalide')
    res.json(db.prepare('SELECT id, day, at, kind FROM extras WHERE user_id = ? AND day BETWEEN ? AND ? ORDER BY at DESC, id DESC').all(req.user.id, from, to))
  })

  // --- Notifs ---------------------------------------------------------------------------------
  const ownerOf = (drinkId) => db.prepare('SELECT user_id FROM drinks WHERE id = ?').get(drinkId)?.user_id
  // Jamais pour soi-même ; un like ou un follow refait ne crée pas de doublon (l'ancienne remonte)
  const notify = (userId, actorId, kind, { drinkId = null, commentId = null, detail = null } = {}) => {
    if (!userId || userId === actorId) return
    if (['like', 'follow', 'comment_like', 'follow_request', 'follow_accept', 'home_invite'].includes(kind)) {
      db.prepare('DELETE FROM notifications WHERE user_id = ? AND actor_id = ? AND kind = ? AND drink_id IS ? AND comment_id IS ?')
        .run(userId, actorId, kind, drinkId, commentId)
    }
    db.prepare('INSERT INTO notifications (user_id, actor_id, kind, drink_id, comment_id, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(userId, actorId, kind, drinkId, commentId, detail, now())
    pushNotif(userId, actorId, kind, drinkId, commentId, detail)
  }
  const unread = (userId) => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0').get(userId).n
  // Notifs push : clé publique (null = pas configuré sur ce serveur), abonner / désabonner ce navigateur
  const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/
  app.get('/api/push/key', auth, (_req, res) => res.json({ key: pushOn ? push.publicKey : null }))
  app.post('/api/push/subscribe', auth, (req, res) => {
    if (!pushOn) return bad(res, 'Notifs push pas configurées sur ce serveur', 503)
    const { endpoint, keys } = req.body ?? {}
    let url = null
    try { url = new URL(endpoint) } catch { /* invalide */ }
    // Seulement les services de push des navigateurs (le serveur enverra des requêtes à cette adresse)
    const ok = url?.protocol === 'https:' && PUSH_HOSTS.test(url.hostname) && endpoint.length <= 1000
      && typeof keys?.p256dh === 'string' && keys.p256dh.length <= 200 && typeof keys?.auth === 'string' && keys.auth.length <= 100
    if (!ok) return bad(res, 'Abonnement invalide')
    db.prepare(`
      INSERT INTO push_subs (endpoint, session, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET session = excluded.session, user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth
    `).run(endpoint, tokenHash(bearer(req)), req.user.id, keys.p256dh, keys.auth, now())
    // Au plus 10 appareils par personne : les plus anciens sautent
    db.prepare('DELETE FROM push_subs WHERE user_id = ? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE user_id = ? ORDER BY created_at DESC LIMIT 10)')
      .run(req.user.id, req.user.id)
    res.json({ ok: true })
  })
  // « Tester » (Réglages) : une notif à soi, affichée même appli ouverte. Une toutes les 30 s au plus.
  app.post('/api/push/test', auth, (req, res) => {
    if (!pushOn) return bad(res, 'Notifs push pas configurées sur ce serveur', 503)
    const n = pushTo(req.user.id, { title: '🍺 Ça marche !', body: 'Les likes, commentaires et succès arriveront ici.', url: '/notifs', tag: `test:${Math.floor(now() / 30e3)}`, force: true })
    res.json({ sent: n })
  })
  app.post('/api/push/unsubscribe', auth, (req, res) => {
    db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').run(String(req.body?.endpoint ?? ''), req.user.id)
    res.json({ ok: true })
  })
  // Mes notifs, plus récentes d'abord (?before=<id> pour la suite)
  app.get('/api/notifications', auth, (req, res) => {
    syncBadgesLazy(req.user.id)
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 30))
    const before = Number(req.query.before) || null
    const rows = db.prepare(`
      SELECT n.id, n.kind, n.at, n.read, n.drink_id, n.actor_id, n.badge, n.detail, u.name AS actor_name, u.avatar_v AS actor_avatar_v,
        d.name AS drink_name, d.cat AS drink_cat, SUBSTR(c.body, 1, 140) AS comment
      FROM notifications n JOIN users u ON u.id = n.actor_id
      LEFT JOIN drinks d ON d.id = n.drink_id LEFT JOIN drink_comments c ON c.id = n.comment_id
      WHERE n.user_id = ? ${before ? 'AND n.id < ?' : ''} ORDER BY n.id DESC LIMIT ?
    `).all(req.user.id, ...(before ? [before] : []), limit + 1)
    const badgeOut = (key) => { const b = BADGE.get(key); return b && { key, icon: b.icon, label: b.label, desc: b.desc } }
    // Invitation dans un logis : ai-je des verres « Chez moi » à y fusionner (seul habitant de mon chez-soi) ?
    const home = homeOf(req.user.id)
    const homeDrinks = home && homeMembers.all(home).length === 1 ? db.prepare('SELECT COUNT(*) AS n FROM drinks WHERE place_id = ?').get(home).n : 0
    const items = rows.slice(0, limit).map(({ badge, ...r }) => ({
      ...r, read: !!r.read, ...(r.kind === 'badge' && { badge: badgeOut(badge) }), ...(r.kind === 'title' && { title: titleOut(badge) }),
      ...(r.kind === 'home_invite' && { home_drinks: homeDrinks }),
    }))
    res.json({ items, next: rows.length > limit ? items.at(-1).id : null, unread: unread(req.user.id) })
  })
  // Succès obtenus par chacun (anneau de palier autour des avatars, partout dans l'appli)
  app.get('/api/ranks', auth, (req, res) => {
    // (seulement les succès qui existent encore : même total que la page profil)
    const keys = BADGES.map((b) => b.key)
    // (pas les profils privés que je ne vois pas : leur palier et leur titre en disent trop)
    const counts = Object.fromEntries(db.prepare(`SELECT user_id, COUNT(*) AS n FROM user_badges WHERE key IN (${keys.map(() => '?').join(',')})
      AND ${SEES('user_id')} GROUP BY user_id`).all(...keys).map((r) => [r.user_id, r.n]))
    // Titre affiché de chacun (choisi et débloqué)
    const titles = Object.fromEntries(db.prepare(`SELECT u.id, u.title FROM users u JOIN user_titles t ON t.user_id = u.id AND t.key = u.title WHERE ${SEES('u.id')}`).all()
      .map((r) => [r.id, TITLE.get(r.title)?.label]).filter(([, l]) => l))
    res.json({ total: BADGES.length, counts, titles })
  })
  app.get('/api/notifications/unread', auth, (req, res) => {
    syncBadgesLazy(req.user.id) // victoires (pas d'action qui les déclenche) : au plus toutes les 15 min
    res.json({ unread: unread(req.user.id) })
  })
  app.post('/api/notifications/read', auth, (req, res) => {
    db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0').run(req.user.id)
    res.json({ unread: 0 })
  })

  // Page d'une conso : la conso, son auteur, et qui l'a likée (les plus récents d'abord)
  app.get('/api/drinks/:id(\\d+)', auth, visibleDrink, (req, res) => {
    const id = Number(req.params.id)
    const log = db.prepare(`
      SELECT ${LOG_COLS}, u.name AS user_name, u.avatar_v, p.maker AS maker FROM drinks d
      JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id WHERE d.id = ?
    `).get(id)
    if (!log) return bad(res, 'Conso introuvable', 404)
    const likers = db.prepare(`
      SELECT u.id, u.name, u.avatar_v FROM drink_likes k JOIN users u ON u.id = k.user_id WHERE k.drink_id = ? ORDER BY k.at DESC LIMIT 100
    `).all(id)
    res.json({ ...logOut(log), likers })
  })
  // Liker / ne plus liker une conso
  const likeState = (id, userId) => ({
    likes: db.prepare('SELECT COUNT(*) AS n FROM drink_likes WHERE drink_id = ?').get(id).n,
    liked: !!db.prepare('SELECT 1 FROM drink_likes WHERE drink_id = ? AND user_id = ?').get(id, userId),
  })
  app.put('/api/drinks/:id/like', auth, visibleDrink, (req, res) => {
    const id = Number(req.params.id)
    if (!db.prepare('SELECT 1 FROM drinks WHERE id = ?').get(id)) return bad(res, 'Conso introuvable', 404)
    const { changes } = db.prepare('INSERT OR IGNORE INTO drink_likes (drink_id, user_id, at) VALUES (?, ?, ?)').run(id, req.user.id, now())
    if (changes) { notify(ownerOf(id), req.user.id, 'like', { drinkId: id }); syncBadges(ownerOf(id)) } // Populaire, Star
    res.json(likeState(id, req.user.id))
  })
  app.delete('/api/drinks/:id/like', auth, (req, res) => {
    const id = Number(req.params.id)
    db.prepare('DELETE FROM drink_likes WHERE drink_id = ? AND user_id = ?').run(id, req.user.id)
    db.prepare("DELETE FROM notifications WHERE kind = 'like' AND drink_id = ? AND actor_id = ?").run(id, req.user.id)
    res.json(likeState(id, req.user.id))
  })

  // Commentaires d'une conso, du plus ancien au plus récent. Tout le monde peut lire et commenter (les profils sont publics).
  const commentsOf = (drinkId) => db.prepare(`
    SELECT c.id, c.drink_id, c.user_id, c.at, c.body, u.name AS user_name, u.avatar_v,
      (SELECT COUNT(*) FROM comment_likes k WHERE k.comment_id = c.id) AS likes,
      EXISTS (SELECT 1 FROM comment_likes k WHERE k.comment_id = c.id AND k.user_id = viewer_id()) AS liked
    FROM drink_comments c JOIN users u ON u.id = c.user_id WHERE c.drink_id = ? ORDER BY c.at, c.id
  `).all(drinkId).map((c) => ({ ...c, liked: !!c.liked }))
  app.get('/api/drinks/:id/comments', auth, visibleDrink, (req, res) => {
    const id = Number(req.params.id)
    if (!db.prepare('SELECT 1 FROM drinks WHERE id = ?').get(id)) return bad(res, 'Conso introuvable', 404)
    res.json(commentsOf(id))
  })
  app.post('/api/drinks/:id/comments', auth, visibleDrink, (req, res) => {
    const id = Number(req.params.id)
    if (!db.prepare('SELECT 1 FROM drinks WHERE id = ?').get(id)) return bad(res, 'Conso introuvable', 404)
    const body = String(req.body.body ?? '').trim()
    if (!body) return bad(res, 'Commentaire vide')
    if (body.length > MAX_COMMENT) return bad(res, `Commentaire de ${MAX_COMMENT} caractères maximum`)
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(body)) return bad(res, 'Caractères invalides')
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM drink_comments WHERE user_id = ? AND at > ?').get(req.user.id, now() - 60_000)
    if (n >= 10) return bad(res, 'Doucement, trop de commentaires d’un coup', 429)
    const cid = Number(db.prepare('INSERT INTO drink_comments (drink_id, user_id, at, body) VALUES (?, ?, ?, ?)').run(id, req.user.id, now(), body).lastInsertRowid)
    const owner = ownerOf(id)
    notify(owner, req.user.id, 'comment', { drinkId: id, commentId: cid })
    syncBadges(req.user.id) // Bavard
    // Ceux qui ont déjà commenté cette conso (sauf l'auteur, déjà prévenu) : une réponse
    for (const { user_id } of db.prepare('SELECT DISTINCT user_id FROM drink_comments WHERE drink_id = ? AND user_id NOT IN (?, ?)').all(id, owner, req.user.id)) {
      notify(user_id, req.user.id, 'reply', { drinkId: id, commentId: cid })
    }
    res.json(commentsOf(id))
  })
  // Liker / ne plus liker un commentaire
  const commentLikeState = (id, userId) => ({
    likes: db.prepare('SELECT COUNT(*) AS n FROM comment_likes WHERE comment_id = ?').get(id).n,
    liked: !!db.prepare('SELECT 1 FROM comment_likes WHERE comment_id = ? AND user_id = ?').get(id, userId),
  })
  app.put('/api/comments/:id/like', auth, (req, res) => {
    const id = Number(req.params.id)
    const c = db.prepare('SELECT c.user_id, c.drink_id, d.user_id AS owner FROM drink_comments c JOIN drinks d ON d.id = c.drink_id WHERE c.id = ?').get(id)
    // Comme la conso elle-même : introuvable pour qui ne la voit pas
    if (!c || !canSee(c.owner)) return bad(res, 'Commentaire introuvable', 404)
    const { changes } = db.prepare('INSERT OR IGNORE INTO comment_likes (comment_id, user_id, at) VALUES (?, ?, ?)').run(id, req.user.id, now())
    if (changes) notify(c.user_id, req.user.id, 'comment_like', { drinkId: c.drink_id, commentId: id })
    res.json(commentLikeState(id, req.user.id))
  })
  app.delete('/api/comments/:id/like', auth, (req, res) => {
    const id = Number(req.params.id)
    db.prepare('DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?').run(id, req.user.id)
    db.prepare("DELETE FROM notifications WHERE kind = 'comment_like' AND comment_id = ? AND actor_id = ?").run(id, req.user.id)
    res.json(commentLikeState(id, req.user.id))
  })

  // Supprimer un commentaire : son auteur, l'auteur de la conso, ou un admin
  app.delete('/api/comments/:id', auth, (req, res) => {
    const c = db.prepare('SELECT c.user_id, c.drink_id, d.user_id AS owner FROM drink_comments c JOIN drinks d ON d.id = c.drink_id WHERE c.id = ?').get(Number(req.params.id))
    if (!c) return bad(res, 'Commentaire introuvable', 404)
    if (c.user_id !== req.user.id && c.owner !== req.user.id && !req.user.is_admin) return bad(res, 'Pas ton commentaire', 403)
    db.prepare('DELETE FROM drink_comments WHERE id = ?').run(Number(req.params.id))
    res.json(commentsOf(c.drink_id))
  })

  // Supprimer une de ses consos (erreur de saisie) ; un admin, celle de n'importe qui (tracé, la personne est prévenue)
  app.delete('/api/drinks/:id', auth, (req, res) => {
    const before = editableDrink(Number(req.params.id), req)
    if (!before) return bad(res, 'Conso introuvable', 404)
    db.prepare('DELETE FROM drinks WHERE id = ?').run(before.id)
    if (before.user_id !== req.user.id) {
      logEdit(req.user.id, 'delete', before, null)
      notify(before.user_id, req.user.id, 'admin_delete', { detail: `${drinkLabel(before)} du ${frDay(before.day)}` })
    }
    res.json({ ok: true })
  })

  // Mes consos sur une période, de la plus récente à la plus ancienne
  app.get('/api/drinks/me', auth, (req, res) => {
    const { from, to } = req.query
    if (!isDay(from) || !isDay(to)) return bad(res, 'Période invalide')
    const rows = db.prepare(
      `SELECT ${LOG_COLS} FROM drinks d LEFT JOIN products p ON p.id = d.product_id
       WHERE d.user_id = ? AND d.day BETWEEN ? AND ? ORDER BY d.at DESC, d.id DESC`
    ).all(req.user.id, from, to)
    res.json(rows.map(logOut))
  })

  // Mes boissons habituelles (pour les ajouter en un tap) : les plus bues, puis les plus récentes
  // Suggestions de lieux quand on ajoute un verre : tous les lieux que je peux voir, mes lieux les plus récents
  // d'abord, puis ceux fréquentés par mes bandes et les gens que je suis, puis les plus fréquentés tout court.
  // `mine` dit si j'y ai déjà bu (le client montre ceux-là quand le champ est vide, et filtre tout le reste en tapant).
  app.get('/api/drinks/places', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT pl.id, place_label(pl.id) AS place, pl.private, pl.home_of IS NOT NULL AS home, COUNT(d.id) AS count,
        MAX(CASE WHEN d.user_id = ? THEN d.at END) AS my_last,
        SUM(d.user_id IN (
          SELECT m2.user_id FROM group_members m1 JOIN group_members m2 ON m2.group_id = m1.group_id WHERE m1.user_id = ?
          UNION SELECT followee_id FROM follows WHERE follower_id = ? AND pending = 0
        )) AS circle
      FROM places pl LEFT JOIN drinks d ON d.place_id = pl.id
      WHERE place_visible(pl.id)
      GROUP BY pl.id
      ORDER BY my_last IS NULL, my_last DESC, circle DESC, count DESC, pl.name
      LIMIT 300
    `).all(req.user.id, req.user.id, req.user.id)
    res.json(rows.map(({ my_last, circle, ...r }) => ({ ...r, home: !!r.home, generic: !r.home && !!genericPlace(r.place), mine: my_last != null })))
  })

  // Tous les lieux, avec leurs coordonnées (vides pour l'instant) et leur fréquentation :
  // la source de données d'une future carte géographique. ?mine=1 : seulement ceux où j'ai bu.
  const placesOf = (req, { mine = false, id = null } = {}) => {
    const rows = db.prepare(`
      SELECT pl.id, place_label(pl.id) AS name, pl.home_of,
        -- La position d'un chez-soi n'est montrée qu'à ses habitants
        CASE WHEN pl.home_of IS NULL OR my_home(pl.id) THEN pl.lat END AS lat,
        CASE WHEN pl.home_of IS NULL OR my_home(pl.id) THEN pl.lng END AS lng,
        -- L'adresse d'un chez-soi aussi (sa photo et sa description restent visibles par ceux qui voient le lieu)
        CASE WHEN pl.home_of IS NULL OR my_home(pl.id) THEN pl.address END AS address, my_home(pl.id) AS my_home,
        pl.photo_key, pl.description,
        pl.private, pl.created_by, COUNT(d.id) AS logs, COUNT(DISTINCT d.user_id) AS drinkers,
        SUM(d.user_id = ?) AS my_logs, MAX(d.at) AS last_at
      FROM places pl LEFT JOIN drinks d ON d.place_id = pl.id ${mine ? 'AND d.user_id = ?' : ''}
      WHERE place_visible(pl.id) ${id ? 'AND pl.id = ?' : ''}
      GROUP BY pl.id ${mine ? 'HAVING logs > 0' : ''} ORDER BY logs DESC, name
    `).all(req.user.id, ...(mine ? [req.user.id] : []), ...(id ? [id] : []))
    const groupsOf = db.prepare('SELECT g.id, g.name FROM place_groups pg JOIN groups g ON g.id = pg.group_id WHERE pg.place_id = ? ORDER BY g.name')
    // mine : je peux le modifier (je l'ai créé ; un chez-soi : j'y habite)
    return rows.map(({ home_of, my_home, ...r }) => ({
      ...r, private: !!r.private, home: home_of != null, generic: home_of == null && !!genericPlace(r.name), home_of, my_logs: r.my_logs ?? 0,
      mine: home_of != null ? !!my_home : r.created_by === req.user.id, groups: r.private ? groupsOf.all(r.id) : [],
    }))
  }
  app.get('/api/places', auth, (req, res) => res.json(placesOf(req, { mine: req.query.mine === '1' }).map(({ home_of, ...r }) => r)))

  // Page d'un lieu : sa fiche (comme dans la liste), ce qu'on y boit, qui y boit, les dernières consos.
  // Invisible (404) pour qui ne peut pas voir le lieu, comme partout ailleurs.
  app.get('/api/places/:id(\\d+)', auth, (req, res) => {
    const id = Number(req.params.id)
    const [pl] = placesOf(req, { id })
    if (!pl) return bad(res, 'Lieu introuvable', 404)
    const { home_of, ...place } = pl
    // Un chez-soi : ses habitants (et, pour eux, les invitations en attente et le nom choisi)
    // (habitants au profil privé que je ne vois pas : comptés, pas nommés)
    const all = home_of ? homeMembers.all(id) : []
    const members = all.filter((m) => canSee(m.id))
    const owner = home_of && !all.length && canSee(home_of) ? db.prepare('SELECT id, name, avatar_v FROM users WHERE id = ?').get(home_of) : null
    const lives = all.some((m) => m.id === req.user.id)
    const household = home_of ? {
      members, hidden: all.length - members.length, lives,
      custom_name: ((n) => (/^chez moi$/i.test(n) ? null : n))(db.prepare('SELECT name FROM places WHERE id = ?').get(id).name),
      ...(lives && { invites: db.prepare('SELECT u.id, u.name, u.avatar_v FROM home_invites i JOIN users u ON u.id = i.user_id WHERE i.place_id = ? ORDER BY i.at').all(id) }),
    } : null
    const creator = pl.created_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(pl.created_by)?.name ?? null : null
    const stats = db.prepare(`SELECT ROUND(AVG(rating), 1) AS rating, COUNT(rating) AS ratings, MIN(day) AS first_day,
      ROUND(SUM(${UNITS()}), 1) AS units FROM drinks WHERE place_id = ?`).get(id)
    const drinks = db.prepare(`
      SELECT d.name, d.cat, MAX(d.product_id) AS product_id, MAX(p.photo_key) AS product_photo_key, COUNT(*) AS count,
        ROUND(AVG(d.rating), 1) AS rating, COUNT(DISTINCT d.user_id) AS drinkers
      FROM drinks d LEFT JOIN products p ON p.id = d.product_id
      WHERE d.place_id = ? GROUP BY COALESCE(d.product_id, d.name COLLATE NOCASE) ORDER BY count DESC, MAX(d.at) DESC LIMIT 12
    `).all(id)
    const people = db.prepare(`
      SELECT u.id, u.name, u.avatar_v, COUNT(*) AS count, MAX(d.at) AS last_at FROM drinks d JOIN users u ON u.id = d.user_id
      WHERE d.place_id = ? AND ${SEES('u.id')} GROUP BY u.id ORDER BY count DESC, last_at DESC LIMIT 30
    `).all(id)
    const logs = db.prepare(`
      SELECT ${LOG_COLS}, u.name AS user_name, u.avatar_v FROM (
        SELECT id FROM drinks WHERE place_id = ? AND ${SEES('user_id')} ORDER BY at DESC, id DESC LIMIT 30
      ) page JOIN drinks d ON d.id = page.id
      JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id
      ORDER BY d.at DESC, d.id DESC
    `).all(id)
    res.json({ ...place, owner, household, creator, ...stats, drinks, people, recent: logs.map(logOut) })
  })

  // Champs d'un lieu envoyés par le client (tout est facultatif dans le corps), validés pour le lieu `pl` :
  //   name                         renommer                      — son créateur, ou un admin
  //   private, groups: [id…]       visibilité et bandes autorisées — son créateur, ou un admin
  //   lat, lng (null, null = vider) position, pour le plan — créateur/admin ; les autres peuvent
  //                                 seulement remplir une position encore vide (comme la photo d'une boisson)
  //   address, description, photo  idem : les autres complètent seulement ce qui manque
  // → { set, groups } ou { error, status }
  const placeChanges = (b, pl, user) => {
    // Un chez-soi : ses habitants ; un lieu générique : personne (sauf un admin) ; sinon son créateur
    const home = pl.home_of != null
    const generic = !home && pl.id && genericPlace(pl.name)
    if (generic && !user.is_admin) return { error: 'Un lieu générique (« Dans la rue »…) ne se modifie pas : c’est le même pour tout le monde', status: 403 }
    const owner = (home ? !!livesIn.get(pl.id, user.id) : pl.created_by === user.id) || user.is_admin
    const set = {}
    if ('name' in b) {
      const name = String(b.name ?? '').trim()
      if (home) {
        // Nom d'un logis : vide ou « Chez moi » = automatique (« Chez Max et Léa ») ; sinon un nom libre (« La coloc »)
        if (name.length > 60 || /\p{Cc}/u.test(name)) return { error: 'Nom de 60 caractères maximum' }
        if (!owner) return { error: 'Seuls ses habitants peuvent renommer ce chez-soi', status: 403 }
        if (/^chez /i.test(name) && !/^chez moi$/i.test(name)) return { error: 'Choisis un nom qui ne commence pas par « Chez » (laisse vide pour « Chez <vos pseudos> »)' }
        set.name = name && !/^chez moi$/i.test(name) ? name : 'Chez moi'
      } else {
        if (!name || name.length > 60 || /\p{Cc}/u.test(name)) return { error: 'Nom de lieu entre 1 et 60 caractères' }
        if (/^chez moi$/i.test(name)) return { error: '« Chez moi » est réservé : choisis-le directement quand tu ajoutes un verre' }
        if (genericPlace(name) && !generic) return { error: `« ${genericPlace(name)} » existe déjà pour tout le monde : choisis-le quand tu ajoutes un verre` }
        set.name = name
      }
    }
    if ('private' in b) set.private = b.private === true ? 1 : 0
    if ('lat' in b || 'lng' in b) {
      const clear = b.lat == null && b.lng == null
      const lat = Number(b.lat)
      const lng = Number(b.lng)
      if (!clear && !(Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lng) && lng >= -180 && lng <= 180)) {
        return { error: 'Position invalide (latitude -90 à 90, longitude -180 à 180)' }
      }
      set.lat = clear ? null : Math.round(lat * 1e6) / 1e6
      set.lng = clear ? null : Math.round(lng * 1e6) / 1e6
    }
    for (const [k, label, max] of [['description', 'Description', 1000], ['address', 'Adresse', 150]]) {
      if (!(k in b)) continue
      const v = b[k] == null ? '' : String(b[k]).trim()
      if (v.length > max || (k === 'address' ? /\p{Cc}/u.test(v) : /[\p{Cc}--[\n\r\t]]/v.test(v))) return { error: `${label} : ${max} caractères maximum` }
      set[k] = v || null
    }
    if ('photo' in b) {
      const { log, error } = checkLog({ photo: b.photo })
      if (error) return { error }
      set.photo = log.photo
      set.photo_key = log.photo ? photoKey() : null
    }
    // Les autres (qui voient le lieu) peuvent seulement compléter ce qui manque : position, adresse, description,
    // photo — jamais sur un « Chez X »
    const fills = { lat: pl.lat == null, lng: pl.lng == null, address: pl.address == null, description: pl.description == null, photo: pl.photo == null, photo_key: pl.photo == null }
    const onlyFilling = pl.home_of == null && !('groups' in b) && Object.keys(set).length > 0
      && Object.entries(set).every(([k, v]) => fills[k] && v != null)
    if (!owner && !onlyFilling) return { error: "Seul celui qui l'a créé peut modifier ce lieu (les autres peuvent compléter ce qui manque)", status: 403 }
    const groups = Array.isArray(b.groups) ? b.groups.map(Number) : null
    if (groups?.some((g) => !isMember(g, user.id))) return { error: "Tu n'es pas dans cette bande", status: 403 }
    if (groups?.some(isOpenGroup)) return { error: 'La bande proposée à tous est ouverte : un lieu privé ne peut pas y être partagé' }
    // Pas deux lieux de même nom dans la même portée (public, ou privés d'une même personne)
    const name = set.name ?? pl.name
    const priv = set.private ?? pl.private
    const clash = pl.home_of == null && db.prepare(`SELECT 1 FROM places WHERE id != ? AND name = ? AND home_of IS NULL AND ${priv ? 'private = 1 AND created_by = ?' : 'private = 0'}`)
      .get(pl.id ?? 0, name, ...(priv ? [pl.created_by] : []))
    if (clash) return { error: priv ? 'Tu as déjà un lieu privé de ce nom' : 'Un lieu public porte déjà ce nom', status: 409 }
    return { set, groups, priv }
  }
  // Enregistre les changements validés par placeChanges (dans une transaction ouverte par l'appelant)
  const applyPlace = (id, { set, groups, priv }) => {
    for (const [k, v] of Object.entries(set)) db.prepare(`UPDATE places SET ${k} = ? WHERE id = ?`).run(v, id)
    if (!priv) db.prepare('DELETE FROM place_groups WHERE place_id = ?').run(id)
    else if (groups) {
      db.prepare('DELETE FROM place_groups WHERE place_id = ?').run(id)
      for (const g of groups) db.prepare('INSERT INTO place_groups (place_id, group_id) VALUES (?, ?)').run(id, g)
    }
  }

  // Créer un lieu depuis La carte › Lieux (sans passer par un verre) : mêmes champs que la modification,
  // le nom en plus (obligatoire). Public par défaut.
  app.post('/api/places', auth, (req, res) => {
    const b = { ...req.body, name: req.body.name ?? '' }
    const draft = { id: null, name: '', home_of: null, private: 0, created_by: req.user.id }
    const ch = placeChanges(b, draft, req.user)
    if (ch.error) return bad(res, ch.error, ch.status)
    db.exec('BEGIN')
    try {
      const id = Number(db.prepare('INSERT INTO places (name, private, created_by, created_at) VALUES (?, ?, ?, ?)')
        .run(ch.set.name, ch.priv ? 1 : 0, req.user.id, now()).lastInsertRowid)
      applyPlace(id, ch)
      db.exec('COMMIT')
      const { home_of, ...place } = placesOf(req, { id })[0]
      res.json(place)
    } catch (e) {
      rollback()
      throw e
    }
  })

  app.patch('/api/places/:id', auth, (req, res) => {
    const pl = db.prepare('SELECT * FROM places WHERE id = ?').get(Number(req.params.id))
    if (!pl || !canSeePlace.get(pl.id, req.user.id, req.user.id)) return bad(res, 'Lieu introuvable', 404)
    const ch = placeChanges(req.body, pl, req.user)
    if (ch.error) return bad(res, ch.error, ch.status)
    db.exec('BEGIN')
    applyPlace(pl.id, ch)
    db.exec('COMMIT')
    res.json({ ok: true })
  })

  // --- Logis : un chez-soi à plusieurs ---------------------------------------------------------------------------
  // Un habitant invite quelqu'un (par pseudo) ; l'invité accepte depuis ses notifs, en choisissant si ses anciens verres
  // « Chez moi » passent au logis (on vivait déjà ensemble) ou restent à part (déménagement : « Mon ancien chez-moi »).
  const MAX_HOME = 12
  // Quelqu'un part d'un chez-soi (ou supprime son compte) : s'il l'avait ouvert, il passe au plus ancien autre habitant
  const handOverHome = (placeId, leaving) => {
    const next = db.prepare('SELECT user_id FROM home_members WHERE place_id = ? AND user_id != ? ORDER BY joined_at, user_id LIMIT 1').get(placeId, leaving)
    if (next) db.prepare('UPDATE places SET home_of = ? WHERE id = ? AND home_of = ?').run(next.user_id, placeId, leaving)
  }
  const inTx = (fn) => {
    db.exec('BEGIN')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      rollback()
      throw e
    }
  }
  const userOut = (id) => db.prepare('SELECT id, name, avatar_v FROM users WHERE id = ?').get(id)
  // Mon chez-soi (créé au besoin, comme au premier verre « Chez moi ») : la page du lieu gère le logis
  app.post('/api/home', auth, (req, res) => res.json({ place_id: homeOf(req.user.id) ?? newHome(req.user.id) }))
  app.post('/api/home/invites', auth, (req, res) => {
    const u = db.prepare('SELECT id, name FROM users WHERE name = ? COLLATE NOCASE').get(String(req.body?.name ?? '').trim())
    if (!u) return bad(res, 'Personne n’a ce pseudo', 404)
    if (u.id === req.user.id) return bad(res, 'Tu habites déjà chez toi')
    const home = homeOf(req.user.id)
    if (home && livesIn.get(home, u.id)) return bad(res, `${u.name} habite déjà avec toi`)
    if (home && homeMembers.all(home).length >= MAX_HOME) return bad(res, `${MAX_HOME} habitants au plus`)
    const placeId = inTx(() => {
      const id = home ?? newHome(req.user.id)
      db.prepare('INSERT OR REPLACE INTO home_invites (place_id, user_id, by_id, at) VALUES (?, ?, ?, ?)').run(id, u.id, req.user.id, now())
      notify(u.id, req.user.id, 'home_invite', { detail: labelOf(id, u.id) })
      return id
    })
    res.json({ place_id: placeId, invite: userOut(u.id) })
  })
  // Invitation reçue de actorId, encore valable (il habite toujours ce logis)
  const inviteFrom = (userId, actorId) => db.prepare(`SELECT i.place_id FROM home_invites i
    JOIN home_members hm ON hm.place_id = i.place_id AND hm.user_id = i.by_id WHERE i.user_id = ? AND i.by_id = ?`).get(userId, actorId)
  const dropInviteNotif = (userId, actorId) => db.prepare("DELETE FROM notifications WHERE kind = 'home_invite' AND user_id = ? AND actor_id = ?").run(userId, actorId)
  app.post('/api/home/invites/from/:actor(\\d+)/accept', auth, (req, res) => {
    const me = req.user.id
    const actor = Number(req.params.actor)
    const inv = inviteFrom(me, actor)
    if (!inv) {
      dropInviteNotif(me, actor)
      return bad(res, 'Cette invitation n’est plus valable', 404)
    }
    if (homeMembers.all(inv.place_id).length >= MAX_HOME) return bad(res, `${MAX_HOME} habitants au plus`)
    const merge = req.body?.merge === true
    inTx(() => {
      const old = homeOf(me)
      if (old && old !== inv.place_id) {
        const alone = homeMembers.all(old).every((m) => m.id === me)
        db.prepare('DELETE FROM home_members WHERE user_id = ?').run(me)
        if (!alone) handOverHome(old, me)
        else if (merge) {
          // On vivait déjà ensemble : tout ce qui a été bu chez moi (par moi et mes invités) passe au logis
          db.prepare('UPDATE drinks SET place_id = ? WHERE place_id = ?').run(inv.place_id, old)
          db.prepare('DELETE FROM places WHERE id = ?').run(old)
        }
        // sinon : mon ancien chez-soi reste, avec son historique ; sans aucun verre, il n'a rien à garder
        else if (!db.prepare('SELECT 1 FROM drinks WHERE place_id = ? LIMIT 1').get(old)) db.prepare('DELETE FROM places WHERE id = ?').run(old)
      }
      db.prepare('INSERT OR IGNORE INTO home_members (place_id, user_id, joined_at) VALUES (?, ?, ?)').run(inv.place_id, me, now())
      db.prepare('DELETE FROM home_invites WHERE place_id = ? AND user_id = ?').run(inv.place_id, me)
      dropInviteNotif(me, actor)
      notify(actor, me, 'home_accept')
    })
    res.json({ place_id: inv.place_id })
  })
  app.delete('/api/home/invites/from/:actor(\\d+)', auth, (req, res) => {
    const actor = Number(req.params.actor)
    db.prepare('DELETE FROM home_invites WHERE user_id = ? AND by_id = ?').run(req.user.id, actor)
    dropInviteNotif(req.user.id, actor)
    res.json({ ok: true })
  })
  // Un habitant annule une invitation envoyée depuis son logis
  app.delete('/api/home/invites/:user(\\d+)', auth, (req, res) => {
    const home = homeOf(req.user.id)
    const userId = Number(req.params.user)
    const inv = home && db.prepare('SELECT by_id FROM home_invites WHERE place_id = ? AND user_id = ?').get(home, userId)
    if (!inv) return bad(res, 'Invitation introuvable', 404)
    db.prepare('DELETE FROM home_invites WHERE place_id = ? AND user_id = ?').run(home, userId)
    dropInviteNotif(userId, inv.by_id)
    res.json({ ok: true })
  })
  // Partir du logis (déménagement) : ses verres y restent ; « Chez moi » redevient un nouveau chez-soi au prochain verre
  app.post('/api/home/leave', auth, (req, res) => {
    const me = req.user.id
    const home = homeOf(me)
    if (!home || homeMembers.all(home).every((m) => m.id === me)) return bad(res, 'Tu y habites seul : il n’y a rien à quitter')
    inTx(() => {
      db.prepare('DELETE FROM home_members WHERE user_id = ?').run(me)
      handOverHome(home, me)
      for (const i of db.prepare('SELECT user_id FROM home_invites WHERE place_id = ? AND by_id = ?').all(home, me)) dropInviteNotif(i.user_id, me)
      db.prepare('DELETE FROM home_invites WHERE place_id = ? AND by_id = ?').run(home, me)
    })
    res.json({ ok: true })
  })

  // Boissons habituelles (le « + ») : une boisson = une ligne, quel que soit le volume de chaque verre (bière en demi ou
  // en pinte, soft plus ou moins rempli…), proposée au volume et à la caféine du dernier verre. Une boisson de la carte
  // se reconnaît à sa fiche ; hors carte, au nom, à la catégorie et au degré.
  app.get('/api/drinks/favorites', auth, (req, res) => {
    res.json(db.prepare(`
      -- Une ligne par boisson ; ses colonnes sont celles du verre le plus récent (avec MAX, SQLite prend la ligne du max ;
      -- clé « at puis id » en texte de largeur fixe : à la même milliseconde, le dernier noté)
      SELECT COALESCE(p.name, r.name) AS name, COALESCE(p.cat, r.cat) AS cat, r.cl, COALESCE(p.abv, r.abv) AS abv, r.caffeine,
        r.product_id, p.photo_key AS product_photo_key, r.count
      FROM (
        SELECT d.name, d.cat, d.cl, d.abv, d.caffeine, d.product_id, MAX(printf('%016d%016d', d.at, d.id)) AS at, COUNT(*) AS count FROM drinks d WHERE d.user_id = ?
        GROUP BY COALESCE('p' || d.product_id, 'n' || lower(d.name) || '|' || d.cat || '|' || d.abv)
      ) r LEFT JOIN products p ON p.id = r.product_id
      ORDER BY r.count DESC, r.at DESC LIMIT 12
    `).all(req.user.id))
  })

  // Soirées gagnées par personne (ex æquo tous gagnants, au dixième près comme à l'affichage : 15,56 et 15,6
  // s'affichent tous deux « 15,6 »), avant la date donnée (= soirée en cours exclue)
  // Calculé entre les membres de la bande seulement. Journée où personne n'a bu d'alcool : la caféine départage.
  const insightsCache = untilWrite((_key, make) => make())
  // (date invalide ramenée à une seule valeur avant la mémoire : pas une entrée par valeur bidon)
  const winsMap = (before, groupId) => winsMemo(isDay(before) ? before : '9999-12-31', groupId)
  const winsMemo = untilWrite((before, groupId) => {
    const rows = db.prepare(`
      WITH totals AS (
        SELECT user_id, day, ROUND(SUM(${UNITS()}), 1) AS t, SUM(caffeine) AS c FROM drinks
        WHERE day < ? AND user_id IN (SELECT user_id FROM group_members WHERE group_id = ?) GROUP BY user_id, day
      ), best AS (
        SELECT day, MAX(t) AS m, MAX(c) AS mc FROM totals GROUP BY day HAVING m > 0 OR mc > 0
      )
      SELECT t.user_id, COUNT(*) AS wins FROM totals t JOIN best b ON b.day = t.day
        AND CASE WHEN b.m > 0 THEN t.t = b.m ELSE t.c = b.mc END
      GROUP BY t.user_id
    `).all(before, groupId)
    return Object.fromEntries(rows.map((w) => [w.user_id, w.wins]))
  })
  // Première fois avec les notifs de succès : ceux déjà obtenus sont enregistrés sans notifier
  if (badgesTableNew) {
    db.exec('BEGIN')
    for (const { id } of db.prepare('SELECT id FROM users').all()) syncBadges(id, { silent: true })
    db.exec('COMMIT')
  } else if (titlesTableNew) {
    // Titres ajoutés après les succès : ceux déjà mérités sont enregistrés sans notifier
    db.exec('BEGIN')
    for (const { id } of db.prepare('SELECT id FROM users').all()) syncTitles(id, null, { silent: true })
    db.exec('COMMIT')
  }

  // Fiche d'un joueur : stats depuis le début, boissons préférées, dernières soirées, détail d'une soirée.
  // Visible par tout le monde (on trouve les gens avec la recherche) ; victoires comptées dans ma bande courante.
  // Onglet « Stats » d'un profil (public comme le reste du profil). Tout est calculé ici, sur les consos de la personne :
  // par mois, catégorie, jour de la semaine, heure ; calendrier de l'année ; séries et pauses ; ce mois contre le
  // précédent ; volumes et équivalences ; notes (face aux autres) ; découvertes ; lieux ; rythme ; eau et clopes ;
  // compagnons de verre (même journée, même lieu visible) ; et face à ma bande si la personne en fait partie.
  app.get('/api/users/:id(\\d+)/insights', auth, groupOrSolo, visibleUser, (req, res) => {
    const id = Number(req.params.id)
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return bad(res, 'Joueur introuvable', 404)
    // (tout le calcul gardé jusqu'à la prochaine écriture : il dépend de qui regarde, et de sa bande)
    res.json(insightsCache(`${req.user.id}|${id}|${req.group?.id ?? 0}`, () => {
    const rows = db.prepare('SELECT day, at, name, cat, cl, abv, COALESCE(caffeine, 0) AS caffeine, product_id, rating, place_id FROM drinks WHERE user_id = ? ORDER BY at').all(id)
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const minOf = (at) => { const [h, m] = hm.format(at).split(':').map(Number); return (h % 24) * 60 + m }
    // Aujourd'hui (la journée court jusqu'à 6h)
    const todayDay = dayIn(now(), tz)
    const DAY = 864e5
    const shift = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10)
    const r1 = (n) => round1(n)
    const box = () => ({ units: 0, count: 0, caf: 0 }) // caf = caféine (mg)

    const [ty, tm] = todayDay.split('-').map(Number)
    const months = Array.from({ length: 12 }, (_, i) => ({ month: new Date(Date.UTC(ty, tm - 12 + i, 1)).toISOString().slice(0, 7), ...box() }))
    const monthIdx = new Map(months.map((m, i) => [m.month, i]))
    const cats = Object.fromEntries(CATS.map((c) => [c, box()]))
    const weekdays = Array.from({ length: 7 }, box) // lundi = 0
    const hours = Array.from({ length: 24 }, box)
    const byDay = new Map() // jour → { units, count, caf, alco, first, last, cafN, cafFirst } (minutes depuis 6h)
    const yearAgo = shift(todayDay, -364)
    const kinds = new Map() // boisson (fiche ou nom) → premier jour
    let cl = 0, pure = 0
    for (const r of rows) {
      const u = unitsOf(r)
      const add = (o) => { o.units += u; o.count++; o.caf += r.caffeine }
      const mi = monthIdx.get(r.day.slice(0, 7))
      if (mi !== undefined) add(months[mi])
      if (cats[r.cat]) add(cats[r.cat])
      add(weekdays[(new Date(`${r.day}T12:00:00Z`).getUTCDay() + 6) % 7])
      const min = minOf(r.at)
      add(hours[Math.floor(min / 60)])
      const d = byDay.get(r.day) ?? { units: 0, count: 0, caf: 0, alco: 0, first: null, last: null, cafN: 0, cafFirst: null }
      add(d)
      const m6 = (min - 360 + 1440) % 1440 // minutes depuis 6h : 1h du matin vient après 23h
      if (r.abv > 0) {
        d.alco++
        d.first = d.first == null ? m6 : Math.min(d.first, m6)
        d.last = d.last == null ? m6 : Math.max(d.last, m6)
      }
      if (r.caffeine > 0) {
        d.cafN++
        d.cafFirst = d.cafFirst == null ? m6 : Math.min(d.cafFirst, m6)
      }
      byDay.set(r.day, d)
      cl += r.cl
      pure += (r.cl * r.abv) / 100
      const k = r.product_id ? `p${r.product_id}` : `n${r.name.toLowerCase()}`
      if (!kinds.has(k)) kinds.set(k, r.day)
    }

    // Calendrier : les 365 derniers jours bus
    const calendar = [...byDay].filter(([d]) => d >= yearAgo).map(([day, d]) => ({ day, units: r1(d.units), count: d.count, caf: Math.round(d.caf) }))

    // Séries (jours d'alcool consécutifs) et pauses (jours sans, entre le premier verre et aujourd'hui)
    const alcoDays = [...byDay].filter(([, d]) => d.alco).map(([day]) => day).sort()
    let streak = 0, run = 0
    let pause = { days: 0, from: null, current: false }
    alcoDays.forEach((d, i) => {
      run = i && shift(alcoDays[i - 1], 1) === d ? run + 1 : 1
      streak = Math.max(streak, run)
      if (i) {
        const gap = (Date.parse(d) - Date.parse(alcoDays[i - 1])) / DAY - 1
        if (gap > pause.days) pause = { days: gap, from: shift(alcoDays[i - 1], 1), current: false }
      }
    })
    if (alcoDays.length) {
      const gap = (Date.parse(todayDay) - Date.parse(alcoDays.at(-1))) / DAY
      if (gap > pause.days) pause = { days: gap, from: shift(alcoDays.at(-1), 1), current: true }
    }
    const curRun = alcoDays.at(-1) === todayDay || alcoDays.at(-1) === shift(todayDay, -1) ? run : 0

    // Caféine : record du jour, moyenne par jour caféiné, jours au-delà de 400 mg, heure moyenne du premier café
    const cafDays = [...byDay].filter(([, d]) => d.cafN)
    let cafBest = null
    for (const [day, d] of cafDays) if (!cafBest || d.caf > cafBest.mg || (d.caf === cafBest.mg && day > cafBest.day)) cafBest = { day, mg: Math.round(d.caf) }
    const cafTotal = cafDays.reduce((s, [, d]) => s + d.caf, 0)
    const caffeine = {
      total: Math.round(cafTotal),
      best: cafBest,
      perDay: cafDays.length ? Math.round(cafTotal / cafDays.length) : 0,
      over: cafDays.filter(([, d]) => d.caf > 400).length, // au-delà de la dose conseillée (EFSA)
      first: cafDays.length ? Math.round(cafDays.reduce((s, [, d]) => s + d.cafFirst, 0) / cafDays.length + 360) % 1440 : null,
    }

    // Ce mois-ci (jusqu'à aujourd'hui) contre le même nombre de jours le mois dernier
    const dom = Number(todayDay.slice(8))
    const prevMonth = new Date(Date.UTC(ty, tm - 2, 1)).toISOString().slice(0, 7)
    const period = (prefix) => {
      const o = { units: 0, count: 0, days: 0, caf: 0, cafCount: 0, cafDays: 0 }
      for (const [day, d] of byDay) {
        if (day.startsWith(prefix) && Number(day.slice(8)) <= dom) {
          o.units += d.units; o.count += d.count; if (d.alco) o.days++
          o.caf += d.caf; o.cafCount += d.cafN; if (d.cafN) o.cafDays++
        }
      }
      return { ...o, units: r1(o.units), caf: Math.round(o.caf) }
    }
    const trend = { now: period(todayDay.slice(0, 7)), before: period(prevMonth), dom }

    // Notes : moyenne, répartition, et écart avec la note moyenne des autres sur les mêmes fiches
    const ratings = rows.filter((r) => r.rating != null)
    const hist = Array(10).fill(0)
    for (const r of ratings) hist[r.rating - 1]++
    const vs = db.prepare(`
      SELECT AVG(me.rating - o.avg) AS diff, COUNT(*) AS n FROM drinks me
      JOIN (SELECT product_id, AVG(rating) AS avg FROM drinks WHERE user_id != ? AND rating IS NOT NULL AND product_id IS NOT NULL GROUP BY product_id) o
        ON o.product_id = me.product_id
      WHERE me.user_id = ? AND me.rating IS NOT NULL
    `).get(id, id)
    const critic = {
      count: ratings.length,
      avg: ratings.length ? r1(ratings.reduce((s, r) => s + r.rating, 0) / ratings.length) : null,
      hist,
      diff: vs.n ? r1(vs.diff) : null, // sur 10 (une demi-étoile = 1)
      compared: vs.n,
    }

    const alcoTotal = rows.filter((r) => r.abv > 0).length
    // Découvertes : boissons différentes, premières fois par mois, « déjà bues » sans conso
    const newByMonth = months.map((m) => ({ month: m.month, count: 0 }))
    for (const day of kinds.values()) { const i = monthIdx.get(day.slice(0, 7)); if (i !== undefined) newByMonth[i].count++ }
    const triedOnly = db.prepare(`SELECT COUNT(*) AS n FROM product_tried t WHERE t.user_id = ?
      AND NOT EXISTS (SELECT 1 FROM drinks WHERE user_id = t.user_id AND product_id = t.product_id)`).get(id).n
    // Fidèle ou explorateur : la part de la boisson la plus bue (hors café, énergisants et softs)
    const favCount = new Map()
    for (const r of rows) if (r.abv > 0) favCount.set(r.name, (favCount.get(r.name) ?? 0) + 1)
    const [favName, favN] = [...favCount].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]
    const explore = { distinct: kinds.size, triedOnly, newByMonth, fav: favName, favShare: alcoTotal ? Math.round((favN / alcoTotal) * 100) : 0 }

    // Lieux : différents (visibles par moi), chez soi / ailleurs / sans lieu (des pourcentages : aucun lieu révélé)
    const home = homeOf(id)
    const withPlace = rows.filter((r) => r.place_id != null)
    const isVisible = db.prepare('SELECT place_visible(?) AS v')
    const visiblePlaces = new Set([...new Set(withPlace.map((r) => r.place_id))].filter((pid) => isVisible.get(pid).v))
    const places = {
      distinct: visiblePlaces.size,
      home: withPlace.filter((r) => r.place_id === home).length,
      out: withPlace.filter((r) => r.place_id !== home).length,
      none: rows.length - withPlace.length,
    }

    // Rythme : heure moyenne du premier et du dernier verre d'alcool d'une journée
    const alcoRows = [...byDay.values()].filter((d) => d.alco)
    const avgMin = (k) => (alcoRows.length ? Math.round(alcoRows.reduce((s, d) => s + d[k], 0) / alcoRows.length + 360) % 1440 : null)
    const rhythm = { first: avgMin('first'), last: avgMin('last'), perDay: alcoRows.length ? r1(alcoRows.reduce((s, d) => s + d.alco, 0) / alcoRows.length) : 0 }

    // Eau et clopes
    const ex = db.prepare(`SELECT SUM(kind = 'eau') AS eau, SUM(kind = 'clope') AS clope, COUNT(DISTINCT CASE WHEN kind = 'clope' THEN day END) AS clopeDays
      FROM extras WHERE user_id = ?`).get(id)
    const alcoCount = rows.filter((r) => r.abv > 0).length
    const extras = {
      eau: ex.eau ?? 0, clope: ex.clope ?? 0,
      eauPerDrink: alcoCount ? Math.round(((ex.eau ?? 0) / alcoCount) * 100) / 100 : 0,
      clopePerDay: ex.clopeDays ? r1(ex.clope / ex.clopeDays) : 0,
    }

    // Compagnons de verre : journées où quelqu'un a bu au même lieu (que je peux voir) le même jour.
    // Les lieux génériques (« Au travail », « Dans la rue »… : pas un endroit commun) ne comptent pas.
    const buddies = db.prepare(`
      SELECT u.id, u.name, u.avatar_v, COUNT(DISTINCT a.day) AS days FROM drinks a
      JOIN drinks b ON b.day = a.day AND b.place_id = a.place_id AND b.user_id != a.user_id
      JOIN users u ON u.id = b.user_id
      JOIN places pl ON pl.id = a.place_id
      WHERE a.user_id = ? AND place_visible(a.place_id) AND (pl.home_of IS NOT NULL OR pl.name NOT IN (${GENERIC_PLACES.map(() => '?').join(',')}))
        AND ${SEES('b.user_id')} -- un compagnon au profil privé que je ne vois pas : ni lui ni ses sorties
      GROUP BY u.id ORDER BY days DESC, u.name LIMIT 3
    `).all(id, ...GENERIC_PLACES)

    // Face à ma bande (si la personne en fait partie) : moyenne par jour bu, et rang par catégorie
    let band = null
    if (req.group && req.memberIds.includes(id) && req.memberIds.length > 1) {
      const ids = req.memberIds
      const ph = ids.map(() => '?').join(',')
      const per = db.prepare(`
        SELECT user_id, SUM(${UNITS()}) AS units, COUNT(DISTINCT day) AS days FROM drinks
        WHERE abv > 0 AND user_id IN (${ph}) GROUP BY user_id
      `).all(...ids)
      const avgs = per.filter((p) => p.days).map((p) => ({ id: p.user_id, avg: p.units / p.days, units: p.units }))
      const mine = avgs.find((a) => a.id === id)
      const catRows = db.prepare(`
        SELECT user_id, cat, SUM(${UNITS()}) AS units, COUNT(*) AS count FROM drinks WHERE user_id IN (${ph}) GROUP BY user_id, cat
      `).all(...ids)
      // Ex æquo au dixième près (ce qui est affiché) : même rang, donc même couronne
      const rankIn = (list, v) => 1 + list.filter((x) => round1(x) > round1(v)).length
      band = {
        name: req.group.name,
        members: ids.length,
        avg: mine ? r1(mine.avg) : 0,
        bandAvg: avgs.length ? r1(avgs.reduce((s, a) => s + a.avg, 0) / avgs.length) : 0,
        rank: mine ? rankIn(avgs.map((a) => a.units), mine.units) : null,
        ranked: avgs.length,
        cats: CATS.map((c) => {
          const key = ALCO.includes(c) ? 'units' : 'count'
          const vals = catRows.filter((r) => r.cat === c)
          const me = vals.find((r) => r.user_id === id)?.[key] ?? 0
          return { cat: c, rank: me ? rankIn(vals.map((r) => r[key]), me) : null, of: vals.length }
        }).filter((c) => c.rank),
      }
    }

    return {
      total: rows.length,
      months: months.map((m) => ({ ...m, units: r1(m.units), caf: Math.round(m.caf) })),
      cats: CATS.map((c) => ({ cat: c, units: r1(cats[c].units), count: cats[c].count, caf: Math.round(cats[c].caf) })).filter((c) => c.count),
      weekdays: weekdays.map((w) => ({ ...w, units: r1(w.units), caf: Math.round(w.caf) })),
      hours: hours.map((h) => ({ ...h, units: r1(h.units), caf: Math.round(h.caf) })),
      calendar, today: todayDay,
      streak, curStreak: curRun, pause, caffeine,
      trend,
      volume: { litres: r1(cl / 100), pure: Math.round((pure / 100) * 100) / 100, kcal: Math.round(rows.reduce((s, r) => s + unitsOf(r), 0) * 70) },
      critic, explore, places, rhythm, extras, buddies, band,
    }
    }))
  })

  app.get('/api/users/:id/stats', auth, groupOrSolo, (req, res) => {
    const id = Number(req.params.id)
    const user = db.prepare('SELECT id, name, avatar_v, created_at, private FROM users WHERE id = ?').get(id)
    if (!user) return bad(res, 'Joueur introuvable', 404)
    user.private = !!user.private
    const followers = db.prepare('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ? AND pending = 0').get(id).n
    const following = db.prepare('SELECT COUNT(*) AS n FROM follows WHERE follower_id = ? AND pending = 0').get(id).n
    const follow = followState(req.user.id, id)
    // Profil privé que je ne vois pas : juste de quoi se présenter et demander à le suivre
    if (!canSee(id)) return res.json({ user, locked: true, followers, following, follow, iFollow: false, inBand: false })
    // Pause d'alcool, visible de ceux qui voient ses consos (gardée pour soi : seulement soi) : en cours (pause), ou
    // finie ces derniers jours (pause_end : craquée, abandonnée ou réussie)
    creditPauses(id)
    const last = db.prepare(`SELECT p.*, d.day AS broke_day FROM pauses p LEFT JOIN drinks d ON d.id = p.broke_drink_id
      WHERE p.user_id = ? ORDER BY p.id DESC LIMIT 1`).get(id)
    if (last && (!last.private || id === req.user.id)) {
      const t = todayDay()
      const end = last.broke_day ? ['broke', last.broke_day] : last.quit_day ? ['quit', last.quit_day] : last.until_day < t ? ['done', last.until_day] : null
      if (!end) user.pause = { from: last.from_day, until: last.until_day, private: !!last.private }
      else if (end[1] >= shiftDay(t, -3)) user.pause_end = { kind: end[0], day: end[1], ...pauseDay(last, end[1]), private: !!last.private }
    }
    const { day } = req.query
    if (day !== undefined && !isDay(day)) return bad(res, 'Date invalide')

    const nights = db.prepare(`
      SELECT day, SUM(${UNITS()}) AS units, COUNT(*) AS count FROM drinks WHERE user_id = ? AND abv > 0 GROUP BY day ORDER BY day DESC
    `).all(id)
    const units = nights.reduce((s, n) => s + n.units, 0)
    const best = nights.reduce((b, n) => (!b || n.units > b.units ? n : b), null)
    const byCat = db.prepare(`
      SELECT ${ALCO.map((c) => `COALESCE(SUM(CASE WHEN cat = '${c}' THEN ${UNITS()} END), 0) AS ${c}`).join(', ')}
      FROM drinks WHERE user_id = ?
    `).get(id)
    // Comme l'onglet Boissons : une boisson de la carte = une ligne, quel que soit le volume ou le degré des verres
    const top = db.prepare(`
      SELECT COALESCE(MAX(p.name), d.name) AS name, COALESCE(MAX(p.cat), d.cat) AS cat,
        COALESCE(MAX(p.cl), d.cl) AS cl, COALESCE(MAX(p.abv), d.abv) AS abv, COALESCE(MAX(p.caffeine), MAX(d.caffeine)) AS caffeine,
        d.product_id, COUNT(*) AS count, ROUND(AVG(d.rating), 1) AS rating
      FROM drinks d LEFT JOIN products p ON p.id = d.product_id WHERE d.user_id = ?
      GROUP BY d.product_id, CASE WHEN d.product_id IS NULL THEN d.name END COLLATE NOCASE,
        CASE WHEN d.product_id IS NULL THEN d.cl END, CASE WHEN d.product_id IS NULL THEN d.abv END
      ORDER BY count DESC, MAX(d.at) DESC LIMIT 5
    `).all(id)
    const drinks = day
      ? db.prepare('SELECT id, at, name, cat, cl, abv, caffeine FROM drinks WHERE user_id = ? AND day = ? ORDER BY at DESC, id DESC').all(id, day)
      : []
    const extraCount = (kind, d) =>
      db.prepare(`SELECT COUNT(*) AS n FROM extras WHERE user_id = ? AND kind = ?${d ? ' AND day = ?' : ''}`).get(...[id, kind, d].filter(Boolean)).n
    const wins = req.group ? winsMap(req.query.winsBefore, req.group.id)[id] || 0 : 0
    // Succès : victoires dans sa meilleure bande (pareil quelle que soit la bande de celui qui regarde)
    const { got: live, progress } = badgeStateOf(id)
    // Même compte que l'anneau partout ailleurs (/api/ranks) : les succès enregistrés, qu'on garde même si on les reperd.
    // Ceux qui viennent de tomber sans être encore enregistrés (synchro paresseuse) le sont tout de suite.
    const kept = () => new Set(db.prepare('SELECT key FROM user_badges WHERE user_id = ?').all(id).map((r) => r.key))
    let have = kept()
    if ([...live].some((k) => !have.has(k))) { syncBadges(id); have = kept() }
    const got = new Set(BADGES.filter((b) => have.has(b.key)).map((b) => b.key))
    // Rareté : part des joueurs (ceux qui ont noté au moins une conso) qui ont chaque succès
    const players = db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM drinks').get().n || 1
    const owners = Object.fromEntries(db.prepare('SELECT key, COUNT(*) AS n FROM user_badges GROUP BY key').all().map((r) => [r.key, r.n]))
    const rarity = (key) => Math.min(100, Math.round((100 * (owners[key] ?? 0)) / players))
    const tops = db.prepare(`
      SELECT t.slot, ${PRODUCT_COLS} FROM user_tops t JOIN products p ON p.id = t.product_id
      LEFT JOIN users u ON u.id = p.created_by WHERE t.user_id = ? ORDER BY t.slot
    `).all(req.user.id, id)
    const year = String(new Date(now()).getUTCFullYear())
    const rated = db.prepare('SELECT COUNT(*) AS n FROM drinks WHERE user_id = ? AND rating IS NOT NULL').get(id)
    const { thisYear } = db.prepare("SELECT COUNT(*) AS thisYear FROM drinks WHERE user_id = ? AND substr(day, 1, 4) = ?").get(id, year)
    const titleKey = db.prepare('SELECT title FROM users WHERE id = ?').get(id).title

    res.json({
      user,
      nights: nights.length,
      units: round1(units),
      count: nights.reduce((s, n) => s + n.count, 0),
      avg: nights.length ? round1(units / nights.length) : 0,
      record: best ? { day: best.day, units: round1(best.units) } : null,
      wins,
      inBand: req.memberIds.includes(id),
      followers,
      following,
      follow,
      iFollow: follow === 'yes',
      places: db.prepare(`
        SELECT d.place_id AS id, place_label(d.place_id) AS name, pl.private, pl.home_of IS NOT NULL AS home, pl.photo_key,
          COUNT(*) AS count, COUNT(DISTINCT d.day) AS nights, MAX(d.at) AS last_at
        FROM drinks d JOIN places pl ON pl.id = d.place_id
        WHERE d.user_id = ? AND place_visible(d.place_id)
        GROUP BY d.place_id ORDER BY nights DESC, count DESC LIMIT 6
      `).all(id).map((r) => ({ ...r, private: !!r.private, home: !!r.home })),
      tops: Array.from({ length: 4 }, (_, i) => {
        const t = tops.find((x) => x.slot === i)
        return t ? productOut(t) : null
      }),
      rated: rated.n,
      reviews: db.prepare("SELECT COUNT(*) AS n FROM drinks WHERE user_id = ? AND review IS NOT NULL").get(id).n,
      thisYear,
      eau: extraCount('eau'),
      clope: extraCount('clope'),
      tonight: day ? { eau: extraCount('eau', day), clope: extraCount('clope', day) } : null,
      // Secrets : on ne dévoile que ceux obtenus
      badges: BADGES.map((b) => ({
        ...(b.secret && !got.has(b.key) ? { key: b.key, group: b.group, icon: '❓', label: '???', desc: 'Badge secret', secret: true } : b),
        got: got.has(b.key),
        rarity: rarity(b.key),
        ...(!got.has(b.key) && progress[b.key] && { progress: progress[b.key] }),
      })),
      badgeGroups: GROUPS,
      // Titres cachés : seulement ceux débloqués (la liste complète reste secrète), et celui affiché
      title: shownTitle(id),
      titles: db.prepare('SELECT key, at FROM user_titles WHERE user_id = ? ORDER BY at DESC, rowid DESC').all(id)
        .map((r) => ({ ...titleOut(r.key), at: r.at, current: r.key === titleKey })).filter((t) => t.label),
      titlesTotal: TITLES.length,
      byCat: Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, round1(v)])),
      top,
      recent: nights.slice(0, 14).map((n) => ({ day: n.day, units: round1(n.units), count: n.count })),
      drinks: drinks.map((d) => ({ ...d, units: round1(unitsOf(d)) })),
    })
  })

  // --- La carte ------------------------------------------------------------------
  // Note moyenne et nombre de consos : sur tout le monde (la carte est commune)
  // Bière de la carte : volume « habituel » = celui de mon dernier verre de cette bière (sinon celui de la fiche).
  // C'est ce qui est bu en un tap et présélectionné ; default_cl reste le format de la fiche (pour la modifier).
  const PRODUCT_COLS = `p.id, p.name, p.cat, p.cl AS cl, p.cl AS default_cl,
    CASE WHEN p.cat = 'biere' THEN my_cl(p.id) END AS my_cl, p.abv, p.caffeine, p.created_by, u.name AS created_by_name, p.photo_key,
    p.maker, p.origin, p.style, p.description,
    (SELECT COUNT(*) FROM product_favs WHERE product_id = p.id) AS favs,
    EXISTS (SELECT 1 FROM product_favs WHERE product_id = p.id AND user_id = ?) AS fav,
    (SELECT COUNT(*) FROM drinks WHERE product_id = p.id) AS logs,
    (SELECT ROUND(AVG(rating), 1) FROM drinks WHERE product_id = p.id AND rating IS NOT NULL) AS rating,
    (SELECT COUNT(rating) FROM drinks WHERE product_id = p.id) AS ratings`
  // Mes potes : moi + les membres de toutes mes bandes (pour les avis affichés sur un produit)
  const FRIENDS = `SELECT ? UNION SELECT m2.user_id FROM group_members m1 JOIN group_members m2 ON m2.group_id = m1.group_id WHERE m1.user_id = ?
    UNION SELECT followee_id FROM follows WHERE follower_id = ? AND pending = 0`
  // cl : mon dernier format pour une bière (my_cl), sinon celui de la fiche
  const productOut = (r) => {
    const o = { ...r, cl: r.my_cl ?? r.cl, fav: !!r.fav }
    return { ...o, units: round1(unitsOf(o)) }
  }
  const getProduct = (id, userId) =>
    db.prepare(`SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`).get(userId, id)
  const productOf = (req, res) => {
    const p = getProduct(Number(req.params.id), req.user.id)
    if (!p) {
      bad(res, 'Produit introuvable', 404)
      return null
    }
    return p
  }

  // Boissons que j'ai bues : avec au moins une conso, ou marquées « déjà bue »
  const triedSet = (userId) => new Set(db.prepare(`
    SELECT product_id FROM drinks WHERE user_id = ? AND product_id IS NOT NULL
    UNION SELECT product_id FROM product_tried WHERE user_id = ?
  `).all(userId, userId).map((r) => r.product_id))

  // Toute la carte (commune), les plus mis en favori d'abord
  app.get('/api/products', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN users u ON u.id = p.created_by
      ORDER BY favs DESC, p.name
    `).all(req.user.id)
    const tried = triedSet(req.user.id)
    res.json(rows.map((r) => ({ ...productOut(r), tried: tried.has(r.id) })))
  })

  // Fiche d'un produit : chiffres, répartition des notes (tout le monde), avis et photos de mes potes
  app.get('/api/products/:id(\\d+)', auth, (req, res) => {
    const p = productOf(req, res)
    if (!p) return
    const hist = Array(10).fill(0)
    for (const r of db.prepare('SELECT rating, COUNT(*) AS n FROM drinks WHERE product_id = ? AND rating IS NOT NULL GROUP BY rating').all(p.id)) hist[r.rating - 1] = r.n
    const { drinkers } = db.prepare(`SELECT COUNT(*) AS drinkers FROM (
      SELECT user_id FROM drinks WHERE product_id = ? UNION SELECT user_id FROM product_tried WHERE product_id = ?
    )`).get(p.id, p.id)
    const marked = !!db.prepare('SELECT 1 FROM product_tried WHERE product_id = ? AND user_id = ?').get(p.id, req.user.id)
    const mine = db.prepare('SELECT COUNT(*) AS n, MAX(rating) AS best FROM drinks WHERE product_id = ? AND user_id = ?').get(p.id, req.user.id)
    // (les lignes d'abord, les colonnes coûteuses ensuite : comme le fil)
    const reviews = db.prepare(`
      SELECT ${LOG_COLS}, u.name AS user_name, u.avatar_v FROM (
        SELECT id FROM drinks WHERE product_id = ? AND (rating IS NOT NULL OR review IS NOT NULL OR photo_key IS NOT NULL)
          AND user_id IN (${FRIENDS})
        ORDER BY at DESC, id DESC LIMIT 200
      ) page JOIN drinks d ON d.id = page.id
      JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id
      ORDER BY d.at DESC, d.id DESC
    `).all(p.id, req.user.id, req.user.id, req.user.id)
    // Mes potes qui l'ont bue : combien de fois, leur note moyenne
    const people = db.prepare(`
      SELECT u.id, u.name, u.avatar_v, COUNT(*) AS count, ROUND(AVG(d.rating), 1) AS rating, MAX(d.at) AS last_at
      FROM drinks d JOIN users u ON u.id = d.user_id
      WHERE d.product_id = ? AND d.user_id IN (${FRIENDS})
      GROUP BY u.id
      UNION ALL
      SELECT u.id, u.name, u.avatar_v, 0, NULL, t.created_at FROM product_tried t JOIN users u ON u.id = t.user_id
      WHERE t.product_id = ? AND t.user_id IN (${FRIENDS})
        AND NOT EXISTS (SELECT 1 FROM drinks WHERE product_id = t.product_id AND user_id = t.user_id)
      ORDER BY count DESC, last_at DESC
    `).all(p.id, req.user.id, req.user.id, req.user.id, p.id, req.user.id, req.user.id, req.user.id)
    // Dans le même genre : même catégorie, les mieux notées puis les plus bues
    const similar = db.prepare(`
      SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN users u ON u.id = p.created_by
      WHERE p.cat = ? AND p.id != ? ORDER BY rating IS NULL, rating DESC, logs DESC, p.name LIMIT 8
    `).all(req.user.id, p.cat, p.id)
    const myLast = db.prepare('SELECT rating FROM drinks WHERE product_id = ? AND user_id = ? AND rating IS NOT NULL ORDER BY at DESC LIMIT 1').get(p.id, req.user.id)
    // Où on la boit le plus (seulement les lieux que je peux voir)
    // (regroupé d'abord, puis la visibilité et le nom, une fois par lieu et pas par verre)
    const places = db.prepare(`
      SELECT g.id, place_label(g.id) AS name, pl.private, pl.home_of IS NOT NULL AS home, pl.photo_key, g.count, g.drinkers, g.rating
      FROM (
        SELECT place_id AS id, COUNT(*) AS count, COUNT(DISTINCT user_id) AS drinkers, ROUND(AVG(rating), 1) AS rating, MAX(at) AS last_at
        FROM drinks WHERE product_id = ? AND place_id IS NOT NULL GROUP BY place_id
      ) g JOIN places pl ON pl.id = g.id
      WHERE place_visible(g.id)
      ORDER BY g.count DESC, g.last_at DESC LIMIT 6
    `).all(p.id).map((r) => ({ ...r, private: !!r.private, home: !!r.home }))
    res.json({
      ...productOut(p), hist, drinkers, mine: mine.n, marked, tried: marked || mine.n > 0, myRating: myLast?.rating ?? null,
      reviews: reviews.map(logOut), people, places, similar: similar.map(productOut),
    })
  })

  // Mes favoris, dans l'ordre où je les ai ajoutés
  app.get('/api/products/favorites', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT ${PRODUCT_COLS} FROM product_favs f JOIN products p ON p.id = f.product_id
      LEFT JOIN users u ON u.id = p.created_by
      WHERE f.user_id = ?
      ORDER BY f.created_at, p.id
    `).all(req.user.id, req.user.id)
    res.json(rows.map(productOut))
  })

  // Ajouter un produit à la carte (pas mis en favori : chacun choisit les siens)
  app.post('/api/products', auth, (req, res) => {
    const { drink, error } = checkDrink(req.body)
    if (error) return bad(res, error)
    const { log, error: photoError } = checkLog({ photo: req.body.photo })
    if (photoError) return bad(res, photoError)
    const { info, error: infoError } = checkInfo(req.body)
    if (infoError) return bad(res, infoError)
    const dup = db.prepare('SELECT id FROM products WHERE name = ? AND abv = ?').get(drink.name, drink.abv)
    if (dup) return bad(res, 'Cette boisson est déjà sur la carte (la contenance se choisit à chaque verre)', 409)
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO products (name, cat, cl, abv, caffeine, created_by, photo, photo_key, maker, origin, style, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(drink.name, drink.cat, drink.cl, drink.abv, drink.caffeine, req.user.id, log.photo, log.photo ? photoKey() : null,
      info.maker ?? null, info.origin ?? null, info.style ?? null, info.description ?? null)
    const id = Number(lastInsertRowid)
    // Les consos déjà bues de cette boisson (par tout le monde) rejoignent sa fiche
    db.prepare('UPDATE drinks SET product_id = ? WHERE product_id IS NULL AND name = ? COLLATE NOCASE AND abv = ?').run(id, drink.name, drink.abv)
    res.json(productOut(getProduct(id, req.user.id)))
  })

  // Corriger un produit (nom, catégorie, volume, degré) : son auteur, ou un admin.
  // Les verres déjà bus ne changent pas (ils gardent leurs propres volume et degré).
  app.patch('/api/products/:id', auth, (req, res) => {
    const p = productOf(req, res)
    if (!p) return
    if (!canManage(p, req)) return bad(res, "Seul celui qui l'a ajouté ou un admin peut le modifier", 403)
    const { drink, error } = checkDrink(req.body)
    if (error) return bad(res, error)
    // Infos et photo : absentes du corps = inchangées, null = vidées / retirée
    const { info, error: infoError } = checkInfo(req.body)
    if (infoError) return bad(res, infoError)
    const { log, error: photoError } = 'photo' in req.body ? checkLog({ photo: req.body.photo }) : { log: {} }
    if (photoError) return bad(res, photoError)
    const dup = db.prepare('SELECT id FROM products WHERE name = ? AND abv = ? AND id != ?')
      .get(drink.name, drink.abv, p.id)
    if (dup) return bad(res, 'Cette boisson est déjà sur la carte', 409)
    // Caféine absente du corps : celle de la fiche est gardée
    const caffeine = req.body.caffeine == null ? p.caffeine : drink.caffeine
    db.prepare('UPDATE products SET name = ?, cat = ?, cl = ?, abv = ?, caffeine = ? WHERE id = ?').run(drink.name, drink.cat, drink.cl, drink.abv, caffeine, p.id)
    for (const [k, v] of Object.entries(info)) db.prepare(`UPDATE products SET ${k} = ? WHERE id = ?`).run(v, p.id)
    if ('photo' in log) db.prepare('UPDATE products SET photo = ?, photo_key = ? WHERE id = ?').run(log.photo, log.photo ? photoKey() : null, p.id)
    // Les consos sans lien qui correspondent au produit corrigé y sont rattachées
    db.prepare('UPDATE drinks SET product_id = ? WHERE product_id IS NULL AND name = ? COLLATE NOCASE AND abv = ?').run(p.id, drink.name, drink.abv)
    res.json(productOut(getProduct(p.id, req.user.id)))
  })

  // Retirer un produit de la carte : son auteur, ou un admin
  app.delete('/api/products/:id', auth, (req, res) => {
    const p = productOf(req, res)
    if (!p) return
    if (!canManage(p, req)) return bad(res, "Seul celui qui l'a ajouté ou un admin peut le retirer", 403)
    db.prepare('DELETE FROM products WHERE id = ?').run(p.id)
    res.json({ ok: true })
  })

  // « Déjà bue » : sans date ni note, hors score et hors journal (comme « vu » sans entrée de journal)
  app.put('/api/products/:id/tried', auth, (req, res) => {
    if (!productOf(req, res)) return
    db.prepare('INSERT OR IGNORE INTO product_tried (user_id, product_id, created_at) VALUES (?, ?, ?)').run(req.user.id, Number(req.params.id), now())
    res.json({ marked: true })
  })
  app.delete('/api/products/:id/tried', auth, (req, res) => {
    db.prepare('DELETE FROM product_tried WHERE user_id = ? AND product_id = ?').run(req.user.id, Number(req.params.id))
    res.json({ marked: false })
  })

  // Infos d'un produit (producteur, origine, style, description) : n'importe qui peut compléter un champ vide ;
  // changer ou vider un champ déjà rempli = auteur ou admin
  app.put('/api/products/:id/info', auth, (req, res) => {
    const p = productOf(req, res)
    if (!p) return
    const { info, error } = checkInfo(req.body)
    if (error) return bad(res, error)
    const changes = Object.entries(info).filter(([k, v]) => v !== p[k])
    if (!canManage(p, req) && changes.some(([k]) => p[k] != null)) {
      return bad(res, "Déjà renseigné : seul celui qui l'a ajouté ou un admin peut le changer", 403)
    }
    for (const [k, v] of changes) db.prepare(`UPDATE products SET ${k} = ? WHERE id = ?`).run(v, p.id)
    res.json(productOut(getProduct(p.id, req.user.id)))
  })

  // Photo d'un produit : n'importe qui peut en mettre une s'il n'en a pas ; la changer ou la retirer = auteur ou admin
  app.put('/api/products/:id/photo', auth, (req, res) => {
    const p = productOf(req, res)
    if (!p) return
    if (p.photo_key && !canManage(p, req)) return bad(res, "Il a déjà une photo : seul celui qui l'a ajouté ou un admin peut la changer", 403)
    const { log, error } = checkLog({ photo: req.body.photo ?? null })
    if (error) return bad(res, error)
    if (!log.photo && !canManage(p, req)) return bad(res, "Seul celui qui l'a ajouté ou un admin peut retirer la photo", 403)
    db.prepare('UPDATE products SET photo = ?, photo_key = ? WHERE id = ?').run(log.photo, log.photo ? photoKey() : null, p.id)
    res.json(productOut(getProduct(p.id, req.user.id)))
  })

  app.put('/api/products/:id/fav', auth, (req, res) => {
    const id = Number(req.params.id)
    if (!productOf(req, res)) return
    db.prepare('INSERT OR IGNORE INTO product_favs (user_id, product_id, created_at) VALUES (?, ?, ?)').run(req.user.id, id, now())
    res.json(productOut(getProduct(id, req.user.id)))
  })
  app.delete('/api/products/:id/fav', auth, (req, res) => {
    const id = Number(req.params.id)
    db.prepare('DELETE FROM product_favs WHERE user_id = ? AND product_id = ?').run(req.user.id, id)
    const p = getProduct(id, req.user.id)
    res.json(p ? productOut(p) : { ok: true })
  })

  // Mon top 4 : 4 places, chacune un produit de la carte ou vide (null)
  app.put('/api/me/tops', auth, (req, res) => {
    const slots = req.body.slots
    if (!Array.isArray(slots) || slots.length !== 4) return bad(res, '4 places attendues')
    const ids = slots.map((x) => (x == null ? null : Number(x)))
    if (ids.some((x) => x !== null && !db.prepare('SELECT 1 FROM products WHERE id = ?').get(x))) return bad(res, 'Produit introuvable', 404)
    if (new Set(ids.filter(Boolean)).size !== ids.filter(Boolean).length) return bad(res, 'Deux fois le même produit')
    db.exec('BEGIN')
    db.prepare('DELETE FROM user_tops WHERE user_id = ?').run(req.user.id)
    const ins = db.prepare('INSERT INTO user_tops (user_id, slot, product_id) VALUES (?, ?, ?)')
    ids.forEach((pid, slot) => pid && ins.run(req.user.id, slot, pid))
    db.exec('COMMIT')
    res.json({ ok: true })
  })

  // Classement sur une période (from = to pour une soirée), en verres standard
  app.get('/api/leaderboard', auth, group, (req, res) => {
    const { from, to, activeSince } = req.query
    if (!isDay(from) || !isDay(to)) return bad(res, 'Période invalide')
    if (activeSince && !isDay(activeSince)) return bad(res, 'Date invalide')

    // Totaux par personne et par soirée, puis agrégés sur la période
    const perDay = db.prepare(`
      SELECT user_id, day, ${ALCO.map((c) => `SUM(CASE WHEN cat = '${c}' THEN ${UNITS()} ELSE 0 END) AS ${c},`).join(' ')}
        SUM(${UNITS()}) AS total, COUNT(*) AS count
      FROM drinks WHERE abv > 0 AND day BETWEEN ? AND ? AND user_id IN (SELECT user_id FROM group_members WHERE group_id = ?)
      GROUP BY user_id, day
    `).all(from, to, req.group.id)
    const agg = new Map()
    for (const r of perDay) {
      const a = agg.get(r.user_id) ?? { ...Object.fromEntries(ALCO.map((c) => [c, 0])), total: 0, count: 0, days: 0, suspect_days: 0 }
      for (const c of ALCO) a[c] += r[c]
      a.total += r.total
      a.count += r.count
      a.days++
      if (r.total > SUSPECT_UNITS) a.suspect_days++
      agg.set(r.user_id, a)
    }

    // Caféine sur la période : quand personne n'a bu d'alcool, c'est elle qui classe
    const cafMap = Object.fromEntries(
      db.prepare(`
        SELECT user_id, SUM(caffeine) AS caffeine, SUM(caffeine > 0) AS caf_count FROM drinks
        WHERE day BETWEEN ? AND ? AND user_id IN (SELECT user_id FROM group_members WHERE group_id = ?) GROUP BY user_id
      `).all(from, to, req.group.id).map((r) => [r.user_id, r])
    )
    // Palmarès : soirées gagnées depuis le début, soirée en cours exclue (winsBefore = ce soir côté client)
    const winMap = winsMap(req.query.winsBefore, req.group.id)
    // Eau et clopes sur la période (affichées, hors score)
    const extraMap = Object.fromEntries(
      db.prepare(`
        SELECT user_id, SUM(kind = 'eau') AS eau, SUM(kind = 'clope') AS clope FROM extras
        WHERE day BETWEEN ? AND ? GROUP BY user_id
      `).all(from, to).map((r) => [r.user_id, r])
    )

    const users = db.prepare(`
      SELECT u.id, u.name, u.avatar_v, (SELECT MAX(day) FROM drinks WHERE user_id = u.id AND day <= ?) AS last_day
      FROM users u JOIN group_members m ON m.user_id = u.id WHERE m.group_id = ?
    `).all(to, req.group.id)
    const empty = { ...Object.fromEntries(ALCO.map((c) => [c, 0])), total: 0, count: 0, days: 0, suspect_days: 0 }
    const ranking = users
      .map((u) => {
        const a = agg.get(u.id) ?? empty
        return { ...u, ...a, ...Object.fromEntries(ALCO.map((c) => [c, round1(a[c])])), total: round1(a.total), wins: winMap[u.id] || 0,
          eau: extraMap[u.id]?.eau ?? 0, clope: extraMap[u.id]?.clope ?? 0,
          caffeine: cafMap[u.id]?.caffeine ?? 0, caf_count: cafMap[u.id]?.caf_count ?? 0 }
      })
    // L'alcool d'abord ; ceux qui n'en ont pas bu passent dessous, classés à la caféine (tout le monde si personne
    // n'a bu d'alcool). Égalité (ou rien bu du tout) : le plus couronné devant, puis l'ordre alphabétique.
    ranking.sort((x, y) => y.total - x.total || (!x.total && !y.total && y.caffeine - x.caffeine) || y.wins - x.wins || x.name.localeCompare(y.name))

    // On masque les inactifs (rien bu depuis activeSince), sauf soi-même.
    // Pour une période terminée (ended=1), ceux qui y ont participé restent affichés.
    const ended = req.query.ended === '1'
    const visible = ranking.filter(
      (r) =>
        !activeSince || r.id === req.user.id || (ended && r.days > 0) || (r.last_day && r.last_day >= activeSince)
    )
    res.json(visible.map(({ last_day, ...r }) => r))
  })

  // Totaux journaliers de chacun sur une période, par catégorie (pour les graphes) :
  // verres standard par catégorie alcoolisée, et nombre de consos par catégorie (toutes, sans alcool compris : n_<cat>)
  app.get('/api/series', auth, group, (req, res) => {
    const { from, to } = req.query
    if (!isDay(from) || !isDay(to)) return bad(res, 'Période invalide')
    const rows = db.prepare(`
      SELECT user_id, day, ${ALCO.map((c) => `SUM(CASE WHEN cat = '${c}' THEN ${UNITS()} ELSE 0 END) AS ${c},`).join(' ')}
        ${CATS.map((c) => `SUM(cat = '${c}') AS n_${c},`).join(' ')}
        ${CATS.map((c) => `SUM(CASE WHEN cat = '${c}' THEN caffeine ELSE 0 END) AS caf_${c},`).join(' ')}
        SUM(${UNITS()}) AS total, COUNT(*) AS count, SUM(caffeine) AS caffeine
      FROM drinks WHERE day BETWEEN ? AND ? AND user_id IN (SELECT user_id FROM group_members WHERE group_id = ?)
      GROUP BY user_id, day ORDER BY day
    `).all(from, to, req.group.id)
    // Pas arrondi au dixième ici : le client additionne ces journées (cumul, total des barres) et arrondit à
    // l'affichage, comme le classement (sinon 2,376 + 15,56 = 17,9 au classement mais 2,4 + 15,6 = 18 dans les stats)
    const r3 = (n) => Math.round(n * 1000) / 1000
    res.json(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' && k !== 'user_id' ? r3(v) : v]))))
  })

  // Résumé d'une soirée de la bande (/soiree/:day) : toutes les consos des membres ce jour-là (stats et photos
  // calculées côté client, comme l'accueil), plus l'eau et les clopes de chacun.
  app.get('/api/night', auth, group, (req, res) => {
    const { day } = req.query
    if (!isDay(day)) return bad(res, 'Date invalide')
    const ids = req.memberIds
    const marks = ids.map(() => '?').join(',')
    const logs = db.prepare(`
      SELECT ${LOG_COLS}, u.name AS user_name, u.avatar_v FROM drinks d
      JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id
      WHERE d.day = ? AND d.user_id IN (${marks}) ORDER BY d.at, d.id
    `).all(day, ...ids).map(logOut)
    const extras = db.prepare(`
      SELECT user_id, SUM(kind = 'eau') AS eau, SUM(kind = 'clope') AS clope FROM extras
      WHERE day = ? AND user_id IN (${marks}) GROUP BY user_id
    `).all(day, ...ids)
    res.json({ day, group: req.group.name, logs, extras })
  })

  // En prod : sert le front buildé
  // Fichiers du build (assets/) : nom avec empreinte, changé à chaque build → en cache un an, sans revalidation.
  // index.html : toujours revalidé, pour que les clients prennent le nouveau build.
  if (distDir && existsSync(distDir)) {
    app.use('/assets', express.static(path.join(distDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }))
    app.use(express.static(distDir, { setHeaders: (res, file) => /\.(html|webmanifest)$|sw\.js$/.test(file) && res.set('Cache-Control', 'no-cache') }))
    app.get(/^(?!\/api).*/, (_req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(distDir, 'index.html')))
  }

  // Erreurs non prévues (JSON mal formé, contrainte SQL…) : toujours une réponse JSON
  app.use((err, _req, res, _next) => {
    if (err.status === 404) return res.status(404).end() // fichier du build absent (vieil onglet après un déploiement)
    if (err.type === 'entity.parse.failed') return bad(res, 'JSON invalide')
    if (err.type === 'entity.too.large') return bad(res, 'Requête trop lourde', 413)
    if (String(err.code).startsWith('ERR_SQLITE') && /UNIQUE/.test(err.message)) {
      return bad(res, /products/.test(err.message) ? 'Ce produit est déjà sur la carte' : 'Pseudo déjà pris', 409)
    }
    console.error(err)
    bad(res, 'Erreur serveur', 500)
  })

  const close = () => {
    clearInterval(purge)
    db.close()
  }
  return { app, db, close }
}
