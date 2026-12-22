<script setup>
import { ref, computed, watch } from 'vue'
import { api, resizeImage, today, addDays } from '../api'
import { pauseOf, pauseState, daysBetween, prettyDate } from '../pause'
import { ask, toast } from '../juice'
import { bump, go, openPlace } from '../nav'
import { hasNews } from '../changelog'
import Avatar from './Avatar.vue'
import GroupsPanel from './GroupsPanel.vue'
import Icon from './Icon.vue'
import PhotoSource from './PhotoSource.vue'
import InstallCard from './InstallCard.vue'
import PushCard from './PushCard.vue'

const props = defineProps({ me: Object, color: String, groups: Array })
const emit = defineEmits(['update', 'back', 'groups', 'deleted'])

// Mon chez-moi : sa page (le serveur le crée s'il n'existe pas encore), d'où on invite ses colocs dans le logis
const openHome = () => api('/home', { method: 'POST' }).then((r) => openPlace(r.place_id)).catch((e) => toast(e.message))

const fileInput = ref(null)
const avatarMsg = ref({})
const name = ref(props.me.name)
const nameMsg = ref({})
const pin = ref({ current: '', next: '', confirm: '' })
const pinMsg = ref({})

async function onAvatar(e) {
  const file = e.target.files?.[0]
  e.target.value = ''
  if (!file) return
  avatarMsg.value = {}
  try {
    const { avatar_v } = await api('/me/avatar', { method: 'PUT', body: { dataUrl: await resizeImage(file) } })
    emit('update', { ...props.me, avatar_v })
    avatarMsg.value = { ok: 'Photo mise à jour' }
  } catch (err) {
    avatarMsg.value = { err: err.message || 'Image illisible' }
  }
}

async function removeAvatar() {
  avatarMsg.value = {}
  try {
    await api('/me/avatar', { method: 'DELETE' })
    emit('update', { ...props.me, avatar_v: 0 })
    avatarMsg.value = { ok: 'Photo supprimée' }
  } catch (e) {
    avatarMsg.value = { err: e.message }
  }
}

// Profil privé : seuls mes bandes et mes abonnés acceptés voient mes consos ; suivre devient une demande
const privBusy = ref(false)
async function setPrivate(on) {
  if (!on && requests.value.length) {
    const ok = await ask({
      title: 'Repasser en public ?',
      message: `Tes ${requests.value.length} demande${requests.value.length > 1 ? 's' : ''} en attente ser${requests.value.length > 1 ? 'ont' : 'a'} acceptée${requests.value.length > 1 ? 's' : ''}.`,
      confirm: 'Passer en public',
    })
    if (!ok) return
  }
  privBusy.value = true
  try {
    const { user } = await api('/me/private', { method: 'PUT', body: { private: on } })
    emit('update', { ...props.me, private: user.private })
    if (!on) requests.value = []
    toast(on ? 'Profil privé' : 'Profil public')
  } catch (e) {
    toast(e.message)
  } finally {
    privBusy.value = false
  }
}
// Demandes d'abonnement en attente (aussi dans les notifs)
const requests = ref([])
const loadRequests = () => api('/me/follow-requests').then((r) => (requests.value = r)).catch(() => {})
watch(() => props.me.private, (p) => (p ? loadRequests() : (requests.value = [])), { immediate: true })
async function answer(u, ok) {
  try {
    await api(`/me/follow-requests/${u.id}`, { method: ok ? 'POST' : 'DELETE' })
    requests.value = requests.value.filter((x) => x.id !== u.id)
    if (ok) toast(`${u.name} te suit`)
    bump()
  } catch (e) {
    toast(e.message)
  }
}

