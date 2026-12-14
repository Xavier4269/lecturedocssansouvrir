// Lectio — visionneuse : aperçu au survol, défilement à la molette, clavier, recherche instantanée, import.
// Aucune donnée n'est insérée comme HTML : le texte des documents est toujours placé via textContent.
(function () {
  'use strict';

  const body = document.body;
  const $ = (id) => document.getElementById(id);
  const list = $('doc-list');
  const listWrap = $('doc-list-wrap');
  const preview = $('preview');
  if (!list || !preview) return;

  const LINE_SEP = String.fromCharCode(0x2028);
  const scroller = $('pv-scroll');
  const sheet = $('pv-sheet');
  const figure = $('pv-image');
  const titleEl = $('pv-title');
  const metaEl = $('pv-meta');
  const notice = $('pv-notice');
  const bar = $('pv-bar');
  const pos = $('pv-pos');
  const hits = $('pv-hits');
  const q = $('q');
  const csrf = body.getAttribute('data-csrf') || '';
  const canWrite = body.getAttribute('data-can-write') === '1';
  const maxUpload = Number(body.getAttribute('data-max-upload')) || 0;
  const hasPreviewPane = Boolean(sheet && scroller);
  const catKey = body.getAttribute('data-cat') || '';
  // Même seuil que la feuille de style : en dessous, liste et document s'affichent l'un après l'autre
  const mq = window.matchMedia('(max-width: 900px)');
  const isMobile = () => mq.matches;
  const titleSuffix = document.title.includes(' · ') ? document.title.slice(document.title.lastIndexOf(' · ')) : '';

  // ---------------------------------------------------------------------------
  // Préférences (navigateur uniquement)
  // ---------------------------------------------------------------------------
  const pref = {
    get(k, d) { try { const v = localStorage.getItem('lectio.' + k); return v === null ? d : v; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('lectio.' + k, String(v)); } catch (_) { /* navigation privée */ } },
  };

  let current = Number(preview.dataset.doc) || 0;
  let view = preview.dataset.view === 'image' ? 'image' : 'text';
  let locked = false;
  let wheelToPreview = pref.get('wheel', '1') === '1';
  let fontSize = Math.min(26, Math.max(13, Number(pref.get('font', '17')) || 17));
  let hoverTimer = 0;
  let renderToken = 0;
  let userScrolled = false;

  const cache = new Map();          // id -> texte (40 derniers documents)
  const loading = new Map();        // id -> { promise, ctrl }
  const scrollMemory = new Map();   // id -> position de lecture

  const items = () => Array.from(list.querySelectorAll('.doc-item'));
  const itemById = (id) => list.querySelector('.doc-item[data-id="' + Number(id) + '"]');

  function urlFor(id, v) {
    const u = new URLSearchParams();
    const term = q && q.value.trim();
    if (term) u.set('q', term);
    const tri = document.querySelector('select[name="tri"]');
    if (tri && tri.value !== 'recent') u.set('tri', tri.value);
    if (catKey) u.set('cat', catKey);
    if (id) u.set('doc', String(id));
    if ((v || view) === 'image') u.set('vue', 'image');
    return '/?' + u.toString();
  }

  // Défilement provoqué par l'utilisateur (et non par un changement de contenu)
  const markUser = () => { userScrolled = true; };

  // ---------------------------------------------------------------------------
  // Chargement du texte (mémoire cache, annulation des requêtes devenues inutiles)
  // ---------------------------------------------------------------------------
  function remember(id, text) {
    cache.delete(id);
    cache.set(id, text);
    while (cache.size > 40) cache.delete(cache.keys().next().value);
  }

  function loadText(id) {
    if (cache.has(id)) return Promise.resolve(cache.get(id));
    const existing = loading.get(id);
    if (existing) return existing.promise;
    const ctrl = new AbortController();
    const promise = fetch('/documents/' + id + '/texte', {
      credentials: 'same-origin',
      headers: { Accept: 'text/plain, application/json' },
      signal: ctrl.signal,
    }).then((res) => {
      if (res.status === 401) {
        window.location.href = '/connexion?next=' + encodeURIComponent(window.location.pathname + window.location.search);
        throw new Error('Session expirée.');
      }
      if (!res.ok) {
        return res.json().catch(() => ({})).then((j) => {
          throw new Error(j.error || 'Impossible de charger le texte (erreur ' + res.status + ').');
        });
      }
      return res.text();
    }).then((text) => {
      remember(id, text);
      return text;
    }).finally(() => loading.delete(id));
    loading.set(id, { promise, ctrl });
    return promise;
  }

  function abortOthers(id) {
    loading.forEach((l, key) => { if (key !== id) l.ctrl.abort(); });
  }

  // ---------------------------------------------------------------------------
  // Rendu (mêmes règles que le serveur : \n paragraphe, U+2028 saut de ligne, \f saut de page)
  // ---------------------------------------------------------------------------
  // Mise en forme : U+E000/E001 gras, U+E002/E003 italique (caractères à usage privé)
  const B_ON = String.fromCharCode(0xe000);
  const B_OFF = String.fromCharCode(0xe001);
  const I_ON = String.fromCharCode(0xe002);
  const I_OFF = String.fromCharCode(0xe003);
  const MARKS = new RegExp('[' + B_ON + B_OFF + I_ON + I_OFF + ']', 'g');
  const looksLikeTitle = (marked) => {
    const p = marked.replace(MARKS, '');
    return p.length > 0 && p.length <= 100 && !/[.;:,]$/.test(p);
  };

  /** Remplit un paragraphe : texte via textContent, gras / italique via <strong> / <em>. */
  function fillParagraph(el, marked) {
    let bold = false;
    let italic = false;
    let buf = '';
    const flush = () => {
      if (!buf) return;
      let node = document.createTextNode(buf);
      if (italic) { const em = document.createElement('em'); em.appendChild(node); node = em; }
      if (bold) { const st = document.createElement('strong'); st.appendChild(node); node = st; }
      el.appendChild(node);
      buf = '';
    };
    for (const ch of marked.split(LINE_SEP).join('\n')) {
      if (ch === B_ON || ch === B_OFF || ch === I_ON || ch === I_OFF) {
        flush();
        if (ch === B_ON) bold = true;
        else if (ch === B_OFF) bold = false;
        else if (ch === I_ON) italic = true;
        else italic = false;
      } else {
        buf += ch;
      }
    }
    flush();
  }

  function emptyMessage(text) {
    const p = document.createElement('p');
    p.className = 'sheet-empty';
    p.textContent = text;
    return p;
  }

  function render(id, text) {
    const token = ++renderToken;
    sheet.classList.remove('loading');
    sheet.textContent = '';
    sheet.dataset.rendered = String(id);
    hits.textContent = '';
    userScrolled = false;
    if (!text) {
      sheet.appendChild(emptyMessage('Ce document ne contient pas de texte (images, formes ou tableaux uniquement). Consultez l’onglet « Première page ».'));
      scroller.scrollTop = 0;
      progress();
      return;
    }
    const blocks = [];
    text.split('\f').forEach((page, i) => {
      if (i) blocks.push(null);
      page.split('\n').forEach((p) => blocks.push(p));
    });
    let i = 0;
    const step = () => {
      if (token !== renderToken) return;
      const frag = document.createDocumentFragment();
      const end = Math.min(blocks.length, i + 600);
      for (; i < end; i++) {
        const b = blocks[i];
        if (b === null) {
          const hr = document.createElement('hr');
          hr.className = 'page-break';
          frag.appendChild(hr);
          continue;
        }
        const p = document.createElement('p');
        if (i === 0 && looksLikeTitle(b)) p.className = 'title';
        fillParagraph(p, b);
        frag.appendChild(p);
      }
      sheet.appendChild(frag);
      if (i < blocks.length) {
        if (i === 600) restoreScroll(id);
        requestAnimationFrame(step);
      } else {
        finish(id);
      }
    };
    step();
  }

  function finish(id) {
    const n = highlight();
    if (!userScrolled) {
      if (scrollMemory.has(id)) scroller.scrollTop = scrollMemory.get(id);
      else if (n) { const m = sheet.querySelector('mark'); if (m) m.scrollIntoView({ block: 'center' }); }
      else scroller.scrollTop = 0;
    }
    progress();
  }

  function restoreScroll(id) {
    scroller.scrollTop = scrollMemory.get(id) || 0;
  }

  // Surlignage des termes recherchés (insensible à la casse et aux accents)
  const ACCENTS = { a: 'aàâäáã', c: 'cç', e: 'eéèêë', i: 'iîïíì', o: 'oôöóòõ', u: 'uùûüú', y: 'yÿý', n: 'nñ', oe: 'œ' };
  function termPattern(term) {
    return Array.from(term.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()).map((ch) => {
      if (ACCENTS[ch]) return '[' + ACCENTS[ch] + ACCENTS[ch].toUpperCase() + ']';
      return ch.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
    }).join('');
  }

  function highlight() {
    const raw = q ? q.value.trim() : '';
    if (!raw || sheet.textContent.length > 600000) return 0;
    const terms = raw.replace(/["()]/g, ' ').split(/\s+/).filter((t) => t.length >= 2 && !/^(or|ou|et|and)$/i.test(t) && !t.startsWith('-'));
    if (!terms.length) return 0;
    let re;
    try { re = new RegExp(terms.map(termPattern).join('|'), 'giu'); } catch (_) { return 0; }
    const walker = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let count = 0;
    for (const node of nodes) {
      if (count >= 2000) break;
      const s = node.nodeValue;
      re.lastIndex = 0;
      let m;
      let last = 0;
      let frag = null;
      while ((m = re.exec(s)) && count < 2000) {
        if (!m[0]) { re.lastIndex++; continue; }
        frag = frag || document.createDocumentFragment();
        frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        const mark = document.createElement('mark');
        mark.textContent = m[0];
        frag.appendChild(mark);
        last = m.index + m[0].length;
        count++;
      }
      if (frag) {
        frag.appendChild(document.createTextNode(s.slice(last)));
        node.parentNode.replaceChild(frag, node);
      }
    }
    hits.textContent = count ? count + (count >= 2000 ? '+' : '') + ' occurrence' + (count > 1 ? 's' : '') : '';
    return count;
  }

  // ---------------------------------------------------------------------------
  // Affichage d'un document
  // ---------------------------------------------------------------------------
  function flashBox(kind, text) {
    const box = document.createElement('div');
    box.className = 'flash flash-' + kind;
    const span = document.createElement('span');
    span.textContent = text;
    box.appendChild(span);
    return box;
  }

  function setNotice(a) {
    notice.textContent = '';
    const s = a.dataset.status;
    if (s === 'error') {
      notice.appendChild(flashBox('error', (a.dataset.error || 'Analyse impossible.') + (canWrite ? ' — Menu « … » : relancer l’analyse ou supprimer.' : '')));
    } else if (s === 'pending' || s === 'processing') {
      notice.appendChild(flashBox('info', s === 'pending' ? 'Fichier en cours d’envoi…' : 'Analyse en cours… Rechargez la page dans quelques secondes.'));
    } else {
      const msgs = [];
      if (a.dataset.truncated === '1') msgs.push('Document très long : seul le début du texte est affiché. Téléchargez l’original pour la version complète.');
      if (a.dataset.outdated === '1' && canWrite) msgs.push('Analysé avec une version antérieure de Lectio : relancez l’analyse (menu « … ») pour un meilleur rendu.');
      (a.dataset.warnings || '').split('\n').filter((w) => w && !/^Texte tronqué/.test(w)).forEach((w) => msgs.push(w));
      if (msgs.length) notice.appendChild(flashBox('info', msgs.join(' ')));
    }
  }

  function updateChrome(a, id) {
    titleEl.textContent = a.dataset.title;
    metaEl.textContent = a.dataset.meta;
    document.title = a.dataset.title + titleSuffix;
    preview.dataset.doc = String(id);
    const dl = $('pv-download');
    if (dl) dl.href = '/documents/' + id + '/telecharger';
    preview.querySelectorAll('form[data-doc-action]').forEach((f) => { f.action = '/documents/' + id + '/' + f.dataset.docAction; });
    const rename = $('pv-rename');
    if (rename) rename.value = a.dataset.title;
    const catSelect = $('pv-category');
    if (catSelect) catSelect.value = a.dataset.category || '';
    const menu = $('pv-menu');
    if (menu) menu.removeAttribute('open');
    setReadButton(a);
    preview.querySelectorAll('[data-view-btn]').forEach((tab) => {
      const v = tab.dataset.viewBtn;
      tab.href = urlFor(id, v);
      tab.classList.toggle('on', v === view);
    });
  }

  // ---------------------------------------------------------------------------
  // « Marquer comme lu » (statut propre à chaque utilisateur, enregistré sur le serveur)
  // ---------------------------------------------------------------------------
  const readForm = $('read-form');
  const readBtn = $('read-btn');
  const unreadCount = $('unread-count');

  function setReadButton(a) {
    if (!readForm || !readBtn) return;
    const isRead = a.dataset.read === '1';
    readForm.action = '/documents/' + a.dataset.id + '/lu';
    readForm.elements.lu.value = isRead ? '0' : '1';
    readBtn.classList.toggle('is-on', isRead);
    readBtn.setAttribute('aria-pressed', isRead ? 'true' : 'false');
    readBtn.lastElementChild.textContent = isRead ? 'Lu' : 'Marquer comme lu';
    readBtn.title = isRead ? 'Lu — cliquez pour marquer comme non lu (touche L)' : 'Marquer comme lu (touche L)';
  }

  function refreshUnreadCount() {
    if (!unreadCount) return;
    const n = items().filter((x) => x.dataset.read !== '1').length;
    unreadCount.textContent = String(n);
    const label = unreadCount.nextSibling;
    if (label && label.nodeType === 3) label.nodeValue = ' non lu' + (n > 1 ? 's' : '');
  }

  function toggleRead() {
    const a = itemById(current);
    if (!a || !readForm) return;
    const next = a.dataset.read === '1' ? '0' : '1';
    a.dataset.read = next; // mise à jour immédiate, annulée si le serveur refuse
    a.classList.toggle('is-read', next === '1');
    a.classList.toggle('unread', next !== '1');
    setReadButton(a);
    refreshUnreadCount();
    api('POST', '/documents/' + a.dataset.id + '/lu', { lu: next }).catch((err) => {
      a.dataset.read = next === '1' ? '0' : '1';
      a.classList.toggle('is-read', next !== '1');
      a.classList.toggle('unread', next === '1');
      if (Number(a.dataset.id) === current) setReadButton(a);
      refreshUnreadCount();
      notice.textContent = '';
      notice.appendChild(flashBox('error', err.message || 'Statut de lecture non enregistré.'));
    });
  }

  if (readForm) {
    readForm.addEventListener('submit', (e) => { e.preventDefault(); toggleRead(); });
  }

  // Classement : enregistré sans recharger la page, puis liste rafraîchie (filtre et recherche conservés)
  const catSelect = $('pv-category');
  if (catSelect) {
    catSelect.addEventListener('change', (e) => {
      e.stopPropagation(); // pas d'envoi classique du formulaire (app.js)
      const id = current;
      const a = itemById(id);
      const previous = a ? a.dataset.category || '' : '';
      api('POST', '/documents/' + id + '/categorie', { category_id: catSelect.value })
        .then(() => { if (a) a.dataset.category = catSelect.value; search(); })
        .catch((err) => {
          catSelect.value = previous;
          notice.textContent = '';
          notice.appendChild(flashBox('error', err.message || 'Classement non enregistré.'));
        });
    });
  }

  /** Recalcule le surlignage du document affiché (après une nouvelle recherche). */
  function rehighlight() {
    if (!hasPreviewPane || sheet.hidden || sheet.dataset.rendered !== String(current)) return;
    sheet.querySelectorAll('mark').forEach((m) => m.replaceWith(m.textContent));
    sheet.normalize();
    hits.textContent = '';
    if (highlight()) {
      const m = sheet.querySelector('mark');
      if (m) m.scrollIntoView({ block: 'center' });
    }
  }

  function show(a) {
    const id = Number(a.dataset.id);
    setNotice(a);
    if (a.dataset.status !== 'ready') {
      sheet.hidden = true;
      figure.hidden = true;
      hits.textContent = '';
      progress();
      return;
    }
    if (view === 'image') return showImage(a, id);
    figure.hidden = true;
    sheet.hidden = false;
    if (cache.has(id)) return render(id, cache.get(id));
    sheet.classList.add('loading');
    abortOthers(id);
    loadText(id).then((text) => {
      if (current === id && view === 'text') render(id, text);
    }).catch((err) => {
      if (current !== id || err.name === 'AbortError') return;
      sheet.classList.remove('loading');
      sheet.textContent = '';
      sheet.appendChild(emptyMessage(err.message));
    });
  }

  function showImage(a, id) {
    sheet.hidden = true;
    figure.hidden = false;
    figure.textContent = '';
    hits.textContent = '';
    if (a.dataset.preview === '1') {
      const img = new Image();
      img.alt = 'Aperçu de la première page';
      img.decoding = 'async';
      img.src = '/documents/' + id + '/apercu';
      img.addEventListener('load', progress);
      img.addEventListener('error', () => { figure.textContent = ''; figure.appendChild(emptyMessage('Aperçu indisponible.')); });
      figure.appendChild(img);
    } else {
      figure.appendChild(emptyMessage('Aucun aperçu de la première page n’est enregistré dans ce fichier (Pages l’omet parfois). Le texte reste consultable dans l’onglet « Texte ».'));
    }
    scroller.scrollTop = 0;
    progress();
  }

  function select(a, opts) {
    if (!a || !hasPreviewPane) return;
    const id = Number(a.dataset.id);
    if (id === current && !(opts && opts.force)) return;
    if (current && view === 'text' && sheet.dataset.rendered === String(current)) scrollMemory.set(current, scroller.scrollTop);
    current = id;
    items().forEach((x) => {
      const on = x === a;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    updateChrome(a, id);
    if (opts && opts.scrollList) a.scrollIntoView({ block: 'nearest' });
    try { history.replaceState(history.state, '', urlFor(id)); } catch (_) { /* ignoré */ }
    show(a);
  }

  function setView(v) {
    view = v === 'image' ? 'image' : 'text';
    preview.dataset.view = view;
    const a = itemById(current);
    if (!a) return;
    updateChrome(a, current);
    try { history.replaceState(history.state, '', urlFor(current)); } catch (_) { /* ignoré */ }
    show(a);
  }

  // ---------------------------------------------------------------------------
  // Progression de lecture
  // ---------------------------------------------------------------------------
  let raf = 0;
  function progress() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const max = scroller.scrollHeight - scroller.clientHeight;
      const p = max > 4 ? Math.min(100, Math.round((scroller.scrollTop / max) * 100)) : 100;
      bar.style.width = p + '%';
      pos.textContent = p + ' %';
    });
  }

  // ---------------------------------------------------------------------------
  // Survol, clic, molette, clavier
  // ---------------------------------------------------------------------------
  if (hasPreviewPane) {
    list.addEventListener('mouseover', (e) => {
      const a = e.target.closest('.doc-item');
      if (!a || locked) return;
      clearTimeout(hoverTimer);
      if (Number(a.dataset.id) === current) return;
      // Léger délai : traverser la liste en diagonale ne change pas de document
      hoverTimer = setTimeout(() => select(a), 110);
    });
    list.addEventListener('mouseleave', () => clearTimeout(hoverTimer));

    list.addEventListener('click', (e) => {
      const a = e.target.closest('.doc-item');
      if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      clearTimeout(hoverTimer);
      select(a);
      if (isMobile()) openDocPane();
    });

    // -------------------------------------------------------------------------
    // Téléphone : la liste et le document s'affichent chacun en plein écran.
    // Ouvrir un document ajoute une étape à l'historique : le bouton retour du téléphone
    // (ou « ← Documents ») ramène à la liste, à l'endroit où elle était.
    // -------------------------------------------------------------------------
    const backBtn = $('pv-back');
    let listScroll = 0;
    const setPane = (p) => { body.dataset.pane = p; };

    function openDocPane() {
      if (body.dataset.pane === 'doc') return;
      listScroll = listWrap.scrollTop;
      setPane('doc');
      try { history.pushState({ pane: 'doc' }, '', urlFor(current)); } catch (_) { /* ignoré */ }
    }

    function showListPane() {
      setPane('list');
      // L'adresse redevient celle de la liste : un rechargement n'ouvre pas le document
      try { history.replaceState(null, '', urlFor(0)); } catch (_) { /* ignoré */ }
      requestAnimationFrame(() => {
        listWrap.scrollTop = listScroll;
        const a = itemById(current);
        if (a && !listScroll) a.scrollIntoView({ block: 'nearest' });
      });
    }

    if (backBtn) {
      backBtn.addEventListener('click', (e) => {
        if (!isMobile()) return;
        e.preventDefault();
        if (history.state && history.state.pane === 'doc') history.back();
        else {
          showListPane();
          try { history.replaceState(null, '', urlFor(0)); } catch (_) { /* ignoré */ }
        }
      });
    }
    window.addEventListener('popstate', (e) => {
      if (e.state && e.state.pane === 'doc') setPane('doc');
      else showListPane();
    });
    // Passage du téléphone à l'écran large (rotation, redimensionnement) : rien à masquer
    mq.addEventListener('change', () => { if (!isMobile() && !current) setPane('list'); });

    const unit = (e) => (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? scroller.clientHeight : 1);
    listWrap.addEventListener('wheel', (e) => {
      if (e.ctrlKey || !wheelToPreview) return;          // Ctrl + molette : zoom du navigateur
      if (e.shiftKey) {                                  // Maj + molette : faire défiler la liste
        e.preventDefault();
        listWrap.scrollTop += (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 40 : 1);
        return;
      }
      const a = e.target.closest('.doc-item');
      if (!a) return;
      if (!locked && Number(a.dataset.id) !== current) {
        clearTimeout(hoverTimer);
        select(a);
      }
      e.preventDefault();
      markUser();
      scroller.scrollTop += e.deltaY * unit(e);
    }, { passive: false });

    scroller.addEventListener('scroll', progress, { passive: true });
    ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach((ev) => scroller.addEventListener(ev, markUser, { passive: true }));
    window.addEventListener('resize', progress);

    preview.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-view-btn]');
      if (!tab || e.ctrlKey || e.metaKey || e.button !== 0) return;
      e.preventDefault();
      if (!tab.classList.contains('off')) setView(tab.dataset.viewBtn);
    });

    const applyFont = () => {
      sheet.style.setProperty('--sheet-font', fontSize + 'px');
      pref.set('font', fontSize);
    };
    const fontTools = $('font-tools');
    if (fontTools) {
      fontTools.hidden = false;
      fontTools.addEventListener('click', (e) => {
        const b = e.target.closest('[data-font]');
        if (!b) return;
        const ratio = scroller.scrollTop / Math.max(1, scroller.scrollHeight);
        fontSize = Math.min(26, Math.max(13, fontSize + Number(b.dataset.font)));
        applyFont();
        scroller.scrollTop = ratio * scroller.scrollHeight;
      });
    }
    applyFont();

    const lockBtn = $('lock-btn');
    if (lockBtn) {
      lockBtn.hidden = false;
      lockBtn.addEventListener('click', () => {
        locked = !locked;
        lockBtn.setAttribute('aria-pressed', locked ? 'true' : 'false');
        lockBtn.title = locked ? 'Aperçu figé : cliquez pour reprendre l’affichage au survol' : 'Figer l’aperçu : le survol de la liste ne change plus de document';
      });
    }
  }

  const wheelBtn = $('wheel-toggle');
  const hint = $('list-hint');
  function applyWheel() {
    if (!wheelBtn) return;
    // Liste verrouillée : la molette fait défiler le texte du document survolé, pas la liste.
    // Le bouton affiche l'action qu'un clic produira.
    wheelBtn.setAttribute('aria-pressed', wheelToPreview ? 'true' : 'false');
    wheelBtn.textContent = wheelToPreview ? 'Déverrouiller la liste' : 'Verrouiller la liste';
    wheelBtn.title = wheelToPreview
      ? 'Liste verrouillée : la molette fait défiler le texte du document survolé. Cliquer pour faire défiler la liste à la molette.'
      : 'Liste déverrouillée : la molette fait défiler la liste. Cliquer pour faire défiler le texte du document survolé.';
    if (hint) hint.textContent = wheelToPreview
      ? 'Survolez un document pour l’afficher · molette : défiler le texte · Maj + molette : défiler la liste'
      : 'Survolez un document pour l’afficher · molette : défiler la liste · ↑ ↓ : changer de document';
  }
  if (wheelBtn && hasPreviewPane) {
    wheelBtn.hidden = false;
    if (hint) hint.hidden = false;
    wheelBtn.addEventListener('click', () => {
      wheelToPreview = !wheelToPreview;
      pref.set('wheel', wheelToPreview ? '1' : '0');
      applyWheel();
    });
    applyWheel();
  }

  function move(delta) {
    const all = items();
    if (!all.length) return;
    const i = all.findIndex((x) => Number(x.dataset.id) === current);
    const next = all[i < 0 ? 0 : Math.max(0, Math.min(all.length - 1, i + delta))];
    if (next) {
      select(next, { scrollList: true });
      next.focus({ preventScroll: true });
    }
  }

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const typing = t.closest && t.closest('input, textarea, select, [contenteditable]');
    if (typing) {
      if (t === q && e.key === 'Escape') {
        if (q.value) { q.value = ''; search(); } else q.blur();
      } else if (t === q && e.key === 'ArrowDown') {
        e.preventDefault();
        move(0);
      }
      return;
    }
    if (e.key === '/') { e.preventDefault(); if (q) { q.focus(); q.select(); } return; }
    if ((e.key === 'l' || e.key === 'L') && readForm) { e.preventDefault(); toggleRead(); return; }
    if (!hasPreviewPane || (t.closest && t.closest('button, summary, label, details[open]'))) return;
    const page = scroller.clientHeight * 0.9;
    if (['PageDown', 'PageUp', ' ', 'Home', 'End'].includes(e.key)) markUser();
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp': e.preventDefault(); move(-1); break;
      case 'PageDown': case ' ': e.preventDefault(); scroller.scrollBy({ top: e.shiftKey ? -page : page }); break;
      case 'PageUp': e.preventDefault(); scroller.scrollBy({ top: -page }); break;
      case 'Home': e.preventDefault(); scroller.scrollTop = 0; break;
      case 'End': e.preventDefault(); scroller.scrollTop = scroller.scrollHeight; break;
      default:
    }
  });

  // ---------------------------------------------------------------------------
  // Recherche instantanée (titres et texte intégral, côté serveur)
  // ---------------------------------------------------------------------------
  let searchSeq = 0;
  let searchTimer = 0;
  const count = $('list-count');
  function search() {
    const seq = ++searchSeq;
    const u = new URLSearchParams();
    const term = q.value.trim();
    if (term) u.set('q', term);
    const tri = document.querySelector('select[name="tri"]');
    if (tri && tri.value !== 'recent') u.set('tri', tri.value);
    if (catKey) u.set('cat', catKey);
    if (current) u.set('doc', String(current));
    u.set('fragment', 'liste');
    fetch('/?' + u.toString(), { credentials: 'same-origin', headers: { Accept: 'text/html' } }).then((res) => {
      if (!res.ok || res.redirected || !res.headers.get('X-Doc-Count')) throw new Error('reload');
      const n = Number(res.headers.get('X-Doc-Count'));
      return res.text().then((html) => ({ html, n }));
    }).then(({ html, n }) => {
      if (seq !== searchSeq) return;
      list.innerHTML = html; // fragment rendu et échappé par le serveur
      if (count) {
        count.textContent = n + (n >= 1000 ? '+' : '') + ' document' + (n > 1 ? 's' : '') + (term ? ' trouvé' + (n > 1 ? 's' : '') : '');
        if (unreadCount) {
          count.append(' · ', unreadCount, document.createTextNode(' non lus'));
        }
      }
      try { history.replaceState(history.state, '', urlFor(current)); } catch (_) { /* ignoré */ }
      refreshUnreadCount();
      // Métadonnées du document affiché (sa catégorie a pu changer)
      const shown = itemById(current);
      if (shown) { metaEl.textContent = shown.dataset.meta; setReadButton(shown); }
      // Nouveau surlignage dans le document affiché
      if (view === 'text') rehighlight();
    }).catch(() => { window.location.href = urlFor(current); });
  }
  if (q) {
    q.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250); });
    $('search-form').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(searchTimer); search(); });
  }

  // ---------------------------------------------------------------------------
  // Import : bouton ou glisser-déposer ; envoi direct vers le stockage (URL signée), puis analyse
  // ---------------------------------------------------------------------------
  const queueEl = $('upload-queue');
  const fileInput = $('file-input');
  const uploadBtn = $('upload-btn');
  let running = 0;
  let lastId = 0;
  let succeeded = 0;
  const tasks = [];

  function api(method, url, data) {
    return fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrf },
      body: data ? JSON.stringify(data) : '{}',
    }).then((res) => res.json().catch(() => ({})).then((j) => {
      if (!res.ok) {
        const err = new Error(j.error || (res.status === 413 ? 'Fichier trop volumineux.' : 'Erreur ' + res.status + '.'));
        err.data = j;
        err.status = res.status;
        throw err;
      }
      return j;
    }));
  }

  function put(target, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', target.url);
      Object.keys(target.headers || {}).forEach((k) => xhr.setRequestHeader(k, target.headers[k]));
      if (!target.direct) xhr.setRequestHeader('X-CSRF-Token', csrf);
      xhr.timeout = 60 * 60 * 1000;
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        let msg = 'Envoi refusé par le stockage (' + xhr.status + ').';
        try { const j = JSON.parse(xhr.responseText); if (j.error || j.message) msg = 'Envoi refusé : ' + (j.message || j.error); } catch (_) { /* ignoré */ }
        reject(new Error(msg));
      };
      xhr.onerror = () => reject(new Error('Connexion interrompue pendant l’envoi.'));
      xhr.ontimeout = () => reject(new Error('Envoi trop long : délai dépassé.'));
      xhr.send(file);
    });
  }

  function row(file) {
    const el = document.createElement('div');
    el.className = 'up-item';
    const top = document.createElement('div');
    top.className = 'up-row';
    const name = document.createElement('span');
    name.className = 'up-name';
    name.textContent = file.name;
    const state = document.createElement('span');
    state.className = 'up-state';
    state.textContent = 'En attente';
    top.append(name, state);
    const barEl = document.createElement('div');
    barEl.className = 'up-bar';
    const fill = document.createElement('i');
    barEl.appendChild(fill);
    const msg = document.createElement('div');
    msg.className = 'up-msg';
    msg.hidden = true;
    el.append(top, barEl, msg);
    queueEl.appendChild(el);
    queueEl.hidden = false;
    return {
      state: (t) => { state.textContent = t; },
      progress: (p) => { fill.style.width = Math.round(p * 100) + '%'; },
      ok: (t) => { el.classList.add('ok'); state.textContent = t || 'Prêt'; },
      fail: (t) => { el.classList.add('err'); state.textContent = 'Échec'; msg.hidden = false; msg.textContent = t; },
    };
  }

  const fmtMb = (b) => Math.round(b / 1024 / 1024) + ' Mo';

  function uploadOne(task) {
    const f = task.file;
    const r = task.row;
    if (task.isDir) return Promise.resolve(r.fail('Ceci est un paquet Pages (dossier) : compressez-le en .zip puis importez le .zip.'));
    if (!/\.(pages|zip)$/i.test(f.name)) return Promise.resolve(r.fail('Format non accepté : importez des fichiers .pages (ou un .zip contenant un document Pages).'));
    if (!f.size) return Promise.resolve(r.fail('Fichier vide. S’il s’agit d’un paquet Pages, compressez-le en .zip.'));
    if (maxUpload && f.size > maxUpload) return Promise.resolve(r.fail('Fichier trop volumineux (maximum ' + fmtMb(maxUpload) + ').'));
    r.state('Préparation…');
    let id = 0;
    return api('POST', '/documents/televersement', { name: f.name, size: f.size, category: /^[0-9]+$/.test(catKey) ? Number(catKey) : null })
      .then((init) => {
        id = init.id;
        r.state('Envoi…');
        return put(init.upload, f, (p) => { r.progress(p); r.state('Envoi ' + Math.round(p * 100) + ' %'); });
      })
      .then(() => { r.state('Analyse…'); return api('POST', '/documents/' + id + '/analyser'); })
      .then(() => { succeeded++; lastId = id; r.ok('Prêt'); })
      .catch((err) => {
        if (err.data && err.data.status === 'duplicate') { lastId = err.data.duplicateOf || lastId; r.ok('Déjà présent'); return; }
        r.fail(err.message || 'Erreur inattendue.');
        // Document inutilisable (envoi interrompu ou fichier invalide) : il est retiré de la liste
        if (id && (!err.status || err.status === 422 || err.status === 400 || err.status === 413)) {
          api('POST', '/documents/' + id + '/supprimer').catch(() => {});
        }
      });
  }

  function pump() {
    while (running < 3 && tasks.length) {
      const t = tasks.shift();
      running++;
      uploadOne(t).finally(() => {
        running--;
        if (!running && !tasks.length) done();
        else pump();
      });
    }
  }

  function done() {
    if (succeeded || lastId) {
      setTimeout(() => { window.location.href = urlFor(lastId); }, succeeded ? 700 : 1800);
    } else {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'btn btn-ghost btn-sm';
      close.textContent = 'Fermer';
      close.addEventListener('click', () => { queueEl.textContent = ''; queueEl.hidden = true; });
      queueEl.appendChild(close);
    }
  }

  function enqueue(files, dirs) {
    Array.from(files).forEach((file, i) => tasks.push({ file, row: row(file), isDir: Boolean(dirs && dirs[i]) }));
    pump();
  }

  if (canWrite && uploadBtn && fileInput) {
    uploadBtn.hidden = false;
    fileInput.addEventListener('change', () => { enqueue(fileInput.files); fileInput.value = ''; });
    let depth = 0;
    const panel = $('sidebar');
    panel.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      depth++;
      listWrap.classList.add('dragover');
    });
    panel.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    panel.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) listWrap.classList.remove('dragover'); });
    panel.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      depth = 0;
      listWrap.classList.remove('dragover');
      const dirs = Array.from(e.dataTransfer.items || []).map((it) => {
        const entry = it.webkitGetAsEntry && it.webkitGetAsEntry();
        return Boolean(entry && entry.isDirectory);
      });
      enqueue(e.dataTransfer.files, dirs);
    });
    window.addEventListener('beforeunload', (e) => { if (running || tasks.length) { e.preventDefault(); e.returnValue = ''; } });
  }
  // Un fichier lâché hors de la liste ne doit pas faire quitter la page
  ['dragover', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
  }));

  // ---------------------------------------------------------------------------
  // Démarrage
  // ---------------------------------------------------------------------------
  if (hasPreviewPane && current) {
    const a = itemById(current);
    if (a) {
      updateChrome(a, current);
      setNotice(a);
      if (view === 'text' && a.dataset.status === 'ready') {
        if (sheet.dataset.rendered === String(current)) finish(current);
        else show(a);
      }
    }
    progress();
  }
})();
