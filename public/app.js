(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const eur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
  const nombre = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

  async function api(path, options) {
    const res = await fetch(path, options);
    let data = {};
    try {
      data = await res.json();
    } catch (_) {
      /* réponse sans JSON */
    }
    if (!res.ok) throw new Error(data.error || 'Une erreur est survenue. Réessayez.');
    return data;
  }

  let config = { crispWebsiteId: '', pricePerKm: 1.9 };

  // --- Chat privé (Crisp) : notre bouton ouvre la conversation ---
  function loadCrisp(websiteId) {
    window.$crisp = window.$crisp || [];
    window.CRISP_WEBSITE_ID = websiteId;
    const script = document.createElement('script');
    script.src = 'https://client.crisp.chat/l.js';
    script.async = true;
    document.head.appendChild(script);
    // On masque la bulle par défaut : seul notre bouton ouvre le chat.
    window.$crisp.push(['do', 'chat:hide']);
    window.$crisp.push(['on', 'chat:closed', () => window.$crisp.push(['do', 'chat:hide'])]);
  }

  function openChat() {
    if (!config.crispWebsiteId || !window.$crisp) {
      $$('[data-chat-note]').forEach((el) => {
        el.hidden = false;
      });
      return;
    }
    window.$crisp.push(['do', 'chat:show']);
    window.$crisp.push(['do', 'chat:open']);
  }

  function initChat() {
    $$('[data-chat]').forEach((button) => button.addEventListener('click', openChat));
  }

  // --- Calcul du prix et paiement ---
  function initQuote() {
    const quoteForm = $('#quote-form');
    if (!quoteForm) return;
    const orderForm = $('#order-form');
    const errorBox = $('#quote-error');
    const result = $('#quote-result');
    const quoteBtn = $('#quote-btn');
    const payBtn = $('#pay-btn');
    const dateInput = $('#date');
    let token = null;

    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    dateInput.min = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

    const orderError = $('#order-error');
    const showError = (message) => {
      errorBox.textContent = message;
      errorBox.hidden = !message;
    };
    const showOrderError = (message) => {
      orderError.textContent = message;
      orderError.hidden = !message;
    };
    const reset = () => {
      token = null;
      result.hidden = true;
      showOrderError('');
    };
    dateInput.addEventListener('input', () => showOrderError(''));
    $('#vehicule').addEventListener('input', () => showOrderError(''));
    $('#depart').addEventListener('input', reset);
    $('#arrivee').addEventListener('input', reset);

    quoteForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      showError('');
      reset();
      const depart = $('#depart').value.trim();
      const arrivee = $('#arrivee').value.trim();
      if (depart.length < 3 || arrivee.length < 3) {
        showError("Indiquez une adresse de départ et une adresse d'arrivée.");
        return;
      }
      quoteBtn.disabled = true;
      quoteBtn.textContent = 'Calcul en cours…';
      try {
        const quote = await api('/api/quote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ depart, arrivee }),
        });
        token = quote.token;
        $('#r-depart').textContent = quote.depart;
        $('#r-arrivee').textContent = quote.arrivee;
        $('#r-km').textContent = `${nombre.format(quote.km)} km`;
        $('#r-price').textContent = eur.format(quote.priceCents / 100);
        result.hidden = false;
        result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (err) {
        showError(err.message);
      } finally {
        quoteBtn.disabled = false;
        quoteBtn.textContent = 'Calculer le prix';
      }
    });

    orderForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      showError('');
      showOrderError('');
      if (!token) {
        showOrderError("Calculez d'abord le prix.");
        return;
      }
      const date = dateInput.value;
      const vehicule = $('#vehicule').value.trim();
      if (!date) {
        showOrderError('Choisissez la date souhaitée.');
        return;
      }
      if (vehicule.length < 2) {
        showOrderError('Indiquez la marque et le modèle du véhicule.');
        return;
      }
      payBtn.disabled = true;
      payBtn.textContent = 'Redirection vers le paiement…';
      try {
        const { url } = await api('/api/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, date, vehicule }),
        });
        window.location.assign(url);
      } catch (err) {
        showOrderError(err.message);
        payBtn.disabled = false;
        payBtn.textContent = 'Payer et confirmer ma demande';
      }
    });
  }

  // --- Page « Merci » : on vérifie le paiement auprès du serveur ---
  async function initThanks() {
    const box = $('#thanks');
    if (!box) return;
    const title = $('#thanks-title');
    const text = $('#thanks-text');
    const details = $('#thanks-details');
    const id = new URLSearchParams(window.location.search).get('session_id');
    if (!id) {
      title.textContent = 'Commande introuvable';
      text.textContent = "Nous n'avons pas trouvé votre commande. Retournez à l'accueil.";
      return;
    }
    try {
      const s = await api(`/api/session?id=${encodeURIComponent(id)}`);
      if (s.paid) {
        title.textContent = 'Merci, votre demande est confirmée';
        text.textContent = 'Votre paiement a bien été reçu. Vous pouvez échanger avec notre équipe par le chat privé.';
        $('#t-depart').textContent = s.depart;
        $('#t-arrivee').textContent = s.arrivee;
        $('#t-date').textContent = s.date;
        $('#t-montant').textContent = eur.format((s.amountCents || 0) / 100);
        details.hidden = false;
      } else {
        title.textContent = 'Paiement en attente';
        text.textContent = "Nous n'avons pas encore reçu votre paiement. Votre demande sera confirmée dès sa réception.";
      }
    } catch (err) {
      title.textContent = 'Vérification impossible';
      text.textContent = err.message;
    }
  }

  initChat();
  initQuote();
  initThanks();

  api('/api/config')
    .then((c) => {
      config = c;
      $$('[data-ppk]').forEach((el) => {
        el.textContent = nombre.format(config.pricePerKm);
      });
      if (config.crispWebsiteId) loadCrisp(config.crispWebsiteId);
    })
    .catch(() => {
      /* valeurs par défaut */
    });
})();