// Pause d'alcool : un nombre de jours ou une date de fin (incluse), à partir de ce soir. Une pause en cours se prolonge
// (jamais ne se raccourcit) ; l'arrêter avant la fin, c'est abandonner, et c'est annoncé (sauf pause gardée pour soi).
const pause = computed(() => pauseState(pauseOf(props.me)))
const pauseEdit = ref(false)
const pauseDays = ref(7)
const pauseUntil = ref(addDays(today(), 6))
const pausePrivate = ref(false)
// Jours comptés depuis le début de la pause (en cours) ou ce soir (nouvelle)
const pauseBase = computed(() => (pause.value ? props.me.pause_from : today()))
const pauseMin = computed(() => (pause.value ? props.me.pause_until : today()))
const presets = computed(() => [3, 7, 14, 30].filter((n) => !pause.value || n > pause.value.total))
// Les deux champs se suivent : changer l'un recalcule l'autre
const setPauseDays = (n) => {
  pauseDays.value = n
  if (n >= 1) pauseUntil.value = addDays(pauseBase.value, n - 1)
}
const setPauseUntil = (d) => {
  pauseUntil.value = d
  if (d) pauseDays.value = daysBetween(pauseBase.value, d) + 1
}
const pauseValid = computed(() => !!pauseUntil.value && pauseUntil.value >= pauseMin.value && pauseDays.value <= 366
  && (!pause.value || pauseUntil.value > props.me.pause_until))
const pauseBusy = ref(false)
function editPause() {
  // Pause en cours : on part de sa date de fin actuelle, pour la prolonger
  setPauseUntil(pause.value ? props.me.pause_until : addDays(today(), 6))
  pausePrivate.value = !!props.me.pause_private
  pauseEdit.value = true
}
async function putPause(body) {
  pauseBusy.value = true
  try {
    const r = await api('/me/pause', { method: 'PUT', body })
    emit('update', { ...props.me, pause_from: r.user.pause_from, pause_until: r.user.pause_until, pause_private: r.user.pause_private })
    return r
  } catch (e) {
    toast(e.message)
  } finally {
    pauseBusy.value = false
  }
}
async function savePause() {
  const r = await putPause(pause.value ? { until: pauseUntil.value } : { from: today(), until: pauseUntil.value, private: pausePrivate.value })
  if (!r) return
  pauseEdit.value = false
  toast(`Au vert jusqu’au ${prettyDate(r.user.pause_until)}`, { icon: 'fa-seedling' })
}
async function stopPause() {
  const ok = await ask({
    icon: 'fa-seedling',
    title: 'Abandonner ta pause ?',
    message: `Tu en es au jour ${pause.value.n} sur ${pause.value.total}.${props.me.pause_private ? '' : ' Ce sera annoncé dans le fil de ta bande (sauf si tu viens juste de la lancer).'}`,
    confirm: 'Abandonner',
    cancel: 'Je continue',
  })
  if (!ok) return
  const r = await putPause({ until: null })
  if (r) toast(r.quit ? `Pause abandonnée au jour ${r.quit.n}` : 'Pause annulée', { icon: 'fa-seedling' })
}
const setPausePrivate = (on) => putPause({ until: props.me.pause_until, private: on }).then((r) => r && toast(on ? 'Pause gardée pour toi' : 'Pause visible par ta bande'))

async function saveName() {
  nameMsg.value = {}
  try {
    const { user } = await api('/me', { method: 'PATCH', body: { name: name.value } })
    emit('update', { ...props.me, name: user.name })
    nameMsg.value = { ok: 'Pseudo changé' }
  } catch (e) {
    nameMsg.value = { err: e.message }
  }
}

async function savePin() {
  pinMsg.value = {}
  if (pin.value.next !== pin.value.confirm) return (pinMsg.value = { err: 'Les deux PIN ne correspondent pas' })
  try {
    await api('/me/pin', { method: 'PUT', body: { current: pin.value.current, next: pin.value.next } })
    pin.value = { current: '', next: '', confirm: '' }
    pinMsg.value = { ok: 'PIN changé. Tes autres appareils sont déconnectés.' }
  } catch (e) {
    pinMsg.value = { err: e.message }
  }
}

