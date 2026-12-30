// Nouveautés de l'appli, pour les joueurs (Réglages › Nouveautés). La plus récente en premier.
// À chaque mise en ligne qui change quelque chose de visible : une entrée en haut (date du jour, quelques lignes
// simples, sans jargon). Le point « nouveau » s'allume tant que la dernière date n'a pas été vue sur cet appareil.
import { reactive } from 'vue'

export const CHANGELOG = [
  {
    date: '2026-12-29',
    title: 'Corrections et petits réglages',
    items: [
      'Une pause commence aujourd’hui (ou hier, au plus tôt) : plus de pause datée dans le passé. Et un verre noté après coup pendant ta pause compte bien comme un craquage.',
      'Les bières sans alcool (1,2 % ou moins) ne comptent plus pour les succès, comme pour les pauses et les titres.',
      'Les lieux génériques (Au travail, Dans la rue, En manif…) ne comptent plus pour « De sortie », « Nomade », « QG » ni la tournée des bars.',
      'Les nuits de changement d’heure, la journée bascule bien à 6 h.',
      'Corriger une conso ne lui retire plus son lieu par erreur.',
      'Les profils privés que tu ne suis pas restent privés partout : compagnons de verre, habitants d’un logis, paliers et titres.',
      'Quelqu’un qui se trompe exprès de code sur ton pseudo ne t’empêche plus de te connecter.',
      'L’activité, La carte et la recherche se chargent plus vite. La recherche démarre à partir de 2 lettres.',
      'Le « + » propose tes boissons et tes lieux tout de suite, sans attendre le réseau.',
      'Les profils, leurs stats et les pages des boissons s’ouvrent plus vite, et l’activité n’attend plus derrière le reste au démarrage.',
    ],
  },
  {
    date: '2026-12-29',
    title: 'L’activité tient en place',
    items: [
      'La suite de l’activité se charge toute seule quand tu approches du bas, sans que la page saute.',
      'Ce qui est chargé reste chargé, même quand l’appli se met à jour (un like, un verre ajouté, le retour dans l’appli).',
      'Tu ouvres une conso puis « Retour » : tu retombes là où tu étais dans l’activité.',
      'Pareil dans La carte : en revenant d’une boisson ou d’un lieu, tu retrouves ta recherche, tes filtres, la page et l’endroit où tu étais. Ils sont dans le lien : ils tiennent même si tu recharges la page, et tu peux les partager.',
      'Les photos gardent leur place pendant qu’elles se chargent, plus de texte qui glisse sous le doigt.',
    ],
  },
  {
    date: '2026-12-29',
    title: 'Janvier sec, version souple',
    items: [
      'Le succès « Janvier sec » 🧊 ne demande plus tout le mois pile : 30 jours d’affilée sans alcool, à commencer entre le 1er et le 7 janvier. Le réveillon et la gueule de bois du 1er sont pardonnés.',
      'Il tombe au premier verre après tes 30 jours (il faut aussi avoir bu avant de commencer).',
    ],
  },
  {
    date: '2026-12-22',
    title: 'Chez nous',
    items: [
      'Tu vis avec des gens qui ont l’appli ? Réglages › « Mon chez-moi » : invite-les par leur pseudo. Votre chez-vous devient un seul logis : « Chez moi » pour chacun, et les copains qui passent n’ont plus à choisir chez qui ils boivent.',
      'En acceptant l’invitation, tu choisis si tes verres déjà notés chez toi passent au logis (vous viviez déjà ensemble) ou restent à part (tu déménages).',
      'Un logis peut avoir un nom (« La coloc »), sinon les autres le voient « Chez Max et Léa ». Tu déménages ? « Quitter ce logis » : tes verres y restent.',
      'Nouveaux lieux sous « Où ? » : Dans la rue, En manif, En voyage, En concert, En festival (en plus d’Au travail). Le même lieu pour tout le monde, et pas de compagnons de verre.',
    ],
  },
  {
    date: '2026-12-11',
    title: 'À la louche',
    items: [
      'Bière de 75 cl, grande bouteille de 66 cl ? Au moment de l’ajouter, tape la contenance exacte en cl dans « Autre ».',
      'Pareil pour les softs et les énergisants : un verre plus ou moins rempli, tu mets ce que tu as vraiment bu.',
    ],
  },
  {
    date: '2026-12-03',
    title: 'Anneaux raccord',
    items: [
      'La couleur de l’anneau autour de ta photo est maintenant la même sur ton profil et partout ailleurs dans l’appli.',
      'Un succès débloqué reste à toi, même si une conso corrigée ou supprimée te le ferait reperdre.',
    ],
  },
  {
    date: '2026-11-23',
    title: 'Au vert',
    items: [
      'Envie de te mettre au vert ? Dans tes réglages, « Pause d’alcool » : choisis un nombre de jours ou une date de fin.',
      'Le fil annonce quand quelqu’un se met au vert, et quand sa pause tient jusqu’au bout. Tu préfères la discrétion ? Tu peux la garder pour toi.',
      'Un verre d’alcool noté pendant la pause l’arrête : c’est annoncé, tes abonnés ont une notif, et ton profil affiche « a craqué » quelques jours. Une bière sans alcool (1,2 % max) ne compte pas.',
      'Une pause se prolonge mais ne se raccourcit pas, et l’arrêter avant la fin, c’est abandonner (annoncé aussi).',
      'Quelques jours sans alcool pourraient bien débloquer un titre caché, pause annoncée ou pas… et craquer aussi.',
    ],
  },
  {
    date: '2026-11-22',
    title: 'Le résumé de la soirée',
    items: [
      'Sur une soirée passée, le classement a un bouton « Résumé de la soirée » : les chiffres de la bande, le roi de la soirée, l’heure par heure, ce qu’on a bu, les records et les lieux.',
      'Et tout en bas, toutes les photos de la soirée.',
    ],
  },
  {
    date: '2026-11-21',
    title: 'Les lendemains de soirée',
    items: [
      'La même boisson notée deux fois en moins de deux minutes ? L’appli demande si c’est bien une de plus, ou un double tap.',
      'Une conso se corrige entièrement : changer de boisson, de format ou de degré sans la supprimer (photo, likes et commentaires restent).',
      'Les admins peuvent corriger une conso qui n’est pas la leur. Tu es prévenu par une notif qui dit ce qui a changé.',
    ],
  },
  {
    date: '2026-11-16',
    title: 'Plus rapide',
    items: [
      'L’appli s’ouvre plus vite : elle télécharge deux fois moins au démarrage, le reste arrive quand tu en as besoin.',
      'Si l’appli est restée ouverte pendant une mise à jour, elle se recharge toute seule au lieu de bloquer.',
    ],
  },
  {
    date: '2026-11-16',
    title: 'Jours de fête',
    items: [
      'Certains soirs, l’appli se met sur son trente-et-un. Lesquels ? Surprise : il faudra être là le jour J.',
    ],
  },
  {
    date: '2026-11-15',
    title: 'Cafés et thés',
    items: [
      'La carte a maintenant ses cafés (ristretto, cappuccino, flat white, filtre, cold brew…) et ses thés (noir, vert, matcha, chai, maté…), chacun avec sa caféine.',
      'Un café allongé garde la caféine de sa dose : ajouter de l’eau ou du lait ne la multiplie plus.',
    ],
  },
  {
    date: '2026-11-14',
    title: 'La carte se remplit toute seule',
    items: [
      'Quand tu notes une nouvelle boisson, la case « L’ajouter à la carte » est cochée d’office. Décoche-la si c’est un truc que personne d’autre ne boira.',
    ],
  },
  {
    date: '2026-11-12',
    title: 'Au travail',
    items: [
      '« Au travail » a sa mallette : c’est le boulot de chacun, pas un même endroit, donc il ne fait plus de compagnons de verre.',
    ],
  },
  {
    date: '2026-11-10',
    title: 'Caféine, shots et titres cachés',
    items: [
      'Nouvelle catégorie Shot, à part des alcools forts.',
      'La caféine est comptée (cafés, thés, énergisants, sodas…) : fais glisser la pinte de « Ma journée » pour voir ta tasse. Les stats de l’accueil suivent, et l’onglet Stats des profils a un mode Caféine (record du jour, moyenne, heure du premier café…).',
      'Journée sans alcool : c’est le plus caféiné qui gagne. Ceux qui n’ont bu que de la caféine sont classés sous les autres.',
      'Titres cachés : certaines boissons, bues assez souvent, débloquent un titre. À toi de trouver lesquelles. Choisis celui affiché sous ton pseudo dans l’onglet Badges. Les gros consommateurs de caféine ont aussi le leur.',
      'Une rubrique de succès Caféine : grosses doses du jour, série de 7 jours, total en grammes, café avant l’aube… et un nouveau succès secret.',
      'Les paliers de succès n’ont plus de nom : il reste la couleur de l’anneau, plus facile à faire monter (l’or dès 80 % des succès).',
      'Profil privé (Réglages) : seuls tes bandes et tes abonnés voient tes consos. Pour te suivre, il faut te demander.',
      'Le plan des lieux se centre sur toi, et la couleur des points dit si le lieu est très fréquenté.',
      'Les infos qui n’apparaissaient qu’au survol s’affichent aussi au doigt sur téléphone.',
    ],
  },
  {
    date: '2026-11-09',
    title: 'Succès, notifs et appli installable',
    items: [
      '82 succès en 15 rubriques, avec leur progression, leur rareté, et des succès secrets. Ils tombent avec un toast et apparaissent dans l’activité.',
      'Un anneau de couleur autour des avatars selon le nombre de succès débloqués.',
      'L’Ardoise s’installe comme une appli sur ton téléphone (le tuto est dans Réglages), avec un raccourci « Ajouter » sur l’icône.',
      'Notifs sur le téléphone : likes, commentaires, abonnés, succès. À activer dans Réglages.',
      'Prends une photo ou choisis-la dans ta galerie, partout où on peut en mettre une.',
      '« Créer un lieu » directement quand tu notes une boisson.',
      'Une conso notée après coup est marquée « noté après coup » et ne débloque pas les succès liés à l’heure.',
      'Ex æquo : la couronne va à tous les premiers ; à égalité, le plus couronné passe devant au classement.',
      'L’appli se charge plus vite, et une page « Pas de réseau » quand le bar capte mal.',
    ],
  },
  {
    date: '2026-11-07',
    title: 'Likes et commentaires',
    items: [
      'Like les consos de tes potes, et commente-les (avec les réponses et les likes sur les commentaires).',
      'Chaque conso a sa page : la note, l’avis, la photo, qui a liké, les commentaires.',
      'Une cloche pour les notifs : likes, commentaires, réponses, nouveaux abonnés.',
      'Le fil d’activité affiche les likes et les commentaires sous chaque conso.',
    ],
  },
  {
    date: '2026-11-06',
    title: 'Le plan et la version PC',
    items: [
      'Le plan des lieux : chaque lieu sur une carte, avec sa page (photo, adresse, ce qu’on y boit, qui y passe).',
      'Taper « + » sur une bière de la carte demande le format : demi, bouteille, pinte…',
      'Un onglet Stats sur chaque profil : par mois, par jour de la semaine, par heure, compagnons de verre, critique.',
      'Mise en page pour ordinateur : la navigation passe en haut, l’accueil et les listes en colonnes.',
      'Touche la photo d’un profil pour l’agrandir.',
      'On parle de « journée » plutôt que de « soirée » : elle court jusqu’à 6 h du matin.',
    ],
  },
  {
    date: '2026-11-05',
    title: 'L’Ardoise ouvre',
    items: [
      'Note tes verres : le score compte l’alcool pur (une pinte de triple vaut presque deux blondes).',
      'Des bandes pour se mesurer entre potes, avec leur classement ; ou joue en solo.',
      'Une bande proposée à tous à l’inscription, et une modale de bienvenue pour choisir la tienne.',
      'Une carte des boissons commune à tout le monde : une fiche par boisson, des notes, des avis, des photos.',
      'Marque une boisson « déjà bue » sans date ni note, et garde tes favoris.',
      'Les lieux : note où tu bois, « Chez moi », lieux privés partagés avec ta bande.',
      'Suis qui tu veux, bande ou pas, avec un fil « Abonnements ».',
      'Eau et clopes comptées à part, hors score.',
    ],
  },
]

// Vu sur cet appareil (localStorage) ; réactif pour éteindre le point dès qu'on ouvre la page
const KEY = 'changelog-seen'
const read = () => { try { return localStorage.getItem(KEY) || '' } catch { return '' } }
export const changelog = reactive({ seen: read() })
// Ce qui était vu au lancement de l'appli : les entrées plus récentes restent marquées « nouveau » toute la visite
export const seenAtStart = changelog.seen
export const latest = CHANGELOG[0].date
export const hasNews = () => changelog.seen < latest
export function markSeen() {
  changelog.seen = latest
  try { localStorage.setItem(KEY, latest) } catch {}
}
