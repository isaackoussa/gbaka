// Stocke et restitue les données de suivi GBAKA, pour qu'elles soient
// synchronisées entre tous les appareils utilisant ce site.
//
// Protections :
// - Code secret : chaque requête doit envoyer l'en-tête `x-gbaka-code`, égal à
//   la variable d'environnement GBAKA_CODE.
// - Sauvegardes : avant d'écraser les données, une copie datée est gardée
//   (au plus une par heure, les MAX_SAUVEGARDES plus récentes).
// - Modifications simultanées : chaque version porte un numéro (`rev`). Une
//   sauvegarde envoyée avec un numéro périmé est refusée (409) au lieu
//   d'écraser ce qu'un autre appareil vient d'enregistrer.

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');

const CLE_DONNEES = 'gbaka-data';
const PREFIXE_SAUVEGARDE = 'sauvegardes/';
const MAX_SAUVEGARDES = 60;
const INTERVALLE_SAUVEGARDE_MS = 60 * 60 * 1000; // 1 heure

function reponse(statusCode, body){
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body)
  };
}

function codeValide(recu, attendu){
  // Comparaison à temps constant (on compare des empreintes de même longueur)
  const a = crypto.createHash('sha256').update(String(recu || '')).digest();
  const b = crypto.createHash('sha256').update(String(attendu)).digest();
  return crypto.timingSafeEqual(a, b);
}

function donneesValides(value){
  if(typeof value !== 'string' || value.length > 5_000_000) return false;
  try{
    const d = JSON.parse(value);
    return !!d && typeof d === 'object' && !!d.months && typeof d.months === 'object';
  } catch(e){ return false; }
}

async function lireActuel(store){
  const res = await store.getWithMetadata(CLE_DONNEES, { consistency: 'strong' });
  if(!res) return { value: null, rev: 0 };
  return { value: res.data, rev: Number(res.metadata && res.metadata.rev) || 0 };
}

async function listerSauvegardes(store){
  const { blobs } = await store.list({ prefix: PREFIXE_SAUVEGARDE });
  // Les clés contiennent une date ISO : l'ordre alphabétique est chronologique
  return blobs.map(b => b.key).sort().reverse();
}

function dateDeCle(cle){
  return cle.slice(PREFIXE_SAUVEGARDE.length);
}

// Garde une copie des données actuelles avant de les remplacer.
// `forcer` : copie même si la dernière date de moins d'une heure (avant une restauration).
async function sauvegarder(store, valeurActuelle, forcer){
  if(!valeurActuelle) return;
  const cles = await listerSauvegardes(store);
  const derniere = cles[0] ? Date.parse(dateDeCle(cles[0])) : 0;
  if(!forcer && Date.now() - derniere < INTERVALLE_SAUVEGARDE_MS) return;

  await store.set(PREFIXE_SAUVEGARDE + new Date().toISOString(), valeurActuelle);
  // La nouvelle copie + les (MAX_SAUVEGARDES - 1) plus récentes sont gardées
  const aSupprimer = cles.slice(MAX_SAUVEGARDES - 1);
  await Promise.all(aSupprimer.map(cle => store.delete(cle)));
}

async function ecrire(store, actuel, nouvelleValeur){
  const rev = actuel.rev + 1;
  await store.set(CLE_DONNEES, nouvelleValeur, { metadata: { rev } });
  return rev;
}

exports.handler = async (event) => {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const codeAttendu = process.env.GBAKA_CODE;

  if (!siteID || !token) {
    return reponse(500, { error: "NETLIFY_SITE_ID ou NETLIFY_AUTH_TOKEN manquant dans les variables d'environnement." });
  }
  if (!codeAttendu) {
    return reponse(500, { error: "GBAKA_CODE manquant : ajoutez le code secret dans les variables d'environnement Netlify, puis redéployez." });
  }

  const headers = event.headers || {};
  if (!codeValide(headers['x-gbaka-code'], codeAttendu)) {
    return reponse(401, { error: 'Code incorrect' });
  }

  const store = getStore({ name: 'gbaka-donnees', siteID, token, consistency: 'strong' });
  const params = event.queryStringParameters || {};

  try {
    if (event.httpMethod === 'GET') {
      if (params.sauvegardes) {
        const cles = await listerSauvegardes(store);
        return reponse(200, { sauvegardes: cles.map(cle => ({ cle, date: dateDeCle(cle) })) });
      }
      const actuel = await lireActuel(store);
      return reponse(200, { value: actuel.value, rev: actuel.rev });
    }

    if (event.httpMethod === 'POST') {
      let payload;
      try {
        payload = JSON.parse(event.body || '{}');
      } catch (e) {
        return reponse(400, { error: 'Corps de requête invalide' });
      }

      const actuel = await lireActuel(store);
      if (Number(payload.rev) !== actuel.rev) {
        return reponse(409, { error: 'Données modifiées sur un autre appareil', value: actuel.value, rev: actuel.rev });
      }

      // Restauration d'une sauvegarde
      if (payload.restaurer) {
        const cle = String(payload.restaurer);
        if (!cle.startsWith(PREFIXE_SAUVEGARDE)) return reponse(400, { error: 'Sauvegarde inconnue' });
        const contenu = await store.get(cle, { consistency: 'strong' });
        if (!donneesValides(contenu)) return reponse(404, { error: 'Sauvegarde introuvable' });
        await sauvegarder(store, actuel.value, true);
        const rev = await ecrire(store, actuel, contenu);
        return reponse(200, { ok: true, rev, value: contenu });
      }

      if (!donneesValides(payload.value)) {
        return reponse(400, { error: 'Données invalides' });
      }
      await sauvegarder(store, actuel.value, false);
      const rev = await ecrire(store, actuel, payload.value);
      return reponse(200, { ok: true, rev });
    }

    return reponse(405, { error: 'Méthode non autorisée' });
  } catch (e) {
    return reponse(500, { error: String(e) });
  }
};