// Supprimer mon compte : avec mon PIN, après confirmation
const delPin = ref('')
const delMsg = ref('')
async function deleteAccount() {
  delMsg.value = ''
  const ok = await ask({
    icon: 'fa-triangle-exclamation',
    title: 'Supprimer ton compte ?',
    message: 'Tous tes verres, notes, photos et ton « chez moi » disparaissent pour de bon. Impossible de revenir en arrière.',
    confirm: 'Supprimer',
    danger: true,
  })
  if (!ok) return
  try {
    await api('/me', { method: 'DELETE', body: { pin: delPin.value } })
    emit('deleted')
  } catch (e) {
    delMsg.value = e.message
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex items-center justify-between">
      <h2 class="font-display text-2xl">Mon profil</h2>
      <button class="text-sm font-semibold text-muted hover:text-hi" @click="emit('back')"><Icon name="back" /> Mon profil</button>
    </div>

    <section>
      <h3 class="mb-3 text-lg font-bold">Mes bandes</h3>
      <GroupsPanel :groups="groups" :me="me" @changed="emit('groups')" />
    </section>

    <button class="box lift flex w-full items-center gap-3 p-5 text-left" @click="openHome">
      <Icon name="fa-house-user" class="text-hi" :size="20" />
      <span class="min-w-0 flex-1">
        <span class="block font-bold">Mon chez-moi</span>
        <span class="block text-sm text-muted">Tu vis avec des gens qui ont l’appli ? Faites-en un seul logis</span>
      </span>
      <Icon name="more" class="text-muted" />
    </button>

    <button class="box lift flex w-full items-center gap-3 p-5 text-left" @click="go('nouveautes')">
      <Icon name="fa-wand-magic-sparkles" class="text-hi" :size="20" />
      <span class="min-w-0 flex-1">
        <span class="block font-bold">Nouveautés</span>
        <span class="block text-sm text-muted">Ce qui a changé dans l’appli</span>
      </span>
      <span v-if="hasNews()" class="rounded-full bg-hi px-2 py-0.5 text-xs font-bold text-paper uppercase">nouveau</span>
      <Icon name="more" class="text-muted" />
    </button>

    <InstallCard />
    <PushCard :me="me" />

    <section class="box">
      <div class="px-5 pt-4 font-bold">Photo</div>
      <div class="flex items-center gap-4 p-5">
        <Avatar :user="me" :color="color" :size="88" class="rounded-full" />
        <div class="flex flex-col items-start gap-2">
          <button class="btn btn-hi px-4 py-2 font-bold" @click="fileInput.click()">
            Changer la photo
          </button>
          <button v-if="me.avatar_v" class="text-sm font-semibold text-muted hover:text-ink" @click="removeAvatar">
            supprimer
          </button>
          <PhotoSource ref="fileInput" facing="user" @change="onAvatar" />
        </div>
      </div>
      <p v-if="avatarMsg.ok" class="px-5 pb-4 text-sm font-semibold text-hi">{{ avatarMsg.ok }} <Icon name="check" /></p>
      <p v-if="avatarMsg.err" class="bg-alert px-5 py-2.5 text-sm font-semibold text-white">{{ avatarMsg.err }}</p>
    </section>

    <form class="box" @submit.prevent="saveName">
      <div class="px-5 pt-4 font-bold">Pseudo</div>
      <div class="flex gap-3 p-5">
        <input v-model="name" maxlength="20" autocomplete="username" class="field min-w-0 flex-1 px-3 py-2 text-lg" />
        <button
          :disabled="name.trim() === me.name"
          class="btn btn-hi px-4 font-bold disabled:opacity-30"
        >
          OK
        </button>
      </div>
      <p v-if="nameMsg.ok" class="px-5 pb-4 text-sm font-semibold text-hi">{{ nameMsg.ok }} <Icon name="check" /></p>
      <p v-if="nameMsg.err" class="bg-alert px-5 py-2.5 text-sm font-semibold text-white">{{ nameMsg.err }}</p>
    </form>

    <section class="box">
      <div class="flex items-start gap-4 p-5">
        <span class="min-w-0 flex-1">
          <span class="block font-bold"><Icon name="fa-seedling" class="text-sobre" /> Pause d’alcool</span>
          <span v-if="pause" class="mt-1 block text-sm text-muted">
            <template v-if="pause.upcoming">Commence le {{ prettyDate(me.pause_from) }}, </template>
            <template v-else><b class="text-sobre">Jour {{ pause.n }} sur {{ pause.total }}</b> · </template>
            jusqu’au {{ prettyDate(me.pause_until) }} inclus
            <template v-if="!pause.upcoming"> · {{ pause.left > 1 ? `encore ${pause.left} jours` : 'dernier jour !' }}</template>
          </span>
          <span v-else class="mt-1 block text-sm text-muted">
            Te mettre au vert quelques jours. Ta bande voit quand tu commences, quand tu réussis… et quand tu craques :
            un verre d’alcool (plus de 1,2 %) noté pendant la pause l’arrête. Une pause se prolonge mais ne se raccourcit pas.
          </span>
        </span>
        <button v-if="!pause && !pauseEdit" class="btn shrink-0 bg-sobre px-4 py-2 font-bold text-paper" @click="editPause">Faire une pause</button>
      </div>
      <template v-if="pause && !pauseEdit">
        <label class="flex cursor-pointer items-center gap-3 border-t border-white/5 px-5 py-3 text-sm">
          <span class="min-w-0 flex-1"><Icon name="lock" /> Garder ma pause pour moi <span class="text-muted">· ni annonce, ni pastille sur mon profil</span></span>
          <input type="checkbox" role="switch" class="h-5 w-5 shrink-0 accent-[#8fb860]" :checked="me.pause_private" :disabled="pauseBusy" @change="setPausePrivate($event.target.checked)" />
        </label>
        <div class="flex gap-3 border-t border-white/5 px-5 py-4">
          <button class="btn btn-ghost flex-1 py-2 font-semibold" @click="editPause">Prolonger</button>
          <button class="btn btn-ghost flex-1 py-2 font-semibold text-alert" :disabled="pauseBusy" @click="stopPause">Abandonner</button>
        </div>
      </template>
      <form v-if="pauseEdit" class="space-y-3 border-t border-white/5 p-5" @submit.prevent="savePause">
        <div v-if="presets.length" class="flex flex-wrap gap-2">
          <button
            v-for="n in presets" :key="n" type="button"
            class="rounded-full border px-3 py-1 text-sm font-semibold"
            :class="pauseDays === n ? 'border-sobre bg-sobre/15 text-sobre' : 'border-white/10 text-muted hover:text-ink'"
            @click="setPauseDays(n)"
          >
            {{ n }} jours
          </button>
        </div>
        <label class="flex items-center gap-3">
          <span class="w-28 text-sm font-semibold text-muted">{{ pause ? 'Durée totale' : 'Nombre de jours' }}</span>
          <input
            type="number" inputmode="numeric" :min="pause ? pause.total + 1 : 1" max="366"
            :value="pauseDays" class="field min-w-0 flex-1 px-3 py-2"
            @input="setPauseDays(Number($event.target.value))"
          />
        </label>
        <label class="flex items-center gap-3">
          <span class="w-28 text-sm font-semibold text-muted">Jusqu’au (inclus)</span>
          <input
            type="date" :min="pause ? addDays(me.pause_until, 1) : today()" :max="addDays(pauseBase, 365)"
            :value="pauseUntil" class="field min-w-0 flex-1 px-3 py-2"
            @input="setPauseUntil($event.target.value)"
          />
        </label>
        <label v-if="!pause" class="flex cursor-pointer items-center gap-3 text-sm">
          <input v-model="pausePrivate" type="checkbox" class="h-5 w-5 shrink-0 accent-[#8fb860]" />
          <span><Icon name="lock" /> Garder ma pause pour moi <span class="text-muted">· ni annonce, ni pastille, les titres restent possibles</span></span>
        </label>
        <p class="text-sm text-muted">
          <template v-if="pause">Depuis le {{ prettyDate(me.pause_from) }} : tu peux seulement la prolonger.</template>
          <template v-else>À partir de ce soir.</template>
        </p>
        <div class="flex gap-3">
          <button type="button" class="btn btn-ghost flex-1 py-2 font-semibold" @click="pauseEdit = false">Annuler</button>
          <button :disabled="!pauseValid || pauseBusy" class="btn flex-1 bg-sobre py-2 font-bold text-paper disabled:opacity-30">
            {{ pause ? 'Prolonger' : 'Au vert !' }}
          </button>
        </div>
      </form>
    </section>

    <section class="box">
      <label class="flex cursor-pointer items-start gap-4 p-5">
        <span class="min-w-0 flex-1">
          <span class="block font-bold"><Icon name="lock" /> Profil privé</span>
          <span class="mt-1 block text-sm text-muted">
            Seuls tes bandes et tes abonnés voient tes consos, tes stats et tes badges. Pour te suivre, les autres
            t'envoient une demande que tu acceptes ou non. Ton pseudo et ta photo restent visibles.
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          class="mt-1 h-5 w-5 shrink-0 accent-[#d4bc35]"
          :checked="me.private"
          :disabled="privBusy"
          @change="setPrivate($event.target.checked)"
        />
      </label>
      <div v-if="requests.length" class="border-t border-white/5 px-5 py-4">
        <div class="mb-2 text-sm font-semibold">Demandes d'abonnement · {{ requests.length }}</div>
        <ul class="space-y-2">
          <li v-for="u in requests" :key="u.id" class="flex items-center gap-3">
            <Avatar :user="u" :size="32" class="rounded-full" />
            <span class="min-w-0 flex-1 truncate font-semibold">{{ u.name }}</span>
            <button class="btn btn-hi px-3 py-1 text-sm font-bold" @click="answer(u, true)">Accepter</button>
            <button class="btn btn-ghost px-3 py-1 text-sm font-semibold" @click="answer(u, false)">Refuser</button>
          </li>
        </ul>
      </div>
    </section>

    <form class="box" @submit.prevent="savePin">
      <div class="px-5 pt-4 font-bold">Changer de PIN <span class="text-sm font-normal text-muted">· le nouveau : 6 à 8 chiffres</span></div>
      <div class="space-y-3 p-5">
        <label v-for="f in [{ k: 'current', l: 'PIN actuel', ac: 'current-password' }, { k: 'next', l: 'Nouveau PIN', ac: 'new-password' }, { k: 'confirm', l: 'Confirme', ac: 'new-password' }]" :key="f.k" class="flex items-center gap-3">
          <span class="w-28 text-sm font-semibold text-muted">{{ f.l }}</span>
          <input
            v-model="pin[f.k]"
            v-digits
            type="password" inputmode="numeric" maxlength="8" :autocomplete="f.ac"
            class="field min-w-0 flex-1 px-3 py-2 font-mono text-lg tracking-[.4em]"
          />
        </label>
        <button
          :disabled="!pin.current || pin.next.length < 6"
          class="btn btn-hi w-full py-2 font-bold disabled:opacity-30"
        >
          Changer le PIN
        </button>
      </div>
      <p v-if="pinMsg.ok" class="px-5 pb-4 text-sm font-semibold text-hi">{{ pinMsg.ok }} <Icon name="check" /></p>
      <p v-if="pinMsg.err" class="bg-alert px-5 py-2.5 text-sm font-semibold text-white">{{ pinMsg.err }}</p>
    </form>

    <form class="box" @submit.prevent="deleteAccount">
      <div class="px-5 pt-4 font-bold text-alert">Supprimer mon compte</div>
      <div class="flex items-center gap-3 p-5">
        <input
          v-model="delPin"
          v-digits
          type="password" inputmode="numeric" maxlength="8" autocomplete="current-password"
          placeholder="PIN" aria-label="Ton PIN pour confirmer"
          class="field min-w-0 flex-1 px-3 py-2 font-mono text-lg tracking-[.4em]"
        />
        <button :disabled="delPin.length < 4" class="btn shrink-0 bg-alert px-4 py-2 font-bold text-white disabled:opacity-30">Supprimer</button>
      </div>
      <p v-if="delMsg" class="bg-alert px-5 py-2.5 text-sm font-semibold text-white">{{ delMsg }}</p>
    </form>

  </div>
</template>
