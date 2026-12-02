# Site CartZ : guide de mise en ligne

Ce dossier contient le site complet : page d'accueil avec calcul du prix, paiement en ligne, page de confirmation, chat privé et une page `/admin` pour voir les demandes payées.

**Comment ça marche**
1. Le client entre son adresse de départ et d'arrivée.
2. Le serveur demande la distance de route à **Mapbox** et calcule : `kilomètres × 1,9 €`.
3. Le client choisit la date, indique son véhicule et paie via **Stripe**.
4. Dès que Stripe confirme le paiement, la demande est enregistrée : elle apparaît sur `/admin`. Sans paiement, rien n'est enregistré.
5. Le **chat privé** (Crisp) relie chaque client à vous, en conversation privée.

Le prix est calculé et signé par le serveur : le client ne peut pas le modifier depuis son navigateur.

---

## 1. Créer les comptes (tous gratuits à l'ouverture)

| Service | Sert à | À récupérer |
|---|---|---|
| **Mapbox** (mapbox.com) | adresses et distance | un jeton d'accès (« Access token », commence par `pk.`) |
| **Stripe** (stripe.com) | paiement | clé secrète `sk_test_…` (test) puis `sk_live_…` (réel) |
| **Crisp** (crisp.chat) | chat privé | l'identifiant du site (« Website ID ») |

- **Mapbox** : le jeton doit avoir les accès Geocoding et Directions, et **sans restriction d'URL** (le serveur l'utilise). Un quota gratuit mensuel existe ; vérifiez-le sur mapbox.com/pricing et surveillez votre usage. Une carte bancaire peut être demandée à l'inscription.
- **Stripe** : commencez en **mode test** (aucun vrai paiement). Pour passer en réel, Stripe vérifie l'identité de CartZ et demande un compte bancaire. Stripe prélève une commission sur chaque paiement.
- **Crisp** : l'offre gratuite suffit pour démarrer. Installez l'application Crisp sur votre téléphone pour répondre aux clients.

## 2. Configurer

1. Copiez `.env.example` en `.env`.
2. Remplissez : `MAPBOX_TOKEN`, `STRIPE_SECRET_KEY`, `CRISP_WEBSITE_ID`, `ADMIN_PASSWORD` (choisissez-en un long), `QUOTE_SECRET` (une longue suite de caractères au hasard) et `BASE_URL` (l'adresse du site).
3. Le tarif se règle avec `PRICE_PER_KM` (1.9 par défaut). Mettez `GEOCODE_COUNTRY=fr` pour limiter les recherches d'adresses à la France.

Ne publiez jamais le fichier `.env` et ne partagez jamais vos clés (ni ici, ni par message).

## 3. Tester sur votre ordinateur

1. Installez **Node.js** (version 18 ou plus) : nodejs.org
2. Dans ce dossier : `node server.js`
3. Ouvrez http://localhost:3000
4. Pour recevoir la confirmation Stripe en local, installez la « Stripe CLI » puis lancez
   `stripe listen --forward-to localhost:3000/api/stripe-webhook`
   Elle affiche un secret `whsec_…` : mettez-le dans `STRIPE_WEBHOOK_SECRET`.
5. Payez avec la carte de test `4242 4242 4242 4242` (date future, code au choix) : la demande doit apparaître sur http://localhost:3000/admin

## 4. Mettre en ligne

Le site est un petit serveur Node.js, sans dépendance : il se déploie sur la plupart des hébergeurs (Render, Railway, Fly.io, un VPS…).

1. Envoyez ce dossier sur l'hébergeur, commande de démarrage : `node server.js`.
2. Renseignez les mêmes variables que dans `.env` dans l'interface de l'hébergeur, avec `BASE_URL=https://votre-domaine` et `TRUST_PROXY=1`.
3. Dans Stripe (Développeurs > Webhooks), ajoutez l'adresse `https://votre-domaine/api/stripe-webhook`, événements `checkout.session.completed` et `checkout.session.async_payment_succeeded`. Copiez le secret `whsec_…` dans `STRIPE_WEBHOOK_SECRET`.
4. **Disque persistant** : les demandes sont gardées dans le dossier `data/`. Sur beaucoup d'hébergeurs gratuits, ce dossier est effacé à chaque redémarrage. Activez un disque persistant et mettez `DATA_DIR` dessus. Stripe garde de toute façon une copie de chaque paiement.
5. Passez Stripe en mode réel : remplacez `sk_test_…` par `sk_live_…` et refaites le webhook en mode réel.

## 5. À compléter avant d'ouvrir au public

- **`public/legal.html`** : mentions légales et CGV, avec les éléments entre crochets (capital, siège, RCS, hébergeur, droit de rétractation, assurance, données personnelles). Une SAS qui vend en ligne en France doit afficher ces informations. Faites-les valider par votre comptable ou un juriste.
- **Assurance** : vérifiez que votre assurance couvre le véhicule du client pendant le convoyage.
- **TVA** : précisez dans les CGV si le prix est HT ou TTC.

## Ce qui est volontairement simple

- Le prix est `distance × 1,9` : il ne contient ni minimum ni supplément. Vous pouvez fixer un prix minimum avec `MIN_PRICE_EUR`.
- La distance est celle de la route en voiture. Elle ne compte pas le retour du conducteur : c'est à vous de voir si le tarif couvre vos coûts réels (carburant, péages, retour).
- Les demandes ne sont pas notifiées par e-mail : consultez `/admin`, ou ajoutez les notifications dans Stripe (Paramètres > E-mails).
