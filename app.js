// ==========================================================================
// Boeken Sterrenwerk — Applicatielogica & Supabase Koppeling
// ==========================================================================

// Supabase productiedatabase
const SUPABASE_URL = 'https://ggdosqodohmvxselzxtv.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdnZG9zcW9kb2htdnhzZWx6eHR2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk0MDE1MjksImV4cCI6MjEwNDk3NzUyOX0.ypQXHhp6emH_o84eWwHNtumd2Q7oa2bIut46bvVQ8s0';

// Komt de bezoeker binnen via een uitnodigings- of wachtwoord-resetlink uit een Supabase-mail?
// Uitlezen vóór createClient, want die haalt de gegevens daarna uit de URL weg.
const AUTH_LINK = (() => {
  const params = new URLSearchParams(window.location.hash.slice(1));
  return { type: params.get('type'), fout: params.get('error_description') };
})();
const client = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const realClient = client;

let coordUnlocked = false; // true zodra de coördinator is ingelogd (zie Tab 3)
let allBooksCache = [];

// Lokale cache (Stale-While-Revalidate) voor directe weergave (< 20ms) bij paginabezoek
const CACHE_KEY = 'boeken_cache_prod_v1';
const CACHE_TIME_KEY = 'boeken_cache_prod_time';

// Oude testcache eventueel opruimen
try {
  localStorage.removeItem('boeken_cache_test_v1');
  localStorage.removeItem('boeken_cache_test_time');
} catch (e) {}

// Het Jeelo-thema "Beleven van onze planeet" stond eerder met een typfout in de lijst. Boeken die
// nog onder de oude naam in de database staan, behandelen we alsof ze de juiste naam hebben
// (migratie_jeelo_typfout.sql corrigeert de database zelf).
function corrigeerOudeThemanamen(books){
  if (Array.isArray(books)){
    books.forEach(b => {
      if (b && b.jeelo_thema === 'Bebeleven van onze planeet') b.jeelo_thema = 'Beleven van onze planeet';
    });
  }
  return books;
}

function loadCachedBooks(){
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0){
      return corrigeerOudeThemanamen(parsed);
    }
  } catch (e) {
    console.warn('Fout bij uitlezen lokale cache:', e);
  }
  return null;
}

function saveCachedBooks(books){
  try {
    if (Array.isArray(books)){
      localStorage.setItem(CACHE_KEY, JSON.stringify(books));
      localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
    }
  } catch (e) {
    console.warn('Fout bij opslaan in lokale cache:', e);
  }
}

// Supabase/PostgREST geeft standaard maximaal 1000 rijen per query terug, ongeacht select('*').
// We halen pagina 1 op met count: 'exact', en als er meer rijen zijn halen we de overige pagina's
// parallel op via Promise.all() in plaats van sequentieel.
const FETCH_PAGE_SIZE = 1000;
async function fetchAllRows(table, orderCol = 'titel', ascending = true){
  // 1. Eerste pagina en exact totaalaantal tegelijk ophalen
  const { data: firstPage, count, error: firstErr } = await client
    .from(table)
    .select('*', { count: 'exact' })
    .order(orderCol, { ascending })
    .range(0, FETCH_PAGE_SIZE - 1);

  if (firstErr) return { data: null, error: firstErr };
  if (!firstPage) return { data: [], error: null };

  // Als alle rijen al binnen zijn (bijv. totaal <= 1000)
  if (count === null || count <= FETCH_PAGE_SIZE || firstPage.length < FETCH_PAGE_SIZE){
    return { data: firstPage, error: null };
  }

  // 2. Resterende pagina's gelijktijdig ophalen met Promise.all
  const remainingRanges = [];
  for (let from = FETCH_PAGE_SIZE; from < count; from += FETCH_PAGE_SIZE){
    remainingRanges.push([from, Math.min(from + FETCH_PAGE_SIZE - 1, count - 1)]);
  }

  const pagePromises = remainingRanges.map(([from, to]) =>
    client
      .from(table)
      .select('*')
      .order(orderCol, { ascending })
      .range(from, to)
  );

  const results = await Promise.all(pagePromises);
  let allRows = [...firstPage];
  for (const res of results){
    if (res.error) return { data: null, error: res.error };
    if (res.data) allRows = allRows.concat(res.data);
  }
  return { data: allRows, error: null };
}

const GROEPEN = ['Groep 3','Groep 4','Groep 5','Groep 6','Groep 7','Groep 8'];
const KLEUTERS_THEMAS = ['Baby familie','Beroepen','Boerderij','Bouwen','Carnaval','Dieren','Dikkie Dik',"Draken & Dino's",'Emoties','Gezondheid','Herfst','Jarig & Feest','Kermis','Kerst','Kikker','Koken en bakken','Koningshuis','Kunst','Lente','Liedjes & Versjes','Natuur','Pasen','Rekenen','Ruimte','Seizoenen','Sinterklaas','Sociaal emotioneel','Sporten','Sprookjes','Taal','Vakantie','Verkeer','Voorlezen','Vriendschap','Winter','Zoekboek'].sort((a, b) => a.localeCompare(b, 'nl'));
const JEELO_THEMAS = ['Omgaan met elkaar','Maken van je eigen product','Leren voor later','Zorgen voor dieren','Beleven van onze planeet','Veilig in het verkeer','Zorgen voor jezelf en anderen','Omgaan met geld','Leren van personen van vroeger','Inrichten van je eigen omgeving','Omgaan met natuur','Veilig helpen'];
const OVERIGE_THEMAS = ['Aardrijkskunde','Andere talen','Bekende personen','Burgerschap','Digitale geletterdheid','Engelse boeken','Feesten','Gedichten','Gedrag','Geschiedenis','Hoogbegaafdheid','Kunst','Lessen taal','Oorlog','Overige boeken','Rekenen','Relaties en seksualiteit','Sprookjes (verhalen, legenden, mythen)'];
const ANDERS = '__anders__';

function veldVoorCategorie(cat){
  if (cat === 'Groep') return 'groep';
  if (cat === 'Kleuters') return 'kleuters_thema';
  if (cat === 'Jeelo') return 'jeelo_thema';
  if (cat === 'Overig') return 'overig_thema';
  return null;
}

function fillSelect(id, options){
  const el = document.getElementById(id);
  if (el) el.innerHTML = options.map(o => `<option value="${o}">${o}</option>`).join('');
}
fillSelect('groep', GROEPEN);
const kleuterEl = document.getElementById('kleuters_thema');
if (kleuterEl){
  kleuterEl.innerHTML =
    `<option value="" selected></option>` +
    KLEUTERS_THEMAS.map(o => `<option value="${o}">${o}</option>`).join('') +
    `<option value="${ANDERS}">Anders, namelijk…</option>`;
}
fillSelect('jeelo_thema', JEELO_THEMAS);
const overigEl = document.getElementById('overig_thema');
if (overigEl){
  overigEl.innerHTML =
    OVERIGE_THEMAS.map(o => `<option value="${o}">${o}</option>`).join('') +
    `<option value="${ANDERS}">Anders, namelijk…</option>`;
}

function escapeHtml(str){
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function bevestigVerwijderen(titel){
  return confirm(`"${titel || 'dit boek'}" definitief verwijderen?\n\nDit kan NIET ongedaan worden gemaakt (geen back-up).`);
}

function parsePrijs(val){
  if (val == null || val === '') return 0;
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  let str = String(val).replace(/[^0-9.,-]/g, '').trim();
  if (!str) return 0;
  const lastDot = str.lastIndexOf('.');
  const lastComma = str.lastIndexOf(',');
  if (lastDot !== -1 && lastComma !== -1){
    if (lastComma > lastDot){
      str = str.replace(/\./g, '').replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }
  } else if (lastComma !== -1){
    str = str.replace(',', '.');
  }
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

function formatBedrag(n){
  const num = parsePrijs(n);
  return num.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatPrijs(n){
  return formatBedrag(n);
}

function euro(n){
  return '€ ' + formatBedrag(n);
}

function themaVan(b){
  if (!b || !b.categorie) return '';
  const veld = veldVoorCategorie(b.categorie);
  return veld ? (b[veld] || '') : '';
}

function themaLabel(b){
  if (!b || !b.categorie) return '(geen categorie)';
  const thema = themaVan(b);
  if (b.categorie === 'Groep') return thema || 'Groep';
  return thema ? (b.categorie || '') + ' · ' + thema : (b.categorie || '');
}

// ---------- Boekentips: Data, Sanitization & Modal Dialog ----------
function parseBoekentips(raw){
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')){
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)){
        // Elke tip los en defensief inlezen: één kapotte tip mag de hele catalogus niet breken.
        const tekst = v => (v == null ? '' : (typeof v === 'string' ? v : String(v)));
        return parsed.map((item, idx) => {
          if (typeof item === 'string'){
            return { id: 'tip-' + idx, html: item, author: '', created_at: '' };
          }
          if (!item || typeof item !== 'object') return null;
          return {
            id: tekst(item.id) || ('tip-' + idx + '-' + Date.now()),
            html: tekst(item.html || item.text),
            author: tekst(item.author),
            created_at: tekst(item.created_at)
          };
        }).filter(t => t && t.html.trim().length > 0);
      }
    } catch (e) {
      console.warn('Fout bij parsen van boekentip JSON, val terug op platte tekst', e);
    }
  }
  const lines = trimmed.split('\n').map(l => l.trim()).filter(Boolean);
  return lines.map((line, idx) => {
    const cleanLine = line.replace(/^-\s*/, '');
    return {
      id: 'legacy-' + idx,
      html: `<p>${escapeHtml(cleanLine)}</p>`,
      author: '',
      created_at: ''
    };
  });
}

function serializeBoekentips(tips){
  if (!tips || !tips.length) return null;
  return JSON.stringify(tips);
}

function formatBoekentipBtnLabel(count){
  if (!count || count <= 0) return '+ Boekentip';
  return count === 1 ? '💡 1 boekentip' : `💡 ${count} boekentips`;
}

function formatBoekentipBtnTitle(count){
  if (!count || count <= 0) return 'Boekentip toevoegen';
  return count === 1 ? '1 boekentip bekijken' : `${count} boekentips bekijken`;
}

function boekentipZoekTekst(raw){
  if (!raw) return '';
  const tips = parseBoekentips(raw);
  return tips.map(t => {
    const textOnly = t.html ? t.html.replace(/<[^>]*>/g, ' ') : '';
    return textOnly + ' ' + (t.author || '');
  }).join(' ');
}

function formatTipDatum(isoStr){
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch(e){
    return '';
  }
}

function sanitizeTipHtml(dirtyHtml){
  if (!dirtyHtml) return '';
  const parser = new DOMParser();
  const doc = parser.parseFromString(dirtyHtml, 'text/html');

  const allowedTags = new Set([
    'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE',
    'P', 'BR', 'UL', 'OL', 'LI', 'A',
    'H2', 'H3', 'H4', 'BLOCKQUOTE'
  ]);

  function cleanNode(node){
    if (node.nodeType === Node.TEXT_NODE) return;
    if (node.nodeType !== Node.ELEMENT_NODE){
      node.remove();
      return;
    }

    const tagName = node.tagName.toUpperCase();
    if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'META', 'LINK'].includes(tagName)){
      node.remove();
      return;
    }

    const children = Array.from(node.childNodes);
    for (const child of children){
      cleanNode(child);
    }

    if (!allowedTags.has(tagName)){
      const parent = node.parentNode;
      if (parent){
        while (node.firstChild){
          parent.insertBefore(node.firstChild, node);
        }
        parent.removeChild(node);
      }
      return;
    }

    const attrs = Array.from(node.attributes);
    for (const attr of attrs){
      const attrName = attr.name.toLowerCase();
      if (tagName === 'A' && attrName === 'href'){
        const val = attr.value.trim();
        if (/^https?:\/\/|^mailto:/i.test(val)){
          node.setAttribute('href', val);
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        } else {
          node.removeAttribute('href');
        }
      } else {
        node.removeAttribute(attr.name);
      }
    }
  }

  Array.from(doc.body.childNodes).forEach(cleanNode);

  let clean = doc.body.innerHTML.trim();
  clean = clean.replace(/^(<p>(\s|&nbsp;|<br>)*<\/p>)+/gi, '')
               .replace(/(<p>(\s|&nbsp;|<br>)*<\/p>)+$/gi, '');
  return clean;
}

let activeModalBookId = null;
let editingTipId = null;
let modalInitialized = false;

function openBoekentipModal(bookId){
  const book = allBooksCache.find(x => String(x.id) === String(bookId));
  if (!book) return;

  activeModalBookId = bookId;
  editingTipId = null;

  const titleEl = document.getElementById('modal-book-title');
  if (titleEl) titleEl.textContent = book.titel || 'Geen titel';

  const metaEl = document.getElementById('modal-book-meta');
  if (metaEl){
    const parts = [];
    if (book.auteur) parts.push(book.auteur);
    const thema = themaLabel(book);
    if (thema) parts.push(thema);
    if (book.isbn) parts.push('ISBN: ' + book.isbn);
    metaEl.textContent = parts.join(' · ');
  }

  hideModalEditor();
  renderModalTipsList(bookId);

  const modalEl = document.getElementById('boekentip-modal');
  if (modalEl){
    modalEl.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  initBoekentipModal();
}

function getTipSnippet(html){
  if (!html) return '';
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 55 ? text.slice(0, 52) + '…' : text;
}

function showModalEditor(isEdit = false){
  const addWrap = document.getElementById('modal-add-tip-wrap');
  if (addWrap) addWrap.style.display = 'none';

  const editorSection = document.getElementById('modal-editor-section');
  if (editorSection) editorSection.style.display = 'flex';

  const heading = document.getElementById('modal-editor-heading');
  if (heading) heading.textContent = isEdit ? '✏️ Boekentip bewerken' : '💡 Boekentip toevoegen';

  const saveBtn = document.getElementById('modal-save-tip-btn');
  if (saveBtn) saveBtn.textContent = isEdit ? 'Wijziging opslaan' : 'Boekentip opslaan';

  const authorInp = document.getElementById('modal-tip-author');
  const editor = document.getElementById('modal-rich-editor');

  if (!isEdit && authorInp && !authorInp.value){
    authorInp.value = localStorage.getItem('boeken_leerkracht_naam') || '';
  }

  if (!authorInp?.value){
    authorInp?.focus();
  } else {
    editor?.focus();
  }
  editorSection?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideModalEditor(){
  const addWrap = document.getElementById('modal-add-tip-wrap');
  if (addWrap) addWrap.style.display = '';

  const editorSection = document.getElementById('modal-editor-section');
  if (editorSection) editorSection.style.display = 'none';

  resetModalEditor();
}

function closeBoekentipModal(){
  const editor = document.getElementById('modal-rich-editor');
  const editorSection = document.getElementById('modal-editor-section');
  if (editorSection && editorSection.style.display !== 'none' && editor && editor.innerText.trim()){
    if (!confirm('Je hebt nog tekst in de editor staan die niet is opgeslagen. Weet je zeker dat je wilt sluiten?')){
      return;
    }
  }
  const modalEl = document.getElementById('boekentip-modal');
  if (modalEl){
    modalEl.classList.remove('open');
    document.body.style.overflow = '';
  }
  activeModalBookId = null;
  editingTipId = null;
  hideModalEditor();
}

function resetModalEditor(){
  editingTipId = null;
  const authorInp = document.getElementById('modal-tip-author');
  if (authorInp){
    authorInp.value = localStorage.getItem('boeken_leerkracht_naam') || '';
  }

  const editor = document.getElementById('modal-rich-editor');
  if (editor) editor.innerHTML = '';

  const heading = document.getElementById('modal-editor-heading');
  if (heading) heading.textContent = '💡 Boekentip toevoegen';

  const saveBtn = document.getElementById('modal-save-tip-btn');
  if (saveBtn) saveBtn.textContent = 'Boekentip opslaan';
}

function renderModalTipsList(bookId, openTargetTipId = null){
  const container = document.getElementById('modal-tips-list');
  if (!container) return;

  const book = allBooksCache.find(x => String(x.id) === String(bookId));
  if (!book){
    container.innerHTML = '';
    return;
  }

  const tips = parseBoekentips(book.boekentip);

  const addBtn = document.getElementById('modal-show-add-btn');
  if (addBtn){
    addBtn.innerHTML = tips.length > 0
      ? '<span style="font-size:16px; font-weight:700; line-height:1;">+</span> Boekentip toevoegen'
      : '<span style="font-size:16px; font-weight:700; line-height:1;">+</span> De eerste boekentip toevoegen';
  }

  if (!tips.length){
    container.innerHTML = `
      <div class="modal-no-tips">
        Nog geen boekentips of lesideeën voor dit boek.<br>
        Klik hieronder om als eerste een boekentip of lesidee toe te voegen!
      </div>
    `;
    return;
  }

  const activeTabBtn = document.querySelector('nav.tabs button.active');
  const isCoordTab = activeTabBtn && activeTabBtn.dataset.tab === 'coordinator';
  const canManageTips = isCoordTab && coordUnlocked;

  container.innerHTML = tips.map((tip, idx) => {
    const datum = formatTipDatum(tip.created_at);
    const authorLabel = tip.author ? ('Boekentip van: ' + escapeHtml(tip.author)) : 'Boekentip';
    const snippet = getTipSnippet(tip.html);

    let isOpen = false;
    if (tips.length === 1){
      isOpen = true;
    } else if (openTargetTipId){
      isOpen = (tip.id === openTargetTipId);
    } else if (idx === 0){
      isOpen = true;
    }

    return `
      <div class="modal-tip-card ${isOpen ? 'is-open' : ''}" data-tip-id="${escapeHtml(tip.id)}">
        <div class="modal-tip-header" title="Klik om open of dicht te klappen">
          <div class="modal-tip-meta">
            <span class="modal-tip-author">💡 <strong>${authorLabel}</strong></span>
            ${datum ? `<span class="modal-tip-date">· ${datum}</span>` : ''}
            <span class="modal-tip-snippet">${escapeHtml(snippet)}</span>
          </div>
          <div class="modal-tip-header-right">
            ${canManageTips ? `
              <div class="modal-tip-actions">
                <button type="button" class="btn btn-ghost btn-sm tip-edit-btn" data-tip-id="${escapeHtml(tip.id)}">Wijzigen</button>
                <button type="button" class="btn btn-ghost btn-sm tip-del-btn" data-tip-id="${escapeHtml(tip.id)}" style="color:var(--red);">Verwijderen</button>
              </div>
            ` : ''}
            <span class="modal-tip-chevron" title="Open/dichtklappen">▼</span>
          </div>
        </div>
        <div class="modal-tip-body">
          ${sanitizeTipHtml(tip.html)}
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.modal-tip-header').forEach(hdr => {
    hdr.addEventListener('click', e => {
      if (e.target.closest('.tip-edit-btn') || e.target.closest('.tip-del-btn')) return;
      const card = hdr.closest('.modal-tip-card');
      if (card){
        card.classList.toggle('is-open');
      }
    });
  });

  if (canManageTips){
    container.querySelectorAll('.tip-del-btn').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const tipId = btn.dataset.tipId;
        if (!confirm('Weet je zeker dat je deze boekentip wilt verwijderen?')) return;
        const currentTips = parseBoekentips(book.boekentip).filter(t => t.id !== tipId);
        const serialized = serializeBoekentips(currentTips);
        btn.disabled = true;
        btn.textContent = 'Verwijderen…';
        const ok = await dbUpdate(bookId, { boekentip: serialized });
        if (ok){
          book.boekentip = serialized;
          renderModalTipsList(bookId);
          syncTipTriggersOutsideModal(bookId, currentTips.length);
        } else {
          btn.disabled = false;
          btn.textContent = 'Verwijderen';
        }
      });
    });

    container.querySelectorAll('.tip-edit-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const tipId = btn.dataset.tipId;
        const currentTips = parseBoekentips(book.boekentip);
        const tip = currentTips.find(t => t.id === tipId);
        if (!tip) return;

        editingTipId = tip.id;
        const authorInp = document.getElementById('modal-tip-author');
        if (authorInp) authorInp.value = tip.author || '';

        const editor = document.getElementById('modal-rich-editor');
        if (editor){
          editor.innerHTML = sanitizeTipHtml(tip.html);
        }

        showModalEditor(true);
      });
    });
  }
}

function syncTipTriggersOutsideModal(bookId, tipCount){
  const buttons = document.querySelectorAll(`[data-id="${bookId}"] .boekentip-toggle`);
  buttons.forEach(toggleBtn => {
    toggleBtn.dataset.tipsCount = tipCount;
    toggleBtn.textContent = formatBoekentipBtnLabel(tipCount);
    toggleBtn.title = formatBoekentipBtnTitle(tipCount);
    if (tipCount > 0){
      toggleBtn.classList.add('has-tips');
    } else {
      toggleBtn.classList.remove('has-tips');
    }
  });

  const coordRow = document.querySelector(`.alle-row[data-id="${bookId}"]`);
  if (coordRow){
    const book = allBooksCache.find(x => String(x.id) === String(bookId));
    if (book) updateSummaryHeader(coordRow, book);

    const countText = coordRow.querySelector('.coord-tip-count-text');
    if (countText){
      countText.textContent = tipCount > 0
        ? (tipCount === 1 ? '1 boekentip aanwezig' : `${tipCount} boekentips aanwezig`)
        : 'Nog geen boekentips voor dit boek';
    }
    const tipBtn = coordRow.querySelector('.open-coord-tip-btn');
    if (tipBtn){
      if (tipCount > 0){
        tipBtn.classList.add('has-tips');
        tipBtn.textContent = '💡 Bekijken & Beheren';
      } else {
        tipBtn.classList.remove('has-tips');
        tipBtn.textContent = '+ Boekentip toevoegen';
      }
    }
  }
}

function initBoekentipModal(){
  if (modalInitialized) return;
  modalInitialized = true;

  const modalEl = document.getElementById('boekentip-modal');
  const backdropEl = document.getElementById('modal-backdrop');
  const closeXBtn = document.getElementById('modal-close-x-btn');
  const closeBottomBtn = document.getElementById('modal-close-bottom-btn');
  const cancelTopBtn = document.getElementById('modal-editor-cancel-btn');
  const cancelBottomBtn = document.getElementById('modal-editor-cancel-bottom-btn');
  const showAddBtn = document.getElementById('modal-show-add-btn');
  const saveBtn = document.getElementById('modal-save-tip-btn');
  const editorEl = document.getElementById('modal-rich-editor');
  const toolbar = document.getElementById('modal-editor-toolbar');

  backdropEl?.addEventListener('click', closeBoekentipModal);
  closeXBtn?.addEventListener('click', closeBoekentipModal);
  closeBottomBtn?.addEventListener('click', closeBoekentipModal);

  showAddBtn?.addEventListener('click', () => {
    showModalEditor(false);
  });
  cancelTopBtn?.addEventListener('click', hideModalEditor);
  cancelBottomBtn?.addEventListener('click', hideModalEditor);

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modalEl?.classList.contains('open')){
      closeBoekentipModal();
    }
  });

  // Zorg dat de opmaakknoppen overgeslagen worden met TAB
  toolbar?.querySelectorAll('button').forEach(btn => {
    btn.setAttribute('tabindex', '-1');
  });

  // Met Tab of Enter in het naamveld direct naar het tekstveld springen
  const authorInp = document.getElementById('modal-tip-author');
  authorInp?.addEventListener('keydown', e => {
    if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)){
      e.preventDefault();
      editorEl?.focus();
    }
  });

  // Met Shift+Tab in het tekstveld terugkeren naar het naamveld
  editorEl?.addEventListener('keydown', e => {
    if (e.key === 'Tab' && e.shiftKey){
      e.preventDefault();
      authorInp?.focus();
    }
  });

  if (toolbar && editorEl){
    toolbar.querySelectorAll('button[data-cmd]').forEach(btn => {
      btn.addEventListener('mousedown', e => {
        e.preventDefault();
      });
      btn.addEventListener('click', () => {
        const cmd = btn.dataset.cmd;
        if (cmd === 'h3'){
          const isH3 = document.queryCommandValue('formatBlock') === 'h3';
          document.execCommand('formatBlock', false, isH3 ? '<p>' : '<h3>');
        } else if (cmd === 'link'){
          let url = prompt('Voer de web- of Teams-koppeling in (bijv. https://...):');
          if (url){
            url = url.trim();
            if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url)){
              url = 'https://' + url;
            }
            document.execCommand('createLink', false, url);
            const sel = window.getSelection();
            if (sel && sel.anchorNode){
              const a = sel.anchorNode.parentElement?.closest('a') || sel.anchorNode.closest?.('a');
              if (a){
                a.setAttribute('target', '_blank');
                a.setAttribute('rel', 'noopener noreferrer');
              }
            }
          }
        } else {
          document.execCommand(cmd, false, null);
        }
        editorEl.focus();
      });
    });

    editorEl.addEventListener('paste', e => {
      e.preventDefault();
      const clipboard = e.clipboardData || window.clipboardData;
      if (!clipboard) return;

      const html = clipboard.getData('text/html');
      const text = clipboard.getData('text/plain');

      if (html){
        const clean = sanitizeTipHtml(html);
        document.execCommand('insertHTML', false, clean);
      } else if (text){
        const textHtml = escapeHtml(text).replace(/\r?\n/g, '<br>');
        document.execCommand('insertHTML', false, textHtml);
      }
    });
  }

  saveBtn?.addEventListener('click', async () => {
    if (!activeModalBookId) return;
    const book = allBooksCache.find(x => String(x.id) === String(activeModalBookId));
    if (!book) return;

    const rawHtml = editorEl ? editorEl.innerHTML : '';
    const cleanHtml = sanitizeTipHtml(rawHtml);
    const textOnly = cleanHtml.replace(/<[^>]*>/g, '').trim();

    if (!textOnly){
      alert('Typ of plak eerst een boekentip of lesidee.');
      editorEl?.focus();
      return;
    }

    const authorInp = document.getElementById('modal-tip-author');
    const author = authorInp ? authorInp.value.trim() : '';
    if (author){
      try { localStorage.setItem('boeken_leerkracht_naam', author); } catch(e){}
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Opslaan…';

    // Nieuwe tip: via de databasefunctie die alleen kan toevoegen (en dus nooit tips van
    // collega's kan wissen of overschrijven). Bestaat die functie nog niet in de database
    // (migratie_beveiliging.sql nog niet opnieuw uitgevoerd), dan volgt hieronder de oude route.
    if (!editingTipId){
      const { data: nieuweTips, error: rpcError } = await client.rpc('voeg_boekentip_toe', {
        p_boek_id: String(activeModalBookId), p_html: cleanHtml, p_author: author
      });
      const functieOntbreekt = rpcError && (rpcError.code === 'PGRST202' || /voeg_boekentip_toe/.test(rpcError.message || ''));
      if (!rpcError && typeof nieuweTips === 'string'){
        book.boekentip = nieuweTips;
        saveCachedBooks(allBooksCache);
        const tips = parseBoekentips(nieuweTips);
        saveBtn.disabled = false;
        saveBtn.textContent = 'Boekentip opslaan';
        hideModalEditor();
        renderModalTipsList(activeModalBookId, tips.length ? tips[tips.length - 1].id : null);
        syncTipTriggersOutsideModal(activeModalBookId, tips.length);
        return;
      }
      if (rpcError && !functieOntbreekt){
        console.error('Boekentip toevoegen mislukt', rpcError);
        alert('Opslaan is mislukt: ' + rpcError.message);
        saveBtn.disabled = false;
        saveBtn.textContent = 'Boekentip opslaan';
        return;
      }
    }

    // Eerst de nieuwste tips uit de database ophalen: een collega kan intussen ook een tip
    // hebben toegevoegd, en die mag niet overschreven worden door onze (oudere) lokale kopie.
    try {
      const { data: vers, error: versError } = await client
        .from('boeken').select('boekentip').eq('id', activeModalBookId).maybeSingle();
      if (!versError && vers) book.boekentip = vers.boekentip;
    } catch (e){
      console.warn('Nieuwste boekentips ophalen mislukt, lokale kopie gebruikt', e);
    }

    const currentTips = parseBoekentips(book.boekentip);
    let savedTipId = null;

    if (editingTipId){
      const tipIdx = currentTips.findIndex(t => t.id === editingTipId);
      if (tipIdx >= 0){
        currentTips[tipIdx].html = cleanHtml;
        currentTips[tipIdx].author = author;
        currentTips[tipIdx].updated_at = new Date().toISOString();
        savedTipId = editingTipId;
      }
    } else {
      savedTipId = 'tip-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5);
      currentTips.push({
        id: savedTipId,
        html: cleanHtml,
        author: author,
        created_at: new Date().toISOString()
      });
    }

    const serialized = serializeBoekentips(currentTips);

    const ok = await dbUpdate(activeModalBookId, { boekentip: serialized });
    saveBtn.disabled = false;
    saveBtn.textContent = 'Boekentip opslaan';

    if (ok){
      book.boekentip = serialized;
      hideModalEditor();
      renderModalTipsList(activeModalBookId, savedTipId);
      syncTipTriggersOutsideModal(activeModalBookId, currentTips.length);
    }
  });
}

function boekZoekTekst(b){
  return [b.titel, b.auteur, b.isbn, themaVan(b), b.naam_aanvrager, b.opmerking, boekentipZoekTekst(b.boekentip)]
    .filter(Boolean).join(' ').toLowerCase();
}

async function dbUpdate(id, fields){
  let { error } = await client.from('boeken').update(fields).eq('id', id);
  if (error && (fields.afwijs_reden !== undefined || fields.afwijs_toelichting !== undefined)){
    if (error.message && (error.message.includes('afwijs_reden') || error.message.includes('afwijs_toelichting'))){
      console.warn('Kolom afwijs_reden of afwijs_toelichting ontbreekt in database, fallback update uitgevoerd', error);
      const fallbackFields = { ...fields };
      delete fallbackFields.afwijs_reden;
      delete fallbackFields.afwijs_toelichting;
      const res = await client.from('boeken').update(fallbackFields).eq('id', id);
      error = res.error;
    }
  }
  if (error){
    console.error('Update mislukt', error);
    alert('Opslaan is mislukt: ' + error.message);
    return false;
  }
  const item = allBooksCache.find(b => String(b.id) === String(id));
  if (item) Object.assign(item, fields);
  saveCachedBooks(allBooksCache);
  return true;
}

// ---------- Tabs ----------
document.querySelectorAll('nav.tabs button').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('nav.tabs button').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'zoeken') renderZoekLijst();
    if (btn.dataset.tab === 'coordinator' && coordUnlocked) refreshCoordinatorData(true);
  });
});

// Houd de hoogte van de sticky topbar bij voor een meescrollende tabelheader
function updateTopbarHeightVar(){
  const topbar = document.querySelector('header.topbar');
  if (topbar){
    const h = topbar.offsetHeight;
    if (h > 0){
      document.documentElement.style.setProperty('--topbar-height', h + 'px');
    }
  }
}
window.addEventListener('resize', updateTopbarHeightVar);
window.addEventListener('orientationchange', updateTopbarHeightVar);
window.addEventListener('load', updateTopbarHeightVar);
updateTopbarHeightVar();

// ---------- Categorie-velden in aanvraagformulier ----------
const categorieSelect = document.getElementById('categorie');
if (categorieSelect){
  categorieSelect.addEventListener('change', updateCategorieVelden);
}
function updateCategorieVelden(){
  if (!categorieSelect) return;
  const val = categorieSelect.value;
  document.getElementById('groep-veld').style.display = val === 'Groep' ? '' : 'none';
  document.getElementById('kleuters-veld').style.display = val === 'Kleuters' ? '' : 'none';
  document.getElementById('jeelo-veld').style.display = val === 'Jeelo' ? '' : 'none';
  document.getElementById('overig-veld').style.display = val === 'Overig' ? '' : 'none';
}
updateCategorieVelden();

document.getElementById('kleuters_thema')?.addEventListener('change', e => {
  const andersEl = document.getElementById('kleuters_thema_anders');
  if (andersEl) andersEl.style.display = e.target.value === ANDERS ? '' : 'none';
});
document.getElementById('overig_thema')?.addEventListener('change', e => {
  const andersEl = document.getElementById('overig_thema_anders');
  if (andersEl) andersEl.style.display = e.target.value === ANDERS ? '' : 'none';
});

// ---------- Herbruikbaar zoekveld met suggesties ----------
function wireThemaZoekveld(inputEl, suggestiesEl, opties, onSelect){
  if (!inputEl || !suggestiesEl) return;
  function render(filterTekst){
    const q = filterTekst.trim().toLowerCase();
    const matches = q ? opties.filter(o => o.label.toLowerCase().includes(q)) : opties;
    suggestiesEl.innerHTML = matches.length
      ? matches.map(o => `<div class="thema-suggestie" data-value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</div>`).join('')
      : `<div class="thema-suggestie-leeg">Geen thema gevonden</div>`;
    suggestiesEl.style.display = 'block';
  }
  inputEl.addEventListener('focus', () => render(inputEl.value));
  inputEl.addEventListener('input', () => render(inputEl.value));
  inputEl.addEventListener('blur', () => setTimeout(() => { suggestiesEl.style.display = 'none'; }, 150));
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Escape'){
      suggestiesEl.style.display = 'none';
    } else if (e.key === 'Enter'){
      e.preventDefault();
      const eerste = suggestiesEl.querySelector('.thema-suggestie');
      if (eerste){
        const opt = opties.find(o => o.value === eerste.dataset.value);
        if (opt) onSelect(opt);
        suggestiesEl.style.display = 'none';
      }
    }
  });
  suggestiesEl.addEventListener('mousedown', e => {
    const item = e.target.closest('.thema-suggestie');
    if (!item) return;
    e.preventDefault();
    const opt = opties.find(o => o.value === item.dataset.value);
    if (opt) onSelect(opt);
    suggestiesEl.style.display = 'none';
  });
}

const kleutersThemaOpties = KLEUTERS_THEMAS.map(t => ({ value: t, label: t }))
  .concat([{ value: ANDERS, label: 'Anders, namelijk…' }]);
const kleuterZoekInput = document.getElementById('kleuters_thema_zoek');
const kleuterSuggesties = document.getElementById('kleuters_thema_suggesties');
if (kleuterZoekInput && kleuterSuggesties){
  wireThemaZoekveld(
    kleuterZoekInput,
    kleuterSuggesties,
    kleutersThemaOpties,
    opt => {
      document.getElementById('kleuters_thema_zoek').value = opt.label;
      const select = document.getElementById('kleuters_thema');
      if (select){
        select.value = opt.value;
        select.dispatchEvent(new Event('change'));
      }
    }
  );
}

// ---------- Dubbele-aanvraag check & Boeken laden ----------
let isFetchingBooks = false;
async function fetchAllBooks(forceReload = false){
  if (isFetchingBooks) return true;
  isFetchingBooks = true;

  try {
    const { data, error } = await fetchAllRows('boeken', 'titel', true);

    if (!error && data){
      corrigeerOudeThemanamen(data);
      // Snelle controle of de ontvangen data verschilt van wat we in het geheugen hebben
      const isDifferent = allBooksCache.length !== data.length ||
        (allBooksCache.length > 0 && data.length > 0 && (
          allBooksCache[0].id !== data[0].id ||
          allBooksCache[allBooksCache.length - 1].id !== data[data.length - 1].id ||
          allBooksCache[0].titel !== data[0].titel
        )) ||
        JSON.stringify(allBooksCache) !== JSON.stringify(data);

      allBooksCache = data;
      saveCachedBooks(data);

      // Indien de data gewijzigd is (bijv. op achtergrond gesynchroniseerd), update de actieve weergave
      if (isDifferent){
        const activeTab = document.querySelector('nav.tabs button.active')?.dataset.tab || 'zoeken';
        if (activeTab === 'zoeken') renderZoekLijst();
        if (activeTab === 'coordinator' && coordUnlocked) refreshCoordinatorData(true);
      }
    }
    return !error;
  } catch (err){
    console.error('Fout bij ophalen boeken:', err);
    return false;
  } finally {
    isFetchingBooks = false;
  }
}

function debounce(fn, wait){
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
}

// Uitleg per status, zodat een leraar ziet wáár in het proces een bestaand boek zit.
function matchStatusInfo(b){
  const datum = d => d ? new Date(d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  switch (b.status){
    case 'aangevraagd': return {
      label: 'Al aangevraagd',
      uitleg: `${b.naam_aanvrager ? 'door ' + b.naam_aanvrager + ', ' : ''}wacht op bestelling door de coördinator`
    };
    case 'besteld': return {
      label: 'Besteld',
      uitleg: `${b.besteld_op ? 'op ' + datum(b.besteld_op) + ', ' : ''}onderweg naar school`
    };
    case 'binnen': return {
      label: 'Op school',
      uitleg: 'bekijk het in Boeken zoeken'
    };
    case 'afgewezen': return {
      label: 'Niet leverbaar',
      uitleg: 'eerder aangevraagd, maar kon niet besteld worden'
    };
    default: return { label: b.status || 'Onbekend', uitleg: '' };
  }
}

function showMatches(containerId, matches, kop = 'Lijkt al op de lijst te staan:'){
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!matches.length){ el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  el.innerHTML = escapeHtml(kop) + matches.slice(0,4).map(b => {
    const info = matchStatusInfo(b);
    const statusTag = `<span class="tag status-${escapeHtml(b.status || '')}">${escapeHtml(info.label)}</span>`;
    const uitleg = info.uitleg ? ` <span class="match-uitleg">— ${escapeHtml(info.uitleg)}</span>` : '';
    // Alleen boeken die binnen zijn staan in Boeken zoeken, dus alleen die zijn klikbaar
    const titel = b.status === 'binnen'
      ? `<span class="match-item-link" data-titel="${escapeHtml(b.titel)}">${escapeHtml(b.titel)}</span>`
      : `<strong>${escapeHtml(b.titel)}</strong>`;
    return `<div class="match-item">${statusTag} ${titel}${uitleg}</div>`;
  }).join('');
  el.querySelectorAll('.match-item-link').forEach(item => {
    item.addEventListener('click', () => goToZoekenMetTitel(item.dataset.titel));
  });
}

function goToZoekenMetTitel(titel){
  document.querySelector('nav.tabs button[data-tab="zoeken"]')?.click();
  const input = document.getElementById('zoek-input');
  if (input){
    input.value = titel;
    renderZoekLijst();
  }
}

// ISBN- en titelcheck worden samen bijgewerkt: een boek dat al onder het ISBN
// gemeld wordt, komt niet nog een keer onder de titel te staan.
function updateMatches(){
  const isbnVal = (document.getElementById('isbn')?.value || '').trim().toLowerCase();
  const titelVal = (document.getElementById('titel')?.value || '').trim().toLowerCase();

  const isbnMatches = isbnVal.length >= 3
    ? allBooksCache.filter(b => b.isbn && b.isbn.toLowerCase().includes(isbnVal))
    : [];
  const alGemeld = new Set(isbnMatches.map(b => b.id));
  const titelMatches = titelVal.length >= 3
    ? allBooksCache.filter(b => b.titel && b.titel.toLowerCase().includes(titelVal) && !alGemeld.has(b.id))
    : [];

  showMatches('isbn-match', isbnMatches, 'Dit boek staat al in het systeem:');
  showMatches('titel-match', titelMatches);
}

const checkTitelMatch = debounce(updateMatches, 350);
const checkIsbnMatch = debounce(updateMatches, 350);

// Automatisch ISBN opzoeken via Google Books API (met Open Library fallback).
// Hoofdroute: Edge Function "zoek-isbn", die Google Books aanroept met onze eigen API key
// (als secret op Supabase, dus niet in de broncode). Keyless Google deelt één wereldwijd
// dagquotum en geeft meestal 429; dat blijft alleen als noodroute over.

// Bibliotheektitels opschonen: "Een vorig leven / druk 1" → "Een vorig leven",
// "Dolfje Weerwolfje; Dolfje Weerwolfje 1" → "Dolfje Weerwolfje".
function schoonTitelOp(titel){
  const clean = String(titel || '')
    .split(/\s+\/\s+/)[0]
    .split(/\s*;\s*/)[0]
    .replace(/[\s.,:;]+$/, '')
    .trim();
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

// Centrale functie om online metadata op te halen voor een ISBN
async function fetchBookMetadataOnline(isbn){
  const meta = await zoekBoekMetadataOnline(isbn);
  if (meta) meta.title = schoonTitelOp(meta.title);
  return meta && meta.title ? meta : null;
}

async function zoekBoekMetadataOnline(isbn){
  if (!isbn) return null;
  const cleanIsbn = String(isbn).replace(/\D/g, '');
  if (cleanIsbn.length !== 10 && cleanIsbn.length !== 13) return null;

  // 1. Edge Function met eigen Google Books key
  try {
    const { data, error } = await realClient.functions.invoke('zoek-isbn', { body: { isbn: cleanIsbn } });
    if (!error && data && data.gevonden){
      return {
        title: data.title,
        author: data.author,
        coverUrl: data.coverUrl,
        source: data.source,
        price: data.price != null ? Number(data.price) : null
      };
    }
  } catch(e){
    console.warn('zoek-isbn functie niet bereikbaar:', e);
  }

  // 2. Noodroute: Google Books zonder key
  try {
    const res = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:${cleanIsbn}`);
    if (res.ok){
      const data = await res.json();
      if (data.items && data.items.length > 0){
        const item = data.items[0];
        const info = item.volumeInfo || {};
        const title = info.title || '';
        const author = (info.authors && info.authors.length) ? info.authors.join(', ') : '';
        let coverUrl = null;
        if (info.imageLinks){
          coverUrl = info.imageLinks.thumbnail || info.imageLinks.smallThumbnail || null;
          if (coverUrl && coverUrl.startsWith('http://')){
            coverUrl = coverUrl.replace('http://', 'https://');
          }
        }
        let price = null;
        const sale = item.saleInfo;
        if (sale?.retailPrice?.amount) price = Number(sale.retailPrice.amount);
        else if (sale?.listPrice?.amount) price = Number(sale.listPrice.amount);

        if (title){
          return { title, author, coverUrl, source: 'google', price };
        }
      }
    }
  } catch(e){
    console.warn('Google Books lookup fout:', e);
  }

  // 3. Noodroute: Open Library
  try {
    const olRes = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&jscmd=data&format=json`);
    if (olRes.ok){
      const boek = (await olRes.json())[`ISBN:${cleanIsbn}`];
      if (boek && boek.title){
        const author = (boek.authors || []).map(a => a.name).join(', ');
        const coverUrl = (boek.cover && (boek.cover.small || boek.cover.medium)) || null;
        return { title: boek.title, author, coverUrl, source: 'openlibrary', price: null };
      }
    }
  } catch(olErr){
    console.warn('OpenLibrary lookup fout:', olErr);
  }

  return null;
}

function updateBolButton(isbn){
  const btn = document.getElementById('btn-bol-prijs');
  if (!btn) return;
  const cijfers = String(isbn || '').replace(/\D/g, '');
  if (cijfers.length === 13){
    btn.href = `https://www.bol.com/nl/nl/s/?searchtext=${cijfers}`;
    btn.style.display = 'inline-flex';
  } else {
    btn.style.display = 'none';
  }
}

async function lookupIsbnGoogleBooks(isbn){
  if (!isbn || isbn.length !== 13) return;
  updateBolButton(isbn);

  const statusEl = document.getElementById('isbn-lookup-status');
  if (statusEl){
    statusEl.textContent = 'Gegevens ophalen voor ISBN ' + isbn + '…';
    statusEl.style.color = 'var(--ink-soft)';
    statusEl.style.display = 'block';
  }

  const meta = await fetchBookMetadataOnline(isbn);
  if (meta && meta.title){
    const titelInput = document.getElementById('titel');
    const auteurInput = document.getElementById('auteur');
    const prijsInput = document.getElementById('prijs');
    const hintEl = document.getElementById('prijs-richtprijs-hint');

    if (titelInput && (!titelInput.value || titelInput.value.trim() === '')){
      titelInput.value = meta.title;
      checkTitelMatch();
    }
    if (auteurInput && (!auteurInput.value || auteurInput.value.trim() === '') && meta.author){
      auteurInput.value = meta.author;
    }
    if (prijsInput && meta.price != null && (!prijsInput.value || prijsInput.value.trim() === '')){
      prijsInput.value = formatBedrag(meta.price);
      if (hintEl){
        hintEl.textContent = `💡 Richtprijs automatisch ingevuld op basis van de vaste boekenprijs (€ ${formatBedrag(meta.price)}). Pas gerust aan indien nodig.`;
        hintEl.style.display = 'block';
      }
    }

    if (statusEl){
      let statusTekst = `✓ Boek gevonden: "${meta.title}"` + (meta.author ? ` door ${meta.author}` : '');
      if (meta.price != null){
        statusTekst += ` · Richtprijs: € ${formatBedrag(meta.price)}`;
      }
      statusEl.textContent = statusTekst;
      statusEl.style.color = 'var(--green)';
      setTimeout(() => { statusEl.style.display = 'none'; }, 7000);
    }
  } else {
    if (statusEl){
      statusEl.textContent = 'Geen titel online gevonden voor dit ISBN; vul titel en auteur handmatig in.';
      statusEl.style.color = 'var(--ink-soft)';
      setTimeout(() => { statusEl.style.display = 'none'; }, 5000);
    }
  }
}

document.getElementById('isbn')?.addEventListener('input', e => {
  const cijfers = e.target.value.replace(/\D/g, '').slice(0, 13);
  if (cijfers !== e.target.value) e.target.value = cijfers;
  updateBolButton(cijfers);
  if (cijfers.length < 13){
    const hintEl = document.getElementById('prijs-richtprijs-hint');
    if (hintEl && !cijfers) hintEl.style.display = 'none';
  }
  if (/^\d{13}$/.test(cijfers)){
    document.getElementById('isbn-error').style.display = 'none';
    lookupIsbnGoogleBooks(cijfers);
  }
});
document.getElementById('titel')?.addEventListener('input', checkTitelMatch);
document.getElementById('isbn')?.addEventListener('input', checkIsbnMatch);

// ---------- Camera Barcode Scanner (Boek Aanvragen) ----------
let html5QrCodeScanner = null;

function openBarcodeScanner(){
  const modal = document.getElementById('scanner-modal');
  if (!modal) return;
  modal.classList.add('open');
  document.body.style.overflow = 'hidden';

  if (typeof Html5Qrcode === 'undefined'){
    alert('Barcode scanner bibliotheek is nog aan het laden. Probeer het over enkele seconden opnieuw.');
    closeBarcodeScanner();
    return;
  }

  const readerDiv = document.getElementById('scanner-reader');
  if (!readerDiv) return;

  try {
    html5QrCodeScanner = new Html5Qrcode('scanner-reader');
    const config = { fps: 10, qrbox: { width: 250, height: 160 } };

    html5QrCodeScanner.start(
      { facingMode: 'environment' },
      config,
      (decodedText) => {
        // Barcode gevonden
        const cleanDigits = decodedText.replace(/\D/g, '');
        if (cleanDigits.length === 13){
          const isbnInp = document.getElementById('isbn');
          if (isbnInp){
            isbnInp.value = cleanDigits;
            isbnInp.dispatchEvent(new Event('input'));
          }
          closeBarcodeScanner();
        }
      },
      (errorMessage) => {
        // Scan poging zonder match (normaal bij continu scannen)
      }
    ).catch(err => {
      console.warn('Camera kon niet starten:', err);
      // Toon melding maar laat het dialoogvenster netjes open zodat de gebruiker zelf kan sluiten
      const reader = document.getElementById('scanner-reader');
      if (reader){
        reader.innerHTML = `<div style="padding:20px; text-align:center; color:#fff; font-size:13px;">Camera niet beschikbaar of geen toestemming gegeven.<br><br>Sluit dit venster om het ISBN handmatig in te voeren.</div>`;
      }
    });
  } catch(e) {
    console.error('Fout bij initialiseren van scanner:', e);
  }
}

function closeBarcodeScanner(){
  // 1. Sluit altijd DIRECT het dialoogvenster
  const modal = document.getElementById('scanner-modal');
  if (modal){
    modal.classList.remove('open');
    document.body.style.overflow = '';
  }

  // 2. Stop en ruim de scanner veilig op
  if (html5QrCodeScanner){
    try {
      html5QrCodeScanner.stop().catch(() => {}).finally(() => {
        try { html5QrCodeScanner.clear(); } catch(e){}
        html5QrCodeScanner = null;
      });
    } catch(err){
      try { html5QrCodeScanner.clear(); } catch(e){}
      html5QrCodeScanner = null;
    }
  }
}

document.getElementById('btn-scan-isbn')?.addEventListener('click', openBarcodeScanner);
document.getElementById('scanner-close-btn')?.addEventListener('click', closeBarcodeScanner);
document.getElementById('scanner-backdrop')?.addEventListener('click', closeBarcodeScanner);
document.getElementById('scanner-cancel-btn')?.addEventListener('click', closeBarcodeScanner);

// ==========================================================================
// Coördinator: Boeken Toevoegen & Importeren (Scanner, Foto's, Excel, Bulk)
// ==========================================================================

let coordImportQueue = [];
let cameraScannerInstance = null;
let cameraScanningActive = false;
let lastScannedIsbnTimes = {};

// Centrale scan-wachtrij in Supabase (voor mobiel -> pc overdracht)
let scanWachtrijTableExists = true;
let scanWachtrijCache = [];
let remoteUpdateTimer = null;

async function fetchScanWachtrij(){
  if (!scanWachtrijTableExists || !coordUnlocked) return [];
  try {
    const { data, error } = await realClient
      .from('scan_wachtrij')
      .select('*')
      .order('created_at', { ascending: true });

    if (error){
      if (error.code === 'PGRST205' || String(error.message).includes('scan_wachtrij')){
        scanWachtrijTableExists = false;
        console.warn('Tabel scan_wachtrij bestaat nog niet in Supabase (voer migratie_scan_wachtrij.sql uit).');
      }
      return [];
    }
    scanWachtrijTableExists = true;
    scanWachtrijCache = data || [];
    return scanWachtrijCache;
  } catch (err){
    console.warn('Fout bij ophalen van scan_wachtrij:', err);
    return [];
  }
}

async function updateScanQueueBanner(){
  const tabBadge = document.getElementById('coord-tab-badge');
  const banner = document.getElementById('coord-scan-queue-banner');
  const badge = document.getElementById('scan-queue-badge');
  const desc = document.getElementById('scan-queue-desc');
  const actionBtn = document.getElementById('btn-open-scan-queue');

  const rows = await fetchScanWachtrij();
  const count = rows ? rows.length : 0;

  // 1. Altijd de navigatietab badge bijwerken (zichtbaar op élk scherm op PC)
  if (tabBadge){
    if (count > 0){
      tabBadge.textContent = String(count);
      tabBadge.style.display = 'inline-flex';
    } else {
      tabBadge.style.display = 'none';
    }
  }

  // 2. Banner in het Coördinator tabblad
  if (!banner) return;
  if (count > 0){
    banner.style.display = 'flex';
    if (badge){
      badge.textContent = `${count} ${count === 1 ? 'boek' : 'boeken'}`;
    }
    if (desc){
      if (!coordUnlocked){
        desc.textContent = `${count === 1 ? 'Dit boek is' : 'Deze boeken zijn'} gescand met de mobiele camera. Ontgrendel hieronder om de categorieën toe te wijzen en definitief toe te voegen.`;
      } else {
        desc.textContent = `${count === 1 ? 'Dit boek is' : 'Deze boeken zijn'} gescand met de mobiele camera. Open de wachtrij om categorieën en thema's toe te wijzen.`;
      }
    }
    if (actionBtn){
      if (!coordUnlocked){
        actionBtn.textContent = '🔒 Ontgrendel om te bekijken';
      } else {
        actionBtn.textContent = '👉 Nu bekijken & categoriseren';
      }
    }
  } else {
    banner.style.display = 'none';
  }
}

async function syncAddBookToRemoteQueue(book){
  if (!scanWachtrijTableExists) return null;
  try {
    const record = {
      isbn: book.isbn || null,
      titel: book.titel || null,
      auteur: book.auteur || null,
      prijs: book.prijs || null,
      categorie: book.categorie || null,
      groep: book.categorie === 'Groep' ? (book.thema || null) : null,
      jeelo_thema: book.categorie === 'Jeelo' ? (book.thema || null) : null,
      overig_thema: book.categorie === 'Overig' ? (book.thema || null) : null,
      kleuters_thema: book.categorie === 'Kleuters' ? (book.thema || null) : null,
      cover_url: book.coverUrl || null,
      status: book.status || 'binnen',
      gescand_door: 'Mobiel'
    };
    const { data, error } = await realClient
      .from('scan_wachtrij')
      .insert([record])
      .select();

    if (!error && data && data.length > 0){
      book.remoteQueueId = data[0].id;
      updateScanQueueBanner();
      return data[0].id;
    }
  } catch (err){
    console.warn('Fout bij opslaan in centrale scan_wachtrij:', err);
  }
  return null;
}

async function syncUpdateBookInRemoteQueue(book){
  if (!scanWachtrijTableExists || !book.remoteQueueId) return;
  try {
    await realClient
      .from('scan_wachtrij')
      .update({
        titel: book.titel || null,
        auteur: book.auteur || null,
        isbn: book.isbn || null,
        prijs: book.prijs || null,
        categorie: book.categorie || null,
        groep: book.categorie === 'Groep' ? (book.thema || null) : null,
        jeelo_thema: book.categorie === 'Jeelo' ? (book.thema || null) : null,
        overig_thema: book.categorie === 'Overig' ? (book.thema || null) : null,
        kleuters_thema: book.categorie === 'Kleuters' ? (book.thema || null) : null,
        cover_url: book.coverUrl || null,
        status: book.status || 'binnen'
      })
      .eq('id', book.remoteQueueId);
  } catch (err){
    console.warn('Fout bij bijwerken in centrale scan_wachtrij:', err);
  }
}

function debouncedSyncUpdateRemoteBook(book){
  if (!book || !book.remoteQueueId || !scanWachtrijTableExists) return;
  clearTimeout(remoteUpdateTimer);
  remoteUpdateTimer = setTimeout(() => {
    syncUpdateBookInRemoteQueue(book);
  }, 600);
}

async function syncRemoveBookFromRemoteQueue(remoteId){
  if (!scanWachtrijTableExists || !remoteId) return;
  try {
    await realClient
      .from('scan_wachtrij')
      .delete()
      .eq('id', remoteId);
    updateScanQueueBanner();
  } catch (err){
    console.warn('Fout bij verwijderen uit centrale scan_wachtrij:', err);
  }
}

async function clearScanWachtrijRemote(){
  if (!scanWachtrijTableExists) return;
  try {
    await realClient
      .from('scan_wachtrij')
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000');
    scanWachtrijCache = [];
    updateScanQueueBanner();
  } catch (err){
    console.warn('Fout bij leegmaken van centrale scan_wachtrij:', err);
  }
}

async function syncImportQueueFromRemote(){
  if (!scanWachtrijTableExists) return;
  const rows = await fetchScanWachtrij();
  if (!rows || rows.length === 0) return;

  let addedCount = 0;
  rows.forEach(r => {
    const cleanIsbn = r.isbn ? String(r.isbn).replace(/\D/g, '') : '';
    const exists = coordImportQueue.some(b => 
      (b.remoteQueueId && b.remoteQueueId === r.id) ||
      (cleanIsbn && b.isbn && b.isbn === cleanIsbn)
    );
    if (!exists){
      let thema = '';
      if (r.categorie === 'Groep') thema = r.groep || '';
      else if (r.categorie === 'Kleuters') thema = r.kleuters_thema || '';
      else if (r.categorie === 'Jeelo') thema = r.jeelo_thema || '';
      else if (r.categorie === 'Overig') thema = r.overig_thema || '';

      coordImportQueue.push({
        id: 'remote_' + r.id,
        remoteQueueId: r.id,
        isbn: cleanIsbn,
        titel: r.titel || '',
        auteur: r.auteur || '',
        prijs: r.prijs || null,
        categorie: r.categorie || '',
        thema: thema,
        status: r.status || 'binnen',
        opmerking: r.opmerking || null,
        coverUrl: r.cover_url || null,
        isDuplicate: checkBookExistsInDatabase(cleanIsbn, r.titel),
        lookupDone: Boolean(r.titel),
        source: 'camera'
      });
      addedCount++;
    }
  });

  if (addedCount > 0){
    renderImportQueue();
    updateCameraSessionSummary();
  }
}

async function loadScanQueueIntoImportModal(){
  if (!coordUnlocked){
    const passInp = document.getElementById('coord-email');
    if (passInp){
      passInp.focus();
      passInp.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return;
  }
  await openCoordImportModal();
  await syncImportQueueFromRemote();
  renderImportQueue();
  setTimeout(() => {
    const tableWrap = document.getElementById('import-table-wrap');
    if (tableWrap){
      tableWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, 350);
}

function updateCameraSessionSummary(){
  const summaryWrap = document.getElementById('camera-session-summary');
  const countEl = document.getElementById('camera-session-count');
  const listEl = document.getElementById('camera-session-list');
  if (!summaryWrap || !listEl) return;

  const count = coordImportQueue.length;
  if (countEl) countEl.textContent = String(count);

  if (count === 0){
    summaryWrap.style.display = 'none';
    listEl.innerHTML = '';
    return;
  }

  summaryWrap.style.display = 'block';
  const reversed = [...coordImportQueue].reverse();
  listEl.innerHTML = reversed.map((item, rIdx) => {
    const origIdx = coordImportQueue.length - 1 - rIdx;
    const coverHtml = item.coverUrl
      ? `<img src="${escapeHtml(item.coverUrl)}" alt="">`
      : `<div style="width:28px; height:38px; background:var(--line-soft); border-radius:3px; display:flex; align-items:center; justify-content:center; font-size:12px;">📖</div>`;

    return `
      <div class="scan-mobile-item">
        ${coverHtml}
        <div class="scan-info">
          <div class="scan-title">${escapeHtml(item.titel || 'Gegevens ophalen…')}</div>
          <div class="scan-meta">${escapeHtml(item.isbn || 'Geen ISBN')}${item.auteur ? ' · ' + escapeHtml(item.auteur) : ''}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-remove-idx="${origIdx}" style="color:var(--red); padding:2px 6px;" title="Verwijderen">✕</button>
      </div>
    `;
  }).join('');
}

// Web Audio API feedback bij geslaagde barcode-scan
function playBarcodeBeep(){
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime); // A5 toon
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.12);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
  } catch(e){}
}

function getThemaListForCat(cat){
  if (cat === 'Groep') return GROEPEN;
  if (cat === 'Kleuters') return KLEUTERS_THEMAS;
  if (cat === 'Jeelo') return JEELO_THEMAS;
  if (cat === 'Overig') return OVERIGE_THEMAS;
  return [];
}

function getSelectedDefaultThema(){
  const cat = document.getElementById('import-default-cat')?.value;
  if (!cat) return '';
  const sel = document.getElementById('import-default-thema');
  if (!sel) return '';
  if (sel.value === ANDERS){
    return document.getElementById('import-default-thema-anders')?.value.trim() || '';
  }
  return sel.value;
}

function setupCoordImportDefaults(){
  const catSelect = document.getElementById('import-default-cat');
  const themaWrap = document.getElementById('import-default-thema-wrap');
  const themaSelect = document.getElementById('import-default-thema');
  const andersInput = document.getElementById('import-default-thema-anders');

  if (!catSelect || !themaSelect) return;

  function updateThemaOptions(){
    const cat = catSelect.value;
    if (!cat){
      if (themaWrap) themaWrap.style.display = 'none';
      return;
    }
    if (themaWrap) themaWrap.style.display = 'flex';
    const list = getThemaListForCat(cat);
    const hasAnders = cat === 'Overig' || cat === 'Kleuters';

    themaSelect.innerHTML = `<option value="">(Kies thema)</option>` +
      list.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('') +
      (hasAnders ? `<option value="${ANDERS}">Anders, namelijk…</option>` : '');

    if (andersInput) andersInput.style.display = 'none';
  }

  catSelect.onchange = updateThemaOptions;
  themaSelect.onchange = () => {
    if (andersInput){
      andersInput.style.display = themaSelect.value === ANDERS ? 'inline-block' : 'none';
      if (themaSelect.value === ANDERS) andersInput.focus();
    }
  };
  updateThemaOptions();
}

function checkBookExistsInDatabase(isbn, titel){
  if (!allBooksCache || !allBooksCache.length) return false;
  if (isbn){
    const clean = String(isbn).replace(/\D/g, '');
    if (clean && allBooksCache.some(b => b.isbn && b.isbn.replace(/\D/g, '') === clean)){
      return true;
    }
  }
  if (titel && titel.trim().length >= 4){
    const norm = titel.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (allBooksCache.some(b => b.titel && b.titel.toLowerCase().replace(/[^a-z0-9]/g, '') === norm)){
      return true;
    }
  }
  return false;
}

function addBookToImportQueue(data, onDoneCallback){
  const cleanIsbn = data.isbn ? String(data.isbn).replace(/\D/g, '') : '';

  // Controleer of ISBN al in de huidige wachtrij staat
  if (cleanIsbn && coordImportQueue.some(b => b.isbn && b.isbn === cleanIsbn)){
    if (onDoneCallback) onDoneCallback(coordImportQueue.find(b => b.isbn === cleanIsbn));
    return;
  }

  const defaultStatus = document.getElementById('import-default-status')?.value || 'binnen';
  const defaultCat = document.getElementById('import-default-cat')?.value || '';
  const defaultThema = getSelectedDefaultThema();

  const isDuplicate = checkBookExistsInDatabase(cleanIsbn, data.titel);

  const shouldLookup = cleanIsbn && (cleanIsbn.length === 13 || cleanIsbn.length === 10) && (!data.titel || !data.auteur || data.prijs == null);

  const newBook = {
    id: 'tmp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
    isbn: cleanIsbn,
    titel: data.titel || '',
    auteur: data.auteur || '',
    prijs: data.prijs || null,
    categorie: data.categorie !== undefined ? data.categorie : defaultCat,
    thema: data.thema !== undefined ? data.thema : (data.categorie ? '' : defaultThema),
    status: data.status || defaultStatus,
    opmerking: data.opmerking || null,
    coverUrl: data.coverUrl || null,
    isDuplicate: isDuplicate,
    lookupDone: !shouldLookup,
    isSearching: !!shouldLookup,
    lookupFailed: false,
    source: data.source || null
  };

  coordImportQueue.push(newBook);
  renderImportQueue();
  updateCameraSessionSummary();

  // Bewaar direct in de centrale scan-wachtrij in Supabase
  syncAddBookToRemoteQueue(newBook);

  // Als er wel een ISBN is: haal online metadata op
  if (shouldLookup){
    fetchBookMetadataOnline(cleanIsbn).then(meta => {
      newBook.isSearching = false;
      newBook.lookupDone = true;
      if (meta){
        if (meta.title && (!newBook.titel || newBook.titel === 'Naamloos boek')) newBook.titel = meta.title;
        if (meta.author && !newBook.auteur) newBook.auteur = meta.author;
        if (meta.coverUrl && !newBook.coverUrl) newBook.coverUrl = meta.coverUrl;
        if (meta.price != null && !newBook.prijs) newBook.prijs = meta.price;
        newBook.isDuplicate = checkBookExistsInDatabase(cleanIsbn, newBook.titel);
        syncUpdateBookInRemoteQueue(newBook);
      } else {
        newBook.lookupFailed = true;
      }
      renderImportQueue();
      updateCameraSessionSummary();
      if (onDoneCallback) onDoneCallback(newBook);
    }).catch(() => {
      newBook.isSearching = false;
      newBook.lookupDone = true;
      newBook.lookupFailed = true;
      renderImportQueue();
      if (onDoneCallback) onDoneCallback(newBook);
    });
  } else {
    if (onDoneCallback) onDoneCallback(newBook);
  }
}

async function lookupQueueRowIsbn(idx){
  if (isNaN(idx) || !coordImportQueue[idx]) return;
  const item = coordImportQueue[idx];
  const cleanIsbn = String(item.isbn || '').replace(/\D/g, '');
  if (cleanIsbn.length !== 10 && cleanIsbn.length !== 13){
    alert('Voer eerst een geldig 10- of 13-cijferig ISBN in.');
    return;
  }
  item.isbn = cleanIsbn;
  item.isSearching = true;
  item.lookupFailed = false;
  renderImportQueue();

  try {
    const meta = await fetchBookMetadataOnline(cleanIsbn);
    item.isSearching = false;
    item.lookupDone = true;
    if (meta){
      if (meta.title) item.titel = meta.title;
      if (meta.author) item.auteur = meta.author;
      if (meta.coverUrl) item.coverUrl = meta.coverUrl;
      if (meta.price != null) item.prijs = meta.price;
      item.isDuplicate = checkBookExistsInDatabase(cleanIsbn, item.titel);
      syncUpdateBookInRemoteQueue(item);
    } else {
      item.lookupFailed = true;
    }
  } catch(e){
    console.warn('Fout bij tabel lookup:', e);
    item.isSearching = false;
    item.lookupDone = true;
    item.lookupFailed = true;
  }
  renderImportQueue();
  updateCameraSessionSummary();
}

function renderImportQueue(){
  const count = coordImportQueue.length;
  const countEl = document.getElementById('import-queue-count');
  const footerCountEl = document.getElementById('import-footer-count');
  const emptyStateEl = document.getElementById('import-empty-state');
  const tableWrapEl = document.getElementById('import-table-wrap');
  const tbody = document.getElementById('import-table-tbody');
  const clearBtn = document.getElementById('btn-clear-import-queue');
  const submitBtn = document.getElementById('btn-submit-coord-import');

  if (countEl) countEl.textContent = String(count);
  if (footerCountEl) footerCountEl.textContent = `${count} ${count === 1 ? 'boek' : 'boeken'}`;

  if (count === 0){
    if (emptyStateEl) emptyStateEl.style.display = 'block';
    if (tableWrapEl) tableWrapEl.style.display = 'none';
    if (clearBtn) clearBtn.style.display = 'none';
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '✓ Boeken definitief toevoegen'; }
    if (tbody) tbody.innerHTML = '';
    return;
  }

  if (emptyStateEl) emptyStateEl.style.display = 'none';
  if (tableWrapEl) tableWrapEl.style.display = 'block';
  if (clearBtn) clearBtn.style.display = 'inline-flex';
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = `✓ ${count} ${count === 1 ? 'boek' : 'boeken'} definitief toevoegen`;
  }

  if (!tbody) return;

  tbody.innerHTML = coordImportQueue.map((item, index) => {
    const coverHtml = item.coverUrl
      ? `<img src="${escapeHtml(item.coverUrl)}" alt="" class="import-thumb">`
      : `<div class="import-thumb-placeholder">📖</div>`;

    const dupBadge = item.isDuplicate
      ? `<div style="margin-top:3px;"><span class="badge-duplicate" title="Dit boek staat al in de catalogus van de school">⚠️ Al in catalogus</span></div>`
      : '';

    const catOptions = ['Groep', 'Kleuters', 'Jeelo', 'Overig'].map(c =>
      `<option value="${c}" ${item.categorie === c ? 'selected' : ''}>${c}</option>`
    ).join('');

    const statusOptions = [
      { val: 'binnen', label: 'Binnen (op school)' },
      { val: 'aangevraagd', label: 'Aangevraagd' },
      { val: 'besteld', label: 'Besteld' }
    ].map(s => `<option value="${s.val}" ${item.status === s.val ? 'selected' : ''}>${s.label}</option>`).join('');

    const themaList = getThemaListForCat(item.categorie);
    const themaSelectHtml = themaList.length > 0
      ? `<select data-idx="${index}" data-field="thema" style="margin-top:4px;">
           <option value="">(Kies thema/groep)</option>
           ${themaList.map(t => `<option value="${escapeHtml(t)}" ${item.thema === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
         </select>`
      : `<input type="text" data-idx="${index}" data-field="thema" placeholder="Thema..." value="${escapeHtml(item.thema || '')}" style="margin-top:4px;">`;

    let statusHint = '';
    if (item.isSearching){
      statusHint = '<span style="font-size:11px; color:var(--ink-soft); display:block; margin-top:2px;">⏳ Gegevens ophalen…</span>';
    } else if (item.lookupFailed && !item.titel){
      statusHint = '<span style="font-size:11px; color:var(--ink-soft); display:block; margin-top:2px;">(Geen online titel gevonden)</span>';
    }

    return `
      <tr data-book-id="${item.id}">
        <td style="color:var(--ink-soft); font-size:11px; text-align:center;">${index + 1}</td>
        <td>${coverHtml}</td>
        <td>
          <div style="display:flex; gap:3px; align-items:center;">
            <input type="text" data-idx="${index}" data-field="isbn" value="${escapeHtml(item.isbn || '')}" placeholder="ISBN..." style="font-family:monospace; font-size:12px; flex:1; min-width:105px;">
            <button type="button" class="btn btn-neutral btn-sm btn-row-lookup" data-lookup-idx="${index}" title="Zoek gegevens online op voor dit ISBN" style="padding:4px 6px; font-size:11px; flex-shrink:0;">🔍</button>
          </div>
          ${dupBadge}
        </td>
        <td>
          <input type="text" data-idx="${index}" data-field="titel" value="${escapeHtml(item.titel || '')}" placeholder="Titel van het boek *" required style="font-weight:600;">
          ${statusHint}
        </td>
        <td>
          <input type="text" data-idx="${index}" data-field="auteur" value="${escapeHtml(item.auteur || '')}" placeholder="Auteur...">
        </td>
        <td>
          <select data-idx="${index}" data-field="categorie">
            <option value="" ${!item.categorie ? 'selected' : ''}>(geen categorie)</option>
            ${catOptions}
          </select>
          ${item.categorie ? themaSelectHtml : ''}
        </td>
        <td>
          <input type="text" data-idx="${index}" data-field="prijs" value="${item.prijs ? formatPrijs(item.prijs) : ''}" placeholder="€ 0,00" style="text-align:right;">
        </td>
        <td>
          <select data-idx="${index}" data-field="status">
            ${statusOptions}
          </select>
        </td>
        <td style="text-align:center;">
          <button type="button" class="btn btn-ghost btn-sm" data-remove-idx="${index}" style="color:var(--red); padding:4px 8px;" title="Verwijderen uit lijst">✕</button>
        </td>
      </tr>
    `;
  }).join('');
}

// Event delegation voor inline bewerkingen en verwijderen in de tabel
document.getElementById('import-table-tbody')?.addEventListener('input', e => {
  const target = e.target;
  const idx = parseInt(target.getAttribute('data-idx'), 10);
  const field = target.getAttribute('data-field');
  if (isNaN(idx) || !coordImportQueue[idx] || !field) return;

  if (field === 'prijs'){
    coordImportQueue[idx].prijs = target.value ? parsePrijs(target.value) : null;
  } else {
    coordImportQueue[idx][field] = target.value;
  }
  if (field === 'isbn' || field === 'titel'){
    coordImportQueue[idx].isDuplicate = checkBookExistsInDatabase(coordImportQueue[idx].isbn, coordImportQueue[idx].titel);
  }
  if (field === 'isbn'){
    const digits = target.value.replace(/\D/g, '');
    if ((/^\d{13}$/.test(digits) || (/^\d{10}$/.test(digits) && !digits.startsWith('978') && !digits.startsWith('979'))) && !coordImportQueue[idx].isSearching){
      coordImportQueue[idx].isbn = digits;
      lookupQueueRowIsbn(idx);
      return;
    }
  }
  debouncedSyncUpdateRemoteBook(coordImportQueue[idx]);
});

document.getElementById('import-table-tbody')?.addEventListener('change', e => {
  const target = e.target;
  const idx = parseInt(target.getAttribute('data-idx'), 10);
  const field = target.getAttribute('data-field');
  if (isNaN(idx) || !coordImportQueue[idx] || !field) return;

  coordImportQueue[idx][field] = target.value;
  if (field === 'categorie'){
    // Her-render zodat thema opties direct mee veranderen
    coordImportQueue[idx].thema = '';
    renderImportQueue();
  } else if (field === 'isbn'){
    const digits = target.value.replace(/\D/g, '');
    if ((digits.length === 10 || digits.length === 13) && !coordImportQueue[idx].isSearching && !coordImportQueue[idx].titel){
      coordImportQueue[idx].isbn = digits;
      lookupQueueRowIsbn(idx);
      return;
    }
  }
  debouncedSyncUpdateRemoteBook(coordImportQueue[idx]);
});

document.getElementById('import-table-tbody')?.addEventListener('click', e => {
  const lookupBtn = e.target.closest('[data-lookup-idx]');
  if (lookupBtn){
    const idx = parseInt(lookupBtn.getAttribute('data-lookup-idx'), 10);
    lookupQueueRowIsbn(idx);
    return;
  }

  const btn = e.target.closest('[data-remove-idx]');
  if (!btn) return;
  const idx = parseInt(btn.getAttribute('data-remove-idx'), 10);
  if (!isNaN(idx) && coordImportQueue[idx]){
    const removed = coordImportQueue.splice(idx, 1)[0];
    if (removed && removed.remoteQueueId){
      syncRemoveBookFromRemoteQueue(removed.remoteQueueId);
    }
    renderImportQueue();
    updateCameraSessionSummary();
  }
});

// Toepassen van batch-instellingen op alle boeken
document.getElementById('btn-apply-batch-settings')?.addEventListener('click', () => {
  if (!coordImportQueue.length) return;
  const status = document.getElementById('import-default-status')?.value || 'binnen';
  const cat = document.getElementById('import-default-cat')?.value || '';
  const thema = getSelectedDefaultThema();

  coordImportQueue.forEach(b => {
    b.status = status;
    if (cat) {
      b.categorie = cat;
      b.thema = thema;
    }
    if (b.remoteQueueId){
      debouncedSyncUpdateRemoteBook(b);
    }
  });
  renderImportQueue();
});

// Lijst leegmaken
document.getElementById('btn-clear-import-queue')?.addEventListener('click', async () => {
  if (!coordImportQueue.length) return;
  if (confirm('Weet je zeker dat je alle klaargezette boeken uit de lijst wilt wissen?')){
    coordImportQueue = [];
    await clearScanWachtrijRemote();
    renderImportQueue();
    updateCameraSessionSummary();
  }
});

// --- Live Camera Scanner Logica ---
async function startCameraScanner(){
  if (typeof Html5Qrcode === 'undefined'){
    alert('Barcode scanner bibliotheek is nog aan het laden. Probeer het opnieuw.');
    return;
  }
  const readerContainer = document.getElementById('import-camera-container');
  if (readerContainer) readerContainer.style.display = 'block';

  try {
    if (cameraScannerInstance){
      try { await cameraScannerInstance.stop(); } catch(e){}
      cameraScannerInstance = null;
    }

    cameraScannerInstance = new Html5Qrcode('import-camera-reader');
    cameraScanningActive = true;
    updateCameraStatusUI();

    const config = {
      fps: 12,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
        return {
          width: Math.floor(minEdge * 0.85),
          height: Math.floor(minEdge * 0.55)
        };
      }
    };

    await cameraScannerInstance.start(
      { facingMode: 'environment' },
      config,
      (decodedText) => {
        const cleanDigits = decodedText.replace(/\D/g, '');
        if (cleanDigits.length === 13 || cleanDigits.length === 10){
          const now = Date.now();
          if (lastScannedIsbnTimes[cleanDigits] && (now - lastScannedIsbnTimes[cleanDigits] < 2200)){
            return;
          }
          lastScannedIsbnTimes[cleanDigits] = now;
          playBarcodeBeep();

          const noticeEl = document.getElementById('camera-last-scanned');
          const lastIsbnEl = document.getElementById('camera-last-isbn');
          const lastTitleEl = document.getElementById('camera-last-title');
          if (noticeEl){
            noticeEl.style.display = 'block';
            if (lastIsbnEl) lastIsbnEl.textContent = cleanDigits;
            if (lastTitleEl) lastTitleEl.textContent = 'Gegevens ophalen…';
          }

          addBookToImportQueue({ isbn: cleanDigits, source: 'camera' }, (addedBook) => {
            if (lastTitleEl && addedBook){
              lastTitleEl.textContent = addedBook.titel || '✓ Opgeslagen in wachtrij';
            }
            updateCameraSessionSummary();
          });
        }
      },
      () => {}
    );
  } catch(err){
    console.warn('Camera kon niet starten:', err);
    cameraScanningActive = false;
    updateCameraStatusUI();
    const readerDiv = document.getElementById('import-camera-reader');
    if (readerDiv){
      readerDiv.innerHTML = `<div style="padding:24px; text-align:center; color:#fff; font-size:13px;">Camera niet beschikbaar of geen toestemming verleend.<br><br>Je kunt foto's uploaden via het tabblad "Foto's uploaden" of handmatig ISBN's invoeren.</div>`;
    }
  }
}

async function stopCameraScanner(){
  cameraScanningActive = false;
  updateCameraStatusUI();
  const readerContainer = document.getElementById('import-camera-container');
  if (readerContainer) readerContainer.style.display = 'none';

  if (cameraScannerInstance){
    try {
      await cameraScannerInstance.stop();
      cameraScannerInstance.clear();
    } catch(e){}
    cameraScannerInstance = null;
  }
}

function updateCameraStatusUI(){
  const toggleBtn = document.getElementById('btn-camera-toggle');
  const badge = document.getElementById('camera-status-badge');
  if (toggleBtn){
    toggleBtn.textContent = cameraScanningActive ? '⏹ Stop Camera' : '▶ Start Camera';
    toggleBtn.className = cameraScanningActive ? 'btn btn-danger btn-sm' : 'btn btn-secondary btn-sm';
  }
  if (badge){
    badge.textContent = cameraScanningActive ? '● Camera actief (continu scannen)' : 'Camera staat uit';
    badge.className = cameraScanningActive ? 'camera-status-badge active' : 'camera-status-badge idle';
  }
}

document.getElementById('btn-camera-toggle')?.addEventListener('click', () => {
  if (cameraScanningActive){
    stopCameraScanner();
  } else {
    startCameraScanner();
  }
});

// --- Foto's Uploaden (Bulk) ---
async function handlePhotoFiles(files){
  if (!files || !files.length) return;
  if (typeof Html5Qrcode === 'undefined'){
    alert('Barcode scanner bibliotheek is nog aan het laden. Probeer het over enkele seconden opnieuw.');
    return;
  }

  const statusWrap = document.getElementById('photo-processing-status');
  const progressFill = document.getElementById('photo-progress-fill');
  const statusText = document.getElementById('photo-status-text');
  const warningsEl = document.getElementById('photo-warnings');

  if (statusWrap) statusWrap.style.display = 'block';
  if (warningsEl) { warningsEl.style.display = 'none'; warningsEl.innerHTML = ''; }

  const total = files.length;
  let successCount = 0;
  let failedFiles = [];

  let fileScanner = null;
  try {
    fileScanner = new Html5Qrcode('import-camera-reader');
  } catch(e){
    fileScanner = cameraScannerInstance;
  }

  for (let i = 0; i < total; i++){
    const file = files[i];
    const pct = Math.round(((i + 1) / total) * 100);
    if (progressFill) progressFill.style.width = pct + '%';
    if (statusText) statusText.textContent = `Foto ${i + 1} van ${total} verwerken (${file.name})…`;

    try {
      const decodedText = await fileScanner.scanFile(file, false);
      const cleanDigits = (decodedText || '').replace(/\D/g, '');
      if (cleanDigits.length === 13 || cleanDigits.length === 10){
        successCount++;
        playBarcodeBeep();
        addBookToImportQueue({ isbn: cleanDigits, source: file.name });
      } else {
        failedFiles.push(file.name + ' (geen geldig ISBN herkend)');
      }
    } catch(scanErr){
      failedFiles.push(file.name);
    }
  }

  if (statusText){
    statusText.textContent = `✓ Klaar! ${successCount} van de ${total} foto('s) succesvol herkend.`;
    statusText.style.color = 'var(--green)';
  }

  if (failedFiles.length > 0 && warningsEl){
    warningsEl.innerHTML = `
      <div style="background:#FFF3CD; border:1px solid #FFEEBA; color:#856404; padding:8px 12px; border-radius:var(--radius-md); font-size:12.5px;">
        <strong>Let op:</strong> Bij ${failedFiles.length} foto('s) werd geen duidelijke barcode gevonden:
        <ul style="margin:4px 0 0 16px; padding:0;">
          ${failedFiles.map(f => `<li>${escapeHtml(f)}</li>`).join('')}
        </ul>
        <span style="display:block; margin-top:4px; font-size:11.5px;">Tip: zorg voor een goed verlichte, scherpe foto recht van voren, of voer het ISBN handmatig in.</span>
      </div>
    `;
    warningsEl.style.display = 'block';
  }
}

const photoDropzone = document.getElementById('photo-dropzone');
const photoInput = document.getElementById('import-photos-input');
document.getElementById('btn-select-photos')?.addEventListener('click', (e) => {
  e.stopPropagation();
  photoInput?.click();
});
photoDropzone?.addEventListener('click', () => photoInput?.click());
photoDropzone?.addEventListener('dragover', e => { e.preventDefault(); photoDropzone.classList.add('drag-over'); });
photoDropzone?.addEventListener('dragleave', () => photoDropzone.classList.remove('drag-over'));
photoDropzone?.addEventListener('drop', e => {
  e.preventDefault();
  photoDropzone.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) handlePhotoFiles(e.dataTransfer.files);
});
photoInput?.addEventListener('change', e => {
  if (e.target.files?.length) handlePhotoFiles(e.target.files);
});

// --- Excel & CSV Importeren ---
function handleExcelFile(file){
  if (!file) return;
  const statusEl = document.getElementById('excel-processing-status');
  if (statusEl){
    statusEl.style.display = 'block';
    statusEl.textContent = `Bestand '${file.name}' inlezen…`;
    statusEl.style.color = 'var(--ink-soft)';
  }

  const isCsv = file.name.toLowerCase().endsWith('.csv');
  const reader = new FileReader();

  if (isCsv){
    reader.onload = function(e){
      try {
        parseCsvData(e.target.result, file.name);
      } catch(err){
        alert('Fout bij verwerken van CSV: ' + err.message);
      }
    };
    reader.readAsText(file);
  } else {
    if (typeof XLSX === 'undefined'){
      alert('Excel bibliotheek (SheetJS) is nog aan het laden. Probeer het over enkele seconden opnieuw.');
      return;
    }
    reader.onload = function(e){
      try {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const jsonRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });
        processImportedRows(jsonRows, file.name);
      } catch(err){
        alert('Fout bij verwerken van Excel bestand: ' + err.message);
      }
    };
    reader.readAsArrayBuffer(file);
  }
}

function parseCsvData(text, fileName){
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length){
    alert('Het CSV bestand is leeg.');
    return;
  }
  const headerLine = lines[0];
  let delimiter = ',';
  if ((headerLine.match(/;/g) || []).length > (headerLine.match(/,/g) || []).length) delimiter = ';';
  if ((headerLine.match(/\t/g) || []).length > (headerLine.match(/;/g) || []).length) delimiter = '\t';

  function splitLine(line){
    const result = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++){
      const c = line[i];
      if (c === '"'){
        inQuotes = !inQuotes;
      } else if (c === delimiter && !inQuotes){
        result.push(cur.trim());
        cur = '';
      } else {
        cur += c;
      }
    }
    result.push(cur.trim());
    return result.map(s => s.replace(/^"|"$/g, '').trim());
  }

  const headers = splitLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++){
    const cols = splitLine(lines[i]);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] || '';
    });
    rows.push(row);
  }
  processImportedRows(rows, fileName);
}

function processImportedRows(rows, sourceName){
  if (!rows || !rows.length){
    alert('Geen rijen gevonden in ' + sourceName);
    return;
  }

  let countAdded = 0;
  rows.forEach(row => {
    const keys = Object.keys(row);
    function findVal(matchArr){
      for (const m of matchArr){
        const k = keys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '') === m);
        if (k && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') return String(row[k]).trim();
      }
      return null;
    }

    const rawIsbn = findVal(['isbn', 'ean', 'barcode', 'artikelnummer', 'code']);
    const titel = findVal(['titel', 'title', 'naam', 'boek', 'boeknaam']);
    const auteur = findVal(['auteur', 'author', 'schrijver']);
    const rawPrijs = findVal(['prijs', 'price', 'bedrag', 'kosten']);
    const categorie = findVal(['categorie', 'category', 'cat']);
    const thema = findVal(['thema', 'theme', 'groep']);
    const opmerking = findVal(['opmerking', 'opmerkingen', 'note', 'notes']);

    const cleanIsbn = rawIsbn ? rawIsbn.replace(/\D/g, '') : '';
    if (!titel && !cleanIsbn) return;

    addBookToImportQueue({
      isbn: cleanIsbn || null,
      titel: titel || '',
      auteur: auteur || '',
      prijs: rawPrijs ? parsePrijs(rawPrijs) : null,
      categorie: categorie || '',
      thema: thema || '',
      opmerking: opmerking || null,
      source: sourceName
    });
    countAdded++;
  });

  const statusEl = document.getElementById('excel-processing-status');
  if (statusEl){
    statusEl.textContent = `✓ ${countAdded} boek(en) succesvol ingelezen uit '${sourceName}'!`;
    statusEl.style.color = 'var(--green)';
  }
}

function downloadSampleImportCsv(){
  const sampleContent =
`ISBN;Titel;Auteur;Prijs;Categorie;Thema;Opmerking
9789043919678;Dolfje Weerwolfje;Paul van Loon;14,99;Groep;Groep 4;Favoriet van de klas
9789025746353;Kikker is verliefd;Max Velthuijs;12,50;Kleuters;Kikker;Klassieker voor thema Kikker
9789025875694;De Waanzinnige Boomhut van 13 Verdiepingen;Andy Griffiths;15,00;Groep;Groep 5;Populair leesboek
9789047701234;Kleine IJsbeer;Hans de Beer;13,95;Kleuters;Dieren;Prentenboek winter`;

  const blob = new Blob([sampleContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'voorbeeld_boeken_import.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const excelDropzone = document.getElementById('excel-dropzone');
const excelInput = document.getElementById('import-excel-input');
document.getElementById('btn-select-excel')?.addEventListener('click', (e) => {
  e.stopPropagation();
  excelInput?.click();
});
document.getElementById('btn-download-sample-csv')?.addEventListener('click', (e) => {
  e.stopPropagation();
  downloadSampleImportCsv();
});
excelDropzone?.addEventListener('click', () => excelInput?.click());
excelDropzone?.addEventListener('dragover', e => { e.preventDefault(); excelDropzone.classList.add('drag-over'); });
excelDropzone?.addEventListener('dragleave', () => excelDropzone.classList.remove('drag-over'));
excelDropzone?.addEventListener('drop', e => {
  e.preventDefault();
  excelDropzone.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) handleExcelFile(e.dataTransfer.files[0]);
});
excelInput?.addEventListener('change', e => {
  if (e.target.files?.length) handleExcelFile(e.target.files[0]);
});

// --- Los Toevoegen & Bulk Tekst Invoeren ---

function addEmptyRowToImportQueue(){
  const defaultStatus = document.getElementById('import-default-status')?.value || 'binnen';
  const defaultCat = document.getElementById('import-default-cat')?.value || '';
  const defaultThema = getSelectedDefaultThema();

  const newBook = {
    id: 'tmp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
    isbn: '',
    titel: '',
    auteur: '',
    prijs: null,
    categorie: defaultCat,
    thema: defaultThema,
    status: defaultStatus,
    opmerking: null,
    coverUrl: null,
    isDuplicate: false,
    lookupDone: true,
    isSearching: false,
    lookupFailed: false,
    source: 'handmatig'
  };

  coordImportQueue.push(newBook);
  renderImportQueue();

  setTimeout(() => {
    const inputs = document.querySelectorAll('#import-table-tbody input[data-field="titel"]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }, 60);
}

function addSingleManualBook(){
  const isbnEl = document.getElementById('manual-quick-isbn');
  const titelEl = document.getElementById('manual-quick-titel');
  const auteurEl = document.getElementById('manual-quick-auteur');
  const prijsEl = document.getElementById('manual-quick-prijs');

  const titel = titelEl ? titelEl.value.trim() : '';
  if (!titel){
    alert('Vul a.u.b. minimaal de titel van het boek in.');
    if (titelEl) titelEl.focus();
    return;
  }

  const isbn = isbnEl ? isbnEl.value.trim() : '';
  const auteur = auteurEl ? auteurEl.value.trim() : '';
  const prijs = prijsEl && prijsEl.value ? parsePrijs(prijsEl.value) : null;

  addBookToImportQueue({
    isbn: isbn,
    titel: titel,
    auteur: auteur,
    prijs: prijs,
    source: 'handmatig'
  });

  if (isbnEl) isbnEl.value = '';
  if (titelEl) titelEl.value = '';
  if (auteurEl) auteurEl.value = '';
  if (prijsEl) prijsEl.value = '';
  const statusEl = document.getElementById('manual-quick-status');
  if (statusEl) statusEl.style.display = 'none';

  if (titelEl) titelEl.focus();
}

let quickLookupTimer = null;
async function lookupQuickIsbn(){
  const isbnEl = document.getElementById('manual-quick-isbn');
  const statusEl = document.getElementById('manual-quick-status');
  if (!isbnEl) return;
  const isbn = isbnEl.value.trim().replace(/\D/g, '');
  if (!isbn || (isbn.length !== 13 && isbn.length !== 10)){
    alert('Voer een geldig 10- of 13-cijferig ISBN in.');
    return;
  }

  if (quickLookupTimer) clearTimeout(quickLookupTimer);

  if (statusEl){
    statusEl.textContent = 'Gegevens ophalen voor ISBN ' + isbn + '…';
    statusEl.style.color = 'var(--ink-soft)';
    statusEl.style.display = 'block';
  }

  const meta = await fetchBookMetadataOnline(isbn);
  if (meta && meta.title){
    const titelEl = document.getElementById('manual-quick-titel');
    const auteurEl = document.getElementById('manual-quick-auteur');
    const prijsEl = document.getElementById('manual-quick-prijs');
    if (titelEl) titelEl.value = meta.title;
    if (auteurEl && meta.author) auteurEl.value = meta.author;
    if (prijsEl && meta.price != null) prijsEl.value = formatBedrag(meta.price);

    const isDup = checkBookExistsInDatabase(isbn, meta.title);
    if (statusEl){
      let statusTekst = `✓ Boek gevonden: "${meta.title}"` + (meta.author ? ` door ${meta.author}` : '');
      if (meta.price != null) statusTekst += ` · Richtprijs: € ${formatBedrag(meta.price)}`;
      if (isDup){
        statusTekst += ` · ⚠️ Al in catalogus`;
        statusEl.style.color = 'var(--red, #b91c1c)';
      } else {
        statusEl.style.color = 'var(--green)';
      }
      statusEl.textContent = statusTekst;
      quickLookupTimer = setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 7000);
    }
  } else {
    if (statusEl){
      statusEl.textContent = 'Geen online titel gevonden voor dit ISBN; vul titel en auteur handmatig in.';
      statusEl.style.color = 'var(--ink-soft)';
      quickLookupTimer = setTimeout(() => { if (statusEl) statusEl.style.display = 'none'; }, 5000);
    }
  }
}

function processBulkLines(){
  const textarea = document.getElementById('import-bulk-lines-text');
  if (!textarea) return;
  const text = textarea.value.trim();
  if (!text){
    alert('Plak of typ eerst minimaal één regel met een boektitel of ISBN.');
    return;
  }

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length){
    alert('Geen geldige regels gevonden.');
    return;
  }

  let countAdded = 0;
  lines.forEach(line => {
    // 1. Is het puur een ISBN (eventueel voorafgegaan door 'ISBN', 'ISBN-13', 'EAN', etc.)?
    const strippedPrefix = line.replace(/^(isbn(-?1[03])?|ean)[\s:\-]+/i, '').trim();
    const cleanIsbnOnly = strippedPrefix.replace(/[\-\s]/g, '');
    if (/^\d{10}$|^\d{13}$/.test(cleanIsbnOnly)){
      addBookToImportQueue({ isbn: cleanIsbnOnly, source: 'bulk-tekst' });
      countAdded++;
      return;
    }

    // 2. Bevat de regel een ISBN ergens in de tekst?
    let titel = line;
    let auteur = '';
    let isbn = null;

    // Zoek 13-cijferig (978/979) of 10-cijferig ISBN
    const isbnMatch = line.match(/\b(97[89][0-9\- ]{10,17})\b/) || line.match(/(?:isbn(?:-?1[03])?[:\s]*)?([0-9Xx\-]{10,17})\b/i);
    if (isbnMatch){
      const cand = (isbnMatch[1] || isbnMatch[0]).replace(/\D/g, '');
      if (cand.length === 10 || cand.length === 13){
        isbn = cand;
        // Verwijder het ISBN en eventuele tags zoals 'ISBN:' uit de tekst
        titel = line.replace(isbnMatch[0], '')
          .replace(/\b(isbn(-?1[03])?|ean)[:\s\-]*/gi, '')
          .replace(/[()\[\]]/g, ' ')
          .trim();
      }
    }

    // Auteur en titel scheiden bij ' - ', ' / ', of ';'
    if (titel.includes(' - ')){
      const parts = titel.split(' - ').map(p => p.trim()).filter(Boolean);
      if (parts.length >= 2){
        titel = parts[0];
        auteur = parts.slice(1).join(' - ');
      }
    } else if (titel.includes(' / ')){
      const parts = titel.split(' / ').map(p => p.trim()).filter(Boolean);
      if (parts.length >= 2){
        titel = parts[0];
        auteur = parts.slice(1).join(' / ');
      }
    } else if (titel.includes(';')){
      const parts = titel.split(';').map(p => p.trim()).filter(Boolean);
      if (parts.length >= 2){
        titel = parts[0];
        auteur = parts.slice(1).join('; ');
      }
    }

    // Nummering en overtollige leestekens aan begin/einde opschonen
    titel = titel.replace(/^\d+[\.\)\-]\s*/, '').replace(/^[\s\-–—/;:.,]+|[\s\-–—/;:.,]+$/g, '').trim();
    if (auteur) auteur = auteur.replace(/^[\s\-–—/;:.,]+|[\s\-–—/;:.,]+$/g, '').trim();

    // Als er na opschoning alleen loze tekens overblijven, leegmaken zodat lookup werkt
    if (titel.toLowerCase() === 'isbn' || /^[0-9\-–—/;:.,\s]+$/.test(titel)){
      titel = '';
    }

    if (titel || isbn){
      addBookToImportQueue({
        isbn: isbn,
        titel: titel || '',
        auteur: auteur,
        source: 'bulk-tekst'
      });
      countAdded++;
    }
  });

  textarea.value = '';
  alert(`✓ ${countAdded} ${countAdded === 1 ? 'boek' : 'boeken'} uit de tekst toegevoegd aan de tabel!`);
}

document.getElementById('btn-add-quick-book')?.addEventListener('click', addSingleManualBook);
document.getElementById('btn-manual-quick-lookup')?.addEventListener('click', lookupQuickIsbn);
document.getElementById('manual-quick-isbn')?.addEventListener('input', e => {
  const cijfers = e.target.value.replace(/\D/g, '').slice(0, 13);
  if (cijfers !== e.target.value) e.target.value = cijfers;
  if (/^\d{13}$/.test(cijfers) || (/^\d{10}$/.test(cijfers) && !cijfers.startsWith('978') && !cijfers.startsWith('979'))){
    lookupQuickIsbn();
  }
});
document.getElementById('manual-quick-isbn')?.addEventListener('keydown', e => {
  if (e.key === 'Enter'){
    e.preventDefault();
    lookupQuickIsbn();
  }
});
document.getElementById('btn-process-bulk-lines')?.addEventListener('click', processBulkLines);
document.getElementById('btn-add-table-row')?.addEventListener('click', addEmptyRowToImportQueue);
document.getElementById('btn-add-blank-row')?.addEventListener('click', addEmptyRowToImportQueue);

// --- Modal Openen & Sluiten ---
async function openCoordImportModal(){
  const modal = document.getElementById('coord-import-modal');
  if (!modal) return;
  modal.classList.add('open');
  document.body.style.overflow = 'hidden';

  const modalBody = modal.querySelector('.modal-body');
  if (modalBody) modalBody.scrollTop = 0;

  setupCoordImportDefaults();
  renderImportQueue();
  updateCameraStatusUI();
  updateCameraSessionSummary();

  // Wachtrijboeken uit Supabase direct synchroniseren
  await syncImportQueueFromRemote();

  // Zorg dat standaard de tab 'Los toevoegen & Bulk tekst' actief is als er nog geen tab actief is
  const activeTab = document.querySelector('.import-tab-btn.active');
  if (!activeTab){
    const manualTabBtn = document.querySelector('.import-tab-btn[data-import-tab="manual"]');
    if (manualTabBtn) manualTabBtn.click();
  }
}

async function openCoordScannerDirect(){
  await openCoordImportModal();
  const cameraTabBtn = document.querySelector('.import-tab-btn[data-import-tab="camera"]');
  if (cameraTabBtn) cameraTabBtn.click();
  startCameraScanner();
}

function closeCoordImportModal(){
  const modal = document.getElementById('coord-import-modal');
  if (modal){
    modal.classList.remove('open');
    document.body.style.overflow = '';
  }
  stopCameraScanner();
  updateScanQueueBanner();
}

// Subtab navigatie in de modal
document.querySelectorAll('.import-tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.import-tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const tabName = btn.getAttribute('data-import-tab');

    document.querySelectorAll('.import-tab-panel').forEach(p => p.style.display = 'none');
    const activePane = document.getElementById(`import-pane-${tabName}`);
    if (activePane) activePane.style.display = 'block';

    if (tabName === 'camera'){
      // Start camera optioneel of laat gebruiker op start klikken
    } else {
      if (cameraScanningActive) stopCameraScanner();
    }
  });
});

document.getElementById('btn-open-coord-import')?.addEventListener('click', openCoordImportModal);
document.getElementById('btn-open-coord-scanner')?.addEventListener('click', openCoordScannerDirect);
document.getElementById('btn-open-scan-queue')?.addEventListener('click', loadScanQueueIntoImportModal);
document.getElementById('btn-clear-scan-queue-remote')?.addEventListener('click', async () => {
  if (confirm('Weet je zeker dat je alle gescande boeken uit de centrale wachtrij wilt wissen?')){
    await clearScanWachtrijRemote();
    coordImportQueue = [];
    renderImportQueue();
    updateCameraSessionSummary();
  }
});
document.getElementById('btn-camera-view-table')?.addEventListener('click', () => {
  const tableWrap = document.getElementById('import-table-wrap');
  if (tableWrap){
    tableWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});
document.getElementById('coord-import-close-btn')?.addEventListener('click', closeCoordImportModal);
document.getElementById('btn-cancel-coord-import')?.addEventListener('click', closeCoordImportModal);
document.getElementById('coord-import-backdrop')?.addEventListener('click', closeCoordImportModal);

// Sluiten via Escape
document.addEventListener('keydown', e => {
  if (e.key === 'Escape'){
    const scannerModal = document.getElementById('scanner-modal');
    if (scannerModal && scannerModal.classList.contains('open')){
      closeBarcodeScanner();
    }
    const importModal = document.getElementById('coord-import-modal');
    if (importModal && importModal.classList.contains('open')){
      closeCoordImportModal();
    }
  }
});

// --- Definitief Opslaan in Supabase ---
async function submitCoordImportQueue(){
  if (!coordImportQueue.length) return;

  // Validatie: elk boek moet minimaal een titel hebben
  const missingTitleIdx = coordImportQueue.findIndex(b => !b.titel || !b.titel.trim());
  if (missingTitleIdx !== -1){
    const missing = coordImportQueue[missingTitleIdx];
    alert(`Boek #${missingTitleIdx + 1} (ISBN: ${missing.isbn || 'onbekend'}) heeft nog geen titel. Vul a.u.b. een titel in.`);
    const input = document.querySelector(`input[data-idx="${missingTitleIdx}"][data-field="titel"]`);
    if (input) input.focus();
    return;
  }

  const submitBtn = document.getElementById('btn-submit-coord-import');
  if (submitBtn){
    submitBtn.disabled = true;
    submitBtn.textContent = 'Bezig met opslaan…';
  }

  const now = new Date().toISOString();
  const recordsToInsert = coordImportQueue.map(item => {
    const cat = item.categorie || null;
    let groep = null, jeelo = null, overig = null, kleuters = null;
    if (cat === 'Groep') groep = item.thema || null;
    if (cat === 'Kleuters') kleuters = item.thema || null;
    if (cat === 'Jeelo') jeelo = item.thema || null;
    if (cat === 'Overig') overig = item.thema || null;

    const status = item.status || 'binnen';

    return {
      titel: item.titel.trim(),
      auteur: item.auteur ? item.auteur.trim() : null,
      isbn: item.isbn ? item.isbn.replace(/\D/g, '') : null,
      prijs: item.prijs ? parsePrijs(item.prijs) : null,
      categorie: cat,
      groep: groep,
      jeelo_thema: jeelo,
      overig_thema: overig,
      kleuters_thema: kleuters,
      klas_of_kast: null,
      aantal: 1,
      naam_aanvrager: 'Coördinator',
      status: status,
      besteld_op: (status === 'besteld' || status === 'binnen') ? now : null,
      binnen_op: status === 'binnen' ? now : null,
      opmerking: item.opmerking || null
    };
  });

  const { data, error } = await client.from('boeken').insert(recordsToInsert).select();

  if (submitBtn){
    submitBtn.disabled = false;
    submitBtn.textContent = '✓ Boeken definitief toevoegen';
  }

  if (error){
    alert('Opslaan van boeken is mislukt: ' + error.message);
    return;
  }

  const totalCount = recordsToInsert.length;
  if (Array.isArray(data) && data.length > 0){
    allBooksCache = allBooksCache.concat(data);
  } else {
    const insertedWithIds = recordsToInsert.map(r => ({ ...r, id: 'bk_' + Math.random().toString(36).substr(2, 9) }));
    allBooksCache = allBooksCache.concat(insertedWithIds);
  }
  saveCachedBooks(allBooksCache);

  renderZoekLijst();
  if (coordUnlocked) refreshCoordinatorData(true);

  // Wis de verwerkte boeken uit de centrale scan_wachtrij in Supabase
  await clearScanWachtrijRemote();

  coordImportQueue = [];
  renderImportQueue();
  updateCameraSessionSummary();
  updateScanQueueBanner();
  closeCoordImportModal();

  alert(`✓ Succes! Er zijn ${totalCount} ${totalCount === 1 ? 'boek' : 'boeken'} succesvol toegevoegd aan de collectie.`);
}

document.getElementById('btn-submit-coord-import')?.addEventListener('click', submitCoordImportQueue);

// ---------- Boek aanvragen & Groene Succesbanner ----------
document.getElementById('book-form')?.addEventListener('submit', async e => {
  e.preventDefault();

  const isbnWaarde = document.getElementById('isbn').value.trim();
  const isbnFout = document.getElementById('isbn-error');
  if (!/^\d{13}$/.test(isbnWaarde)){
    isbnFout.style.display = '';
    document.getElementById('isbn').focus();
    return;
  }
  isbnFout.style.display = 'none';

  const categorie = categorieSelect.value;
  let overigWaarde = null;
  if (categorie === 'Overig'){
    const sel = document.getElementById('overig_thema').value;
    overigWaarde = sel === ANDERS ? document.getElementById('overig_thema_anders').value.trim() : sel;
    if (!overigWaarde){
      alert('Vul het overige thema in.');
      return;
    }
  }
  let kleutersWaarde = null;
  if (categorie === 'Kleuters'){
    const sel = document.getElementById('kleuters_thema').value;
    kleutersWaarde = sel === ANDERS ? document.getElementById('kleuters_thema_anders').value.trim() : sel;
    if (!kleutersWaarde){
      alert('Vul het kleuterthema in.');
      return;
    }
  }

  const ingediendeTitel = document.getElementById('titel').value.trim();
  const ingediendeAuteur = document.getElementById('auteur').value.trim() || null;
  const ingediendeAanvrager = document.getElementById('naam_aanvrager').value.trim();

  const nieuwBoek = {
    naam_aanvrager: ingediendeAanvrager,
    titel: ingediendeTitel,
    auteur: ingediendeAuteur,
    isbn: isbnWaarde,
    prijs: document.getElementById('prijs').value ? parsePrijs(document.getElementById('prijs').value) : null,
    categorie: categorie || null,
    groep: categorie === 'Groep' ? document.getElementById('groep').value : null,
    jeelo_thema: categorie === 'Jeelo' ? document.getElementById('jeelo_thema').value : null,
    overig_thema: categorie === 'Overig' ? overigWaarde : null,
    kleuters_thema: categorie === 'Kleuters' ? kleutersWaarde : null,
    klas_of_kast: null,
    aantal: 1,
    status: 'aangevraagd',
    opmerking: document.getElementById('opmerking').value.trim() || null
  };

  const submitBtn = document.querySelector('#book-form button[type="submit"]');
  if (submitBtn){
    submitBtn.disabled = true;
    submitBtn.textContent = 'Aanvraag versturen…';
  }

  const { error } = await client.from('boeken').insert(nieuwBoek);
  if (submitBtn){
    submitBtn.disabled = false;
    submitBtn.textContent = 'Boek aanvragen';
  }

  const bannerEl = document.getElementById('form-success-banner');
  if (error){
    alert('Opslaan mislukt: ' + error.message);
    return;
  }

  // Toon duidelijke groene succes-banner met samenvatting (Keuze 11)
  if (bannerEl){
    document.getElementById('success-book-title').textContent = ingediendeTitel;
    document.getElementById('success-book-meta').textContent = [
      ingediendeAuteur,
      `Aangevraagd door ${ingediendeAanvrager}`,
      `ISBN ${isbnWaarde}`,
      `Categorie: ${categorie || '(geen categorie)'}`
    ].filter(Boolean).join(' · ');
    bannerEl.style.display = 'block';
    document.getElementById('book-form').style.display = 'none';
    bannerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  document.getElementById('book-form').reset();
  updateCategorieVelden();
  document.getElementById('overig_thema_anders').style.display = 'none';
  document.getElementById('kleuters_thema_anders').style.display = 'none';
  document.getElementById('kleuters_thema_suggesties').style.display = 'none';
  updateBolButton('');
  const hintEl = document.getElementById('prijs-richtprijs-hint');
  if (hintEl) hintEl.style.display = 'none';
  showMatches('titel-match', []);
  showMatches('isbn-match', []);

  await fetchAllBooks();
});

// Knop "Nog een boek aanvragen" in succesbanner
document.getElementById('btn-reset-form')?.addEventListener('click', () => {
  const bannerEl = document.getElementById('form-success-banner');
  if (bannerEl) bannerEl.style.display = 'none';
  const formEl = document.getElementById('book-form');
  if (formEl){
    formEl.style.display = 'block';
    updateBolButton('');
    const hEl = document.getElementById('prijs-richtprijs-hint');
    if (hEl) hEl.style.display = 'none';
    document.getElementById('isbn').focus();
  }
});

document.getElementById('prijs')?.addEventListener('blur', e => {
  const val = e.target.value.trim();
  if (val !== '') e.target.value = formatBedrag(val);
});

// ---------- Tab 2: Boeken zoeken & Weergaveschakelaar (Cards / List / Table) ----------
let zoekCategorie = '';
let zoekThema = '';
let catalogViewMode = localStorage.getItem('catalogus_weergave_v2') || 'table'; // 'table' | 'cards' | 'list'

// Weergave schakelaar knoppen
document.querySelectorAll('.view-toggle-btn').forEach(btn => {
  btn.classList.toggle('active', btn.dataset.view === catalogViewMode);
  btn.addEventListener('click', () => {
    catalogViewMode = btn.dataset.view;
    localStorage.setItem('catalogus_weergave_v2', catalogViewMode);
    document.querySelectorAll('.view-toggle-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderZoekLijst(true);
  });
});

const debouncedRenderZoekLijst = debounce(() => renderZoekLijst(true), 150);
document.getElementById('zoek-input')?.addEventListener('input', debouncedRenderZoekLijst);

document.getElementById('zoek-cat-pills')?.addEventListener('click', e => {
  const btn = e.target.closest('.pill');
  if (!btn) return;
  zoekCategorie = btn.dataset.cat;
  zoekThema = '';
  document.querySelectorAll('#zoek-cat-pills .pill').forEach(p => p.classList.toggle('active', p === btn));
  populateZoekThemaPills();
  renderZoekLijst(true);
});

function populateZoekThemaPills(){
  const container = document.getElementById('zoek-thema-pills');
  if (!container) return;
  if (!zoekCategorie){
    container.style.display = 'none';
    container.innerHTML = '';
    return;
  }
  const veld = veldVoorCategorie(zoekCategorie);
  const waarden = [...new Set(
    allBooksCache.filter(b => b.status === 'binnen' && b.categorie === zoekCategorie && b[veld]).map(b => b[veld])
  )].sort((a, b) => a.localeCompare(b, 'nl'));
  if (!waarden.length){
    container.style.display = 'none';
    container.innerHTML = '';
    return;
  }
  container.style.display = 'flex';

  if (zoekCategorie === 'Kleuters'){
    if (zoekThema){
      container.innerHTML = `<button class="pill active" id="zoek-thema-clear" type="button">${escapeHtml(zoekThema)} ✕</button>`;
      document.getElementById('zoek-thema-clear')?.addEventListener('click', () => {
        zoekThema = '';
        populateZoekThemaPills();
        renderZoekLijst(true);
      });
      return;
    }
    container.innerHTML = `
      <div class="thema-zoekveld" style="flex:1 1 100%;">
        <input type="text" id="zoek-thema-zoek" placeholder="Zoek een kleuterthema…" autocomplete="off">
        <div class="thema-suggesties" id="zoek-thema-suggesties" style="display:none"></div>
      </div>
    `;
    wireThemaZoekveld(
      document.getElementById('zoek-thema-zoek'),
      document.getElementById('zoek-thema-suggesties'),
      waarden.map(w => ({ value: w, label: w })),
      opt => {
        zoekThema = opt.value;
        populateZoekThemaPills();
        renderZoekLijst(true);
      }
    );
    return;
  }

  const allLabel = (zoekCategorie === 'Groep') ? 'Alle groepen' : "Alle thema's";
  container.innerHTML = `<button class="pill ${!zoekThema ? 'active' : ''}" data-thema="">${allLabel}</button>` +
    waarden.map(w => `<button class="pill ${zoekThema === w ? 'active' : ''}" data-thema="${escapeHtml(w)}">${escapeHtml(w)}</button>`).join('');
  container.querySelectorAll('.pill').forEach(btn => btn.addEventListener('click', () => {
    zoekThema = btn.dataset.thema;
    container.querySelectorAll('.pill').forEach(p => p.classList.toggle('active', p === btn));
    renderZoekLijst(true);
  }));
}

function renderZoekTags(b){
  let html = '';
  const cat = b.categorie;
  if (cat === 'Kleuters'){
    html += `<span class="tag cat-tag cat-Kleuters">Kleuters</span>`;
    if (b.kleuters_thema && b.kleuters_thema.trim()){
      html += `<span class="tag tag-subthema">${escapeHtml(b.kleuters_thema.trim())}</span>`;
    }
  } else if (cat === 'Groep'){
    const grp = (b.groep && b.groep.trim()) ? b.groep.trim() : 'Groep';
    html += `<span class="tag cat-tag cat-Groep">${escapeHtml(grp)}</span>`;
  } else if (cat === 'Jeelo'){
    html += `<span class="tag cat-tag cat-Jeelo">Jeelo</span>`;
    if (b.jeelo_thema && b.jeelo_thema.trim()){
      html += `<span class="tag tag-subthema">${escapeHtml(b.jeelo_thema.trim())}</span>`;
    }
  } else if (cat === 'Overig'){
    html += `<span class="tag cat-tag cat-Overig">Overig</span>`;
    if (b.overig_thema && b.overig_thema.trim()){
      html += `<span class="tag tag-subthema">${escapeHtml(b.overig_thema.trim())}</span>`;
    }
  } else {
    html += `<span class="tag cat-tag cat-Zonder">(geen categorie)</span>`;
  }

  if (b.opmerking){
    const clean = b.opmerking.trim();
    const shortOpm = clean.length > 40 ? clean.slice(0, 37) + '…' : clean;
    html += `<span class="tag tag-opm" title="${escapeHtml(clean)}">opm: ${escapeHtml(shortOpm)}</span>`;
  }
  return html;
}

// Ophalen van boekomslag (cover) via OpenLibrary / Google Books
function getCoverImgTag(isbn, titel){
  if (!/^\d{13}$/.test(String(isbn || ''))){
    return `<div class="book-card-cover-placeholder">📖</div>`;
  }
  const openLibUrl = `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg?default=false`;
  return `
    <img src="${openLibUrl}" alt="Kaft van ${escapeHtml(titel)}" loading="lazy"
         onerror="this.onerror=null; this.parentElement.innerHTML='<div class=\\'book-card-cover-placeholder\\'>📖</div>';">
  `;
}

const ZOEK_PAGE_SIZE = 36;
let zoekDisplayCount = ZOEK_PAGE_SIZE;
let zoekIntersectionObserver = null;

function renderZoekLijst(resetCount = true){
  if (resetCount){
    zoekDisplayCount = ZOEK_PAGE_SIZE;
  }
  const q = document.getElementById('zoek-input')?.value.trim().toLowerCase() || '';

  let lijst = allBooksCache.filter(b => b.status === 'binnen');
  if (q) lijst = lijst.filter(b => boekZoekTekst(b).includes(q));
  if (zoekCategorie) lijst = lijst.filter(b => b.categorie === zoekCategorie);
  if (zoekThema) lijst = lijst.filter(b => themaVan(b) === zoekThema);

  const countEl = document.getElementById('zoek-count');
  if (countEl){
    countEl.textContent = lijst.length + (lijst.length === 1 ? ' boek op school gevonden' : ' boeken op school gevonden');
  }

  const container = document.getElementById('zoek-list');
  if (!container) return;

  if (!lijst.length){
    if (zoekIntersectionObserver){ zoekIntersectionObserver.disconnect(); zoekIntersectionObserver = null; }
    container.innerHTML = `<div class="empty-state">Geen boeken gevonden.</div>`;
    return;
  }

  const zichtbaar = lijst.slice(0, zoekDisplayCount);
  const heeftMeer = lijst.length > zoekDisplayCount;
  const resterend = lijst.length - zoekDisplayCount;

  const loadMoreHtml = heeftMeer ? `
    <div class="load-more-wrap">
      <div class="load-more-info">Je bekijkt ${zichtbaar.length} van de ${lijst.length} boeken</div>
      <button type="button" class="btn btn-neutral btn-load-more" id="btn-zoek-load-more">
        Toon meer boeken (${Math.min(resterend, ZOEK_PAGE_SIZE)} van ${resterend} resterend)
      </button>
      <div id="zoek-sentinel" class="catalog-sentinel"></div>
    </div>
  ` : '';

  // Stand 1: Kaarten met Kaft (Grid)
  if (catalogViewMode === 'cards'){
    container.innerHTML = `
      <div class="books-grid">
        ${zichtbaar.map(b => {
          const tips = parseBoekentips(b.boekentip);
          const hasTips = tips.length > 0;
          const tipLabel = formatBoekentipBtnLabel(tips.length);
          const tipTitle = formatBoekentipBtnTitle(tips.length);

          return `
            <div class="book-card" data-id="${b.id}">
              <div class="book-card-cover">
                ${getCoverImgTag(b.isbn, b.titel)}
              </div>
              <div class="book-card-body">
                <div class="book-card-title">${escapeHtml(b.titel)}</div>
                <div class="book-card-author">${escapeHtml(b.auteur || '')}</div>
                <div class="book-card-tags">
                  ${renderZoekTags(b)}
                </div>
                <div class="book-card-action">
                  <button type="button" class="btn btn-secondary btn-sm boekentip-toggle ${hasTips ? 'has-tips' : ''}" data-id="${b.id}" data-tips-count="${tips.length}" title="${tipTitle}">
                    ${tipLabel}
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      ${loadMoreHtml}
    `;
  }
  // Stand 2: Tabelweergave
  else if (catalogViewMode === 'table'){
    container.innerHTML = `
      <div class="catalog-table-wrap">
        <table class="catalog-table">
          <thead>
            <tr>
              <th>Titel &amp; Auteur</th>
              <th>Categorie &amp; Thema</th>
              <th>ISBN</th>
              <th>Boekentips</th>
            </tr>
          </thead>
          <tbody>
            ${zichtbaar.map(b => {
              const tips = parseBoekentips(b.boekentip);
              const hasTips = tips.length > 0;
              const tipLabel = formatBoekentipBtnLabel(tips.length);
              const tipTitle = formatBoekentipBtnTitle(tips.length);

              return `
                <tr data-id="${b.id}">
                  <td>
                    <div class="cell-title">${escapeHtml(b.titel)}</div>
                    <div style="font-size:12px; color:var(--ink-soft);">${escapeHtml(b.auteur || 'Onbekend')}</div>
                  </td>
                  <td>${renderZoekTags(b)}</td>
                  <td style="font-size:13px; font-family:monospace; color:var(--ink-soft);">${escapeHtml(b.isbn || '—')}</td>
                  <td>
                    <button type="button" class="btn btn-secondary btn-sm boekentip-toggle ${hasTips ? 'has-tips' : ''}" data-id="${b.id}" data-tips-count="${tips.length}" title="${tipTitle}">
                      ${tipLabel}
                    </button>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
      ${loadMoreHtml}
    `;
  }
  // Stand 3: Compacte Lijst (Classic)
  else {
    container.innerHTML = `
      <div class="catalog-list-wrap">
        ${zichtbaar.map(b => {
          const tips = parseBoekentips(b.boekentip);
          const hasTips = tips.length > 0;
          const tipLabel = formatBoekentipBtnLabel(tips.length);
          const tipTitle = formatBoekentipBtnTitle(tips.length);

          return `
            <div class="result-card cat-${escapeHtml(b.categorie || '')}" data-id="${b.id}">
              <div class="result-card-main">
                <div class="result-card-content">
                  <div class="title-row">
                    <span class="titel">${escapeHtml(b.titel)}</span>
                    ${b.auteur ? `<span class="meta-inline">· ${escapeHtml(b.auteur)}</span>` : ''}
                  </div>
                  <div class="tags-row">
                    ${renderZoekTags(b)}
                  </div>
                </div>
                <div class="result-card-action">
                  <button type="button" class="btn btn-secondary btn-sm boekentip-toggle ${hasTips ? 'has-tips' : ''}" data-id="${b.id}" data-tips-count="${tips.length}" title="${tipTitle}">
                    ${tipLabel}
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      ${loadMoreHtml}
    `;
  }

  container.querySelectorAll('.boekentip-toggle').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openBoekentipModal(btn.dataset.id);
    });
  });

  if (heeftMeer){
    document.getElementById('btn-zoek-load-more')?.addEventListener('click', () => {
      zoekDisplayCount += ZOEK_PAGE_SIZE;
      renderZoekLijst(false);
    });

    if (zoekIntersectionObserver){
      zoekIntersectionObserver.disconnect();
      zoekIntersectionObserver = null;
    }
    const sentinel = document.getElementById('zoek-sentinel');
    if (sentinel && 'IntersectionObserver' in window){
      zoekIntersectionObserver = new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting){
          zoekDisplayCount += ZOEK_PAGE_SIZE;
          renderZoekLijst(false);
        }
      }, { rootMargin: '300px' });
      zoekIntersectionObserver.observe(sentinel);
    }
  } else {
    if (zoekIntersectionObserver){
      zoekIntersectionObserver.disconnect();
      zoekIntersectionObserver = null;
    }
  }
}

// ---------- Tab 3: Coördinator ----------
// Inloggen via Supabase Auth. De rechten zelf worden in de database afgedwongen (RLS):
// zonder login mag je alleen lezen, aanvragen indienen en boekentips toevoegen.

function toonCoordinatorScherm(ingelogd, email){
  coordUnlocked = ingelogd;
  document.getElementById('coord-nieuw-wachtwoord').style.display = 'none';
  document.getElementById('coord-lock').style.display = ingelogd ? 'none' : '';
  document.getElementById('coord-content').style.display = ingelogd ? '' : 'none';
  const wie = document.getElementById('coord-ingelogd-als');
  if (wie) wie.textContent = email ? `Ingelogd als ${email}` : '';
  updateScanQueueBanner();
}

async function ontgrendelCoordinator(email){
  toonCoordinatorScherm(true, email);
  refreshCoordinatorData(true);
  fetchAllBooks(false);
}

(async () => {
  const { data } = await realClient.auth.getSession();
  const session = data && data.session;
  if (AUTH_LINK.fout){
    openCoordinatorTab();
    document.getElementById('coord-lock-msg').textContent =
      'Deze link werkt niet (meer). Vraag via "Wachtwoord vergeten?" een nieuwe aan.';
  } else if (session && (AUTH_LINK.type === 'invite' || AUTH_LINK.type === 'recovery')){
    toonNieuwWachtwoordScherm(AUTH_LINK.type);
  } else if (session){
    toonCoordinatorScherm(true, session.user.email);
  }
})();

realClient.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_OUT') toonCoordinatorScherm(false, null);
});

function openCoordinatorTab(){
  document.querySelector('nav.tabs button[data-tab="coordinator"]')?.click();
}

function toonNieuwWachtwoordScherm(type){
  openCoordinatorTab();
  document.getElementById('coord-lock').style.display = 'none';
  document.getElementById('coord-content').style.display = 'none';
  document.getElementById('coord-nieuw-wachtwoord').style.display = '';
  document.getElementById('coord-nieuw-intro').textContent = type === 'invite'
    ? 'Welkom! Kies een wachtwoord waarmee je voortaan inlogt.'
    : 'Kies een nieuw wachtwoord.';
  document.getElementById('coord-nieuw-1').focus();
}

document.getElementById('coord-nieuw-opslaan')?.addEventListener('click', async () => {
  const msg = document.getElementById('coord-nieuw-msg');
  const btn = document.getElementById('coord-nieuw-opslaan');
  const pw1 = document.getElementById('coord-nieuw-1').value;
  const pw2 = document.getElementById('coord-nieuw-2').value;
  msg.textContent = '';
  if (pw1.length < 8){ msg.textContent = 'Kies een wachtwoord van minimaal 8 tekens.'; return; }
  if (pw1 !== pw2){ msg.textContent = 'De twee wachtwoorden zijn niet gelijk.'; return; }
  btn.disabled = true;
  const { data, error } = await realClient.auth.updateUser({ password: pw1 });
  btn.disabled = false;
  if (error){
    msg.textContent = 'Opslaan mislukt: ' + error.message;
    return;
  }
  document.getElementById('coord-nieuw-1').value = '';
  document.getElementById('coord-nieuw-2').value = '';
  ontgrendelCoordinator(data.user.email);
});
document.getElementById('coord-nieuw-2')?.addEventListener('keydown', e => {
  if (e.key === 'Enter'){ e.preventDefault(); document.getElementById('coord-nieuw-opslaan').click(); }
});

// Supabase's ingebouwde mailservice verstuurt maar een paar mails per uur (voor het hele project).
const MAIL_LIMIET_MELDING = 'Er zijn het afgelopen uur te veel mails verstuurd. Probeer het over een uur opnieuw.';
function isMailLimiet(tekst){
  return /rate limit/i.test(String(tekst || ''));
}

document.getElementById('coord-vergeten')?.addEventListener('click', async () => {
  const msg = document.getElementById('coord-lock-msg');
  const email = document.getElementById('coord-email').value.trim();
  if (!email){
    msg.textContent = 'Vul eerst je e-mailadres in.';
    document.getElementById('coord-email').focus();
    return;
  }
  const { error } = await realClient.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + window.location.pathname
  });
  msg.style.color = error ? 'var(--red)' : 'var(--ink-soft)';
  msg.textContent = error
    ? (isMailLimiet(error.message) ? MAIL_LIMIET_MELDING : 'Versturen mislukt: ' + error.message)
    : 'Als dit adres bekend is, staat er zo een mail met een link om een nieuw wachtwoord te kiezen.';
});

['coord-email', 'coord-password'].forEach(id => {
  document.getElementById(id)?.addEventListener('keydown', e => {
    if (e.key === 'Enter'){ e.preventDefault(); document.getElementById('coord-unlock').click(); }
  });
});
document.getElementById('coord-unlock')?.addEventListener('click', async () => {
  const msg = document.getElementById('coord-lock-msg');
  const btn = document.getElementById('coord-unlock');
  msg.style.color = 'var(--red)';
  msg.textContent = '';
  const email = document.getElementById('coord-email').value.trim();
  const password = document.getElementById('coord-password').value;
  if (!email || !password){
    msg.textContent = 'Vul je e-mailadres en wachtwoord in.';
    return;
  }
  btn.disabled = true;
  const { data, error } = await realClient.auth.signInWithPassword({ email, password });
  btn.disabled = false;
  if (error){
    msg.textContent = 'Inloggen mislukt: controleer je e-mailadres en wachtwoord.';
    return;
  }
  document.getElementById('coord-password').value = '';
  ontgrendelCoordinator(data.user.email);
});

document.getElementById('coord-uitnodigen-toggle')?.addEventListener('click', () => {
  const kaart = document.getElementById('coord-uitnodigen');
  const open = kaart.style.display === 'none';
  kaart.style.display = open ? '' : 'none';
  if (open) document.getElementById('coord-uitnodigen-email').focus();
});

document.getElementById('coord-uitnodigen-email')?.addEventListener('keydown', e => {
  if (e.key === 'Enter'){ e.preventDefault(); document.getElementById('coord-uitnodigen-verstuur').click(); }
});

// Uitnodigen gaat via de Edge Function "nodig-coordinator-uit" (zie supabase/functions/),
// omdat daarvoor de service_role-sleutel nodig is die nooit in de browser mag staan.
document.getElementById('coord-uitnodigen-verstuur')?.addEventListener('click', async () => {
  const msg = document.getElementById('coord-uitnodigen-msg');
  const btn = document.getElementById('coord-uitnodigen-verstuur');
  const invoer = document.getElementById('coord-uitnodigen-email');
  const email = invoer.value.trim();
  const toon = (tekst, ok) => { msg.textContent = tekst; msg.className = 'coord-uitnodigen-msg ' + (ok ? 'ok' : 'fout'); };

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ toon('Vul een geldig e-mailadres in.', false); return; }

  btn.disabled = true;
  toon('Bezig met versturen…', true);
  const { data, error } = await realClient.functions.invoke('nodig-coordinator-uit', {
    body: { email, redirectTo: window.location.origin + window.location.pathname }
  });
  btn.disabled = false;

  if (error){
    let melding = 'Uitnodigen mislukt. Probeer het later opnieuw of nodig uit via het Supabase-dashboard.';
    try {
      const detail = await error.context.json();
      if (detail && detail.error) melding = isMailLimiet(detail.error) ? MAIL_LIMIET_MELDING : detail.error;
    } catch (e){}
    toon(melding, false);
    return;
  }
  invoer.value = '';
  toon(data.bestaandAccount
    ? `${data.email} had al een account en is nu coördinator.`
    : `Uitnodiging verstuurd naar ${data.email}.`, true);
});

document.getElementById('coord-logout')?.addEventListener('click', async () => {
  await realClient.auth.signOut();
  toonCoordinatorScherm(false, null);
});

async function refreshCoordinatorData(skipNetwork = false){
  if (!skipNetwork){
    await fetchAllBooks();
  }
  renderBudget();
  renderTeBestellen();
  renderOnderweg();
  renderAfgewezen();
  renderAlleBoeken();
  updateScanQueueBanner();
}

// Automatisch de centrale scan-wachtrij controleren (zichtbaar voor coördinator)
setInterval(() => {
  if (!document.hidden){
    updateScanQueueBanner();
  }
}, 8000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden){
    updateScanQueueBanner();
  }
});

document.querySelectorAll('nav.tabs button').forEach(b => {
  b.addEventListener('click', () => {
    updateScanQueueBanner();
  });
});

// Direct bij het starten van de applicatie controleren
updateScanQueueBanner();

function renderBudget(){
  const jaar = new Date().getFullYear();
  const uitgegeven = allBooksCache
    .filter(b => (b.status === 'besteld' || b.status === 'binnen') && b.besteld_op && new Date(b.besteld_op).getFullYear() === jaar)
    .reduce((sum, b) => sum + parsePrijs(b.prijs), 0);
  const el = document.getElementById('budget-uitgegeven');
  if (el) el.textContent = euro(uitgegeven);
}

function isBekendThema(cat, val){
  if (!val) return false;
  if (cat === 'Groep') return GROEPEN.includes(val);
  if (cat === 'Jeelo') return JEELO_THEMAS.includes(val);
  if (cat === 'Kleuters') return KLEUTERS_THEMAS.includes(val);
  if (cat === 'Overig') return OVERIGE_THEMAS.includes(val);
  return false;
}

function showSaveFeedback(badgeEl){
  if (!badgeEl) return;
  badgeEl.textContent = '✓ Opgeslagen';
  badgeEl.classList.add('visible');
  setTimeout(() => badgeEl.classList.remove('visible'), 2000);
}

function renderSummaryMeta(b){
  const metaParts = [];
  if (b.auteur) metaParts.push(escapeHtml(b.auteur));
  const thema = themaLabel(b);
  if (thema) metaParts.push(escapeHtml(thema));
  if (b.prijs != null && b.prijs !== '') metaParts.push(euro(b.prijs));
  if (b.naam_aanvrager) metaParts.push('door ' + escapeHtml(b.naam_aanvrager));
  if (b.isbn) metaParts.push('ISBN ' + escapeHtml(b.isbn));
  if (b.opmerking){
    const cleanOpm = b.opmerking.trim();
    const shortOpm = cleanOpm.length > 40 ? cleanOpm.slice(0, 37) + '…' : cleanOpm;
    metaParts.push(`<span class="summary-opm" title="${escapeHtml(cleanOpm)}">opm: ${escapeHtml(shortOpm)}</span>`);
  }
  if (b.boekentip){
    const tips = parseBoekentips(b.boekentip).length;
    if (tips) metaParts.push(tips === 1 ? '💡 1 boekentip' : `💡 ${tips} boekentips`);
  }
  return metaParts.join(' &middot; ');
}

const STANDAARD_AFWIJS_REDENEN = ['Geen budget dit jaar (uitgesteld)', 'Niet leverbaar', 'Afgewezen', 'Reeds aanwezig op school'];

function getNormalizedReden(b){
  return (b && b.afwijs_reden) ? b.afwijs_reden : 'Niet leverbaar';
}

function getRedenTagClass(reden){
  if (!reden) return 'tag-reden-leverbaar';
  if (reden.startsWith('Geen budget')) return 'tag-reden-budget';
  if (reden.startsWith('Niet leverbaar')) return 'tag-reden-leverbaar';
  if (reden.startsWith('Afgewezen')) return 'tag-reden-afgewezen';
  if (reden.startsWith('Reeds aanwezig')) return 'tag-reden-aanwezig';
  return 'tag-reden-anders';
}

function updateSummaryHeader(row, b){
  const titelEl = row.querySelector('.summary-titel');
  if (titelEl) titelEl.textContent = b.titel;
  const statusEl = row.querySelector('.summary-status');
  if (statusEl){
    const s = b.status || 'aangevraagd';
    if (!s || s === 'binnen'){
      statusEl.style.display = 'none';
      statusEl.textContent = '';
      statusEl.className = 'tag summary-status';
    } else {
      statusEl.style.display = '';
      if (s === 'aangevraagd'){
        statusEl.className = 'tag status-aangevraagd summary-status';
        statusEl.textContent = 'te bestellen';
      } else if (s === 'besteld'){
        statusEl.className = 'tag status-besteld summary-status';
        statusEl.textContent = 'onderweg';
      } else if (s === 'afgewezen'){
        const reden = getNormalizedReden(b);
        statusEl.className = `tag ${getRedenTagClass(reden)} summary-status`;
        statusEl.textContent = reden;
      } else {
        statusEl.className = `tag status-${s} summary-status`;
        statusEl.textContent = s;
      }
    }
  }
  const metaEl = row.querySelector('.summary-meta');
  if (metaEl) metaEl.innerHTML = renderSummaryMeta(b);
}

function themaSelectHtml(b, idPrefix){
  const cat = b ? b.categorie : '';
  if (cat === 'Groep'){
    const current = b ? b.groep : '';
    const isLeeg = !current;
    let html = `<option value="" ${isLeeg ? 'selected' : ''}>(Geen groep)</option>`;
    html += GROEPEN.map(o => `<option value="${escapeHtml(o)}" ${o===current?'selected':''}>${escapeHtml(o)}</option>`).join('');
    return html;
  }
  if (cat === 'Jeelo'){
    const current = b ? b.jeelo_thema : '';
    const isLeeg = !current;
    let html = `<option value="" ${isLeeg ? 'selected' : ''}>(Geen Jeelo-thema)</option>`;
    html += JEELO_THEMAS.map(o => `<option value="${escapeHtml(o)}" ${o===current?'selected':''}>${escapeHtml(o)}</option>`).join('');
    return html;
  }
  if (cat === 'Kleuters'){
    const current = b ? b.kleuters_thema : '';
    const isKnown = KLEUTERS_THEMAS.includes(current);
    const isLeeg = !current;
    let html = `<option value="" ${isLeeg ? 'selected' : ''}>(Geen kleuterthema)</option>`;
    html += KLEUTERS_THEMAS.map(o => `<option value="${escapeHtml(o)}" ${o===current?'selected':''}>${escapeHtml(o)}</option>`).join('');
    html += `<option value="${ANDERS}" ${(!isKnown && current) ? 'selected' : ''}>${(!isKnown && current) ? escapeHtml(current) + ' (eigen thema)' : 'Anders, namelijk…'}</option>`;
    return html;
  }
  if (cat === 'Overig'){
    const current = b ? b.overig_thema : '';
    const isKnown = OVERIGE_THEMAS.includes(current);
    const isLeeg = !current;
    let html = `<option value="" ${isLeeg ? 'selected' : ''}>(Geen overig thema)</option>`;
    html += OVERIGE_THEMAS.map(o => `<option value="${escapeHtml(o)}" ${o===current?'selected':''}>${escapeHtml(o)}</option>`).join('');
    html += `<option value="${ANDERS}" ${(!isKnown && current) ? 'selected' : ''}>${(!isKnown && current) ? escapeHtml(current) + ' (eigen thema)' : 'Anders, namelijk…'}</option>`;
    return html;
  }
  return `<option value="" selected>(geen thema)</option>`;
}

function editableRowHtml(b, checkboxClass){
  const prijsVal = b.prijs != null && b.prijs !== '' ? formatBedrag(b.prijs) : '';
  const veld = veldVoorCategorie(b.categorie);
  const isCustom = veld ? !isBekendThema(b.categorie, b[veld]) : false;
  const customVal = (isCustom && veld) ? (b[veld] || '') : '';
  return `
    <div class="book-row${checkboxClass ? '' : ' no-checkbox'}" data-id="${b.id}">
      ${checkboxClass ? `<input type="checkbox" class="${checkboxClass}" data-id="${b.id}">` : ''}
      <div class="row-fields">
        <div class="field-line" style="justify-content:space-between; align-items:center;">
          <input type="text" class="titel-input" data-field="titel" data-id="${b.id}" value="${escapeHtml(b.titel)}" placeholder="Titel">
          <div class="prijs-input-wrap">
            <span class="currency-prefix">€</span>
            <input type="text" inputmode="decimal" class="prijs-input" data-field="prijs" data-id="${b.id}" value="${prijsVal}" placeholder="0,00">
          </div>
          <span class="save-badge"></span>
        </div>
        <div class="field-line">
          <input type="text" data-field="auteur" data-id="${b.id}" value="${escapeHtml(b.auteur || '')}" placeholder="Auteur" style="flex:1 1 180px;">
          <input type="text" data-field="isbn" data-id="${b.id}" value="${escapeHtml(b.isbn || '')}" placeholder="ISBN" inputmode="numeric" maxlength="13" style="flex:0 1 150px;">
          <input type="text" data-field="naam_aanvrager" data-id="${b.id}" value="${escapeHtml(b.naam_aanvrager || '')}" placeholder="Aangevraagd door" style="flex:1 1 150px;">
        </div>
        <div class="field-line">
          <select data-field="categorie" data-id="${b.id}">
            <option value="" ${!b.categorie ? 'selected' : ''}>(geen categorie)</option>
            <option value="Groep" ${b.categorie==='Groep'?'selected':''}>Groep</option>
            <option value="Kleuters" ${b.categorie==='Kleuters'?'selected':''}>Kleuters</option>
            <option value="Jeelo" ${b.categorie==='Jeelo'?'selected':''}>Jeelo</option>
            <option value="Overig" ${b.categorie==='Overig'?'selected':''}>Overige thema's</option>
          </select>
          <select data-field="thema" data-id="${b.id}">${themaSelectHtml(b, b.id)}</select>
          <input type="text" class="thema-anders-input" data-id="${b.id}" placeholder="Vul eigen thema in…" value="${escapeHtml(customVal)}" style="${isCustom && customVal ? '' : 'display:none;'} width:170px;">
        </div>
        <div class="field-line">
          <input type="text" data-field="opmerking" data-id="${b.id}" value="${escapeHtml(b.opmerking || '')}" placeholder="Opmerking" style="flex:1 1 200px;">
        </div>
        <div class="row-save-bar" style="display:none;">
          <button type="button" class="btn btn-primary btn-sm save-row-btn" data-id="${b.id}">💾 Opslaan</button>
          <button type="button" class="btn btn-neutral btn-sm cancel-row-btn" data-id="${b.id}">Herstellen</button>
          <span style="font-size:12px; color:var(--gold-dark); font-weight:600;">● Niet-opgeslagen wijzigingen</span>
        </div>
      </div>
      <div class="row-actions">
        <button class="btn btn-danger btn-sm reject" data-reject="${b.id}">Afwijzen / Uitstellen</button>
        <button class="btn btn-ghost btn-sm" data-delete="${b.id}" style="color:var(--red);">Verwijderen</button>
      </div>
    </div>
  `;
}

function wireEditableRow(row){
  const id = row.dataset.id;
  const book = allBooksCache.find(b => String(b.id) === String(id));
  const badge = row.querySelector('.save-badge');
  const saveBar = row.querySelector('.row-save-bar');
  const saveBtn = row.querySelector('.save-row-btn');
  const cancelBtn = row.querySelector('.cancel-row-btn');

  const titelInp = row.querySelector('[data-field="titel"]');
  const prijsInp = row.querySelector('[data-field="prijs"]');
  const auteurInp = row.querySelector('[data-field="auteur"]');
  const isbnInp = row.querySelector('[data-field="isbn"]');
  const naamInp = row.querySelector('[data-field="naam_aanvrager"]');
  const catSelect = row.querySelector('[data-field="categorie"]');
  const themaSelect = row.querySelector('[data-field="thema"]');
  const andersInp = row.querySelector('.thema-anders-input');
  const opmerkingInp = row.querySelector('[data-field="opmerking"]');

  function markDirty(){
    if (saveBar) saveBar.style.display = 'flex';
    row.classList.add('has-changes');
    if (badge){
      badge.textContent = '';
      badge.classList.remove('visible');
    }
  }

  function resetToSaved(){
    const currentBook = allBooksCache.find(b => String(b.id) === String(id)) || book;
    if (!currentBook) return;

    if (titelInp) titelInp.value = currentBook.titel || '';
    if (prijsInp) prijsInp.value = currentBook.prijs != null && currentBook.prijs !== '' ? formatBedrag(currentBook.prijs) : '';
    if (auteurInp) auteurInp.value = currentBook.auteur || '';
    if (isbnInp) isbnInp.value = currentBook.isbn || '';
    if (naamInp) naamInp.value = currentBook.naam_aanvrager || '';
    if (catSelect) catSelect.value = currentBook.categorie || '';
    if (themaSelect) themaSelect.innerHTML = themaSelectHtml(currentBook, id);

    const veld = veldVoorCategorie(currentBook.categorie);
    const isCustom = veld ? !isBekendThema(currentBook.categorie, currentBook[veld]) : false;
    const customVal = (isCustom && veld) ? (currentBook[veld] || '') : '';
    if (andersInp){
      andersInp.value = customVal;
      andersInp.style.display = (isCustom && customVal) ? '' : 'none';
    }

    if (opmerkingInp) opmerkingInp.value = currentBook.opmerking || '';
    if (saveBar) saveBar.style.display = 'none';
    row.classList.remove('has-changes');
  }

  // Luister naar invoer in velden (markeer dirty, maar sla NIET automatisch op)
  titelInp?.addEventListener('input', markDirty);
  auteurInp?.addEventListener('input', markDirty);
  isbnInp?.addEventListener('input', markDirty);
  naamInp?.addEventListener('input', markDirty);
  opmerkingInp?.addEventListener('input', markDirty);
  andersInp?.addEventListener('input', markDirty);

  if (prijsInp){
    prijsInp.addEventListener('input', markDirty);
    prijsInp.addEventListener('blur', e => {
      const val = e.target.value.trim();
      if (val !== '') e.target.value = formatBedrag(val);
    });
  }

  catSelect?.addEventListener('change', e => {
    const newCat = e.target.value;
    if (themaSelect){
      themaSelect.innerHTML = themaSelectHtml({ categorie: newCat }, id);
    }
    if (andersInp){
      andersInp.style.display = 'none';
      andersInp.value = '';
    }
    markDirty();
  });

  themaSelect?.addEventListener('change', e => {
    const val = e.target.value;
    if (val === ANDERS){
      if (andersInp){
        andersInp.style.display = '';
        andersInp.focus();
      }
    } else {
      if (andersInp){
        andersInp.style.display = 'none';
        andersInp.value = '';
      }
    }
    markDirty();
  });

  // Opslaan knop
  saveBtn?.addEventListener('click', async () => {
    const currentBook = allBooksCache.find(b => String(b.id) === String(id));
    if (!currentBook) return;

    const newTitel = titelInp ? titelInp.value.trim() : currentBook.titel;
    if (!newTitel){
      alert('Vul een titel in voor dit boek.');
      titelInp?.focus();
      return;
    }

    const newAuteur = auteurInp ? (auteurInp.value.trim() || null) : null;
    const newPrijsRaw = prijsInp ? prijsInp.value.trim() : '';
    const newPrijs = newPrijsRaw ? parsePrijs(newPrijsRaw) : null;
    const newIsbn = isbnInp ? (isbnInp.value.replace(/\D/g, '').slice(0, 13) || null) : null;
    const newNaam = naamInp ? (naamInp.value.trim() || null) : null;
    const newCat = catSelect ? catSelect.value : currentBook.categorie;

    let newThema = themaSelect ? themaSelect.value : null;
    if (newThema === ANDERS){
      newThema = andersInp ? (andersInp.value.trim() || null) : null;
    }

    const newOpmerking = opmerkingInp ? (opmerkingInp.value.trim() || null) : null;

    const veld = newCat ? veldVoorCategorie(newCat) : null;
    const updates = {
      titel: newTitel,
      auteur: newAuteur,
      prijs: newPrijs,
      isbn: newIsbn,
      naam_aanvrager: newNaam,
      categorie: newCat || null,
      groep: null,
      jeelo_thema: null,
      overig_thema: null,
      kleuters_thema: null,
      opmerking: newOpmerking
    };
    if (newThema && veld){
      updates[veld] = newThema;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Opslaan…';

    const ok = await dbUpdate(id, updates);
    saveBtn.disabled = false;
    saveBtn.textContent = '💾 Opslaan';

    if (ok !== false){
      Object.assign(currentBook, updates);
      if (saveBar) saveBar.style.display = 'none';
      row.classList.remove('has-changes');
      showSaveFeedback(badge);
      const det = row.closest('.order-details');
      if (det) updateSummaryHeader(det, currentBook);
      renderBudget();
      updateBulkInfo('aangevraagd');
      updateBulkInfo('besteld');
    }
  });

  // Herstellen knop
  cancelBtn?.addEventListener('click', () => {
    resetToSaved();
  });

  // Knoppen voor acties
  const rejectBtn = row.querySelector('[data-reject]');
  if (rejectBtn) rejectBtn.addEventListener('click', () => {
    openAfwijzenModal(id);
  });

  row.querySelector('[data-delete]')?.addEventListener('click', async () => {
    const boek = allBooksCache.find(x => String(x.id) === String(id));
    if (!bevestigVerwijderen(boek && boek.titel)) return;
    const { error } = await client.from('boeken').delete().eq('id', id);
    if (error){ alert('Verwijderen mislukt: ' + error.message); return; }
    allBooksCache = allBooksCache.filter(x => String(x.id) !== String(id));
    saveCachedBooks(allBooksCache);
    await refreshCoordinatorData(true);
  });
}

// Compacte regel per boek (één regel), klik open om te bewerken
function compactOrderRowHtml(b, checkboxClass){
  return `
    <details class="book-details order-details" data-id="${b.id}">
      <summary>
        <div class="summary-left">
          <input type="checkbox" class="${checkboxClass}" data-id="${b.id}" aria-label="Selecteer ${escapeHtml(b.titel)}">
          <div class="summary-text">
            <span class="summary-titel">${escapeHtml(b.titel)}</span>
            <span class="summary-meta">${renderSummaryMeta(b)}</span>
          </div>
        </div>
        <span class="chevron">▶</span>
      </summary>
      <div class="book-details-body">
        ${editableRowHtml(b, null)}
      </div>
    </details>
  `;
}

function renderOrderList(lijst, containerId, checkboxClass, groep, legeTekst){
  const container = document.getElementById(containerId);
  if (!container) return;
  const openIds = new Set([...container.querySelectorAll('details[open]')].map(d => d.dataset.id));
  const checkedIds = new Set([...container.querySelectorAll(`.${checkboxClass}:checked`)].map(cb => cb.dataset.id));
  if (!lijst.length){
    container.innerHTML = `<div class="empty-state">${legeTekst}</div>`;
  } else {
    container.innerHTML = lijst.map(b => compactOrderRowHtml(b, checkboxClass)).join('');
    container.querySelectorAll('.order-details').forEach(det => {
      if (openIds.has(det.dataset.id)) det.open = true;
      const cb = det.querySelector(`.${checkboxClass}`);
      if (cb){
        if (checkedIds.has(det.dataset.id)) cb.checked = true;
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', () => updateBulkInfo(groep));
      }
      const row = det.querySelector('.book-row');
      if (row) wireEditableRow(row);
    });
  }
  updateBulkInfo(groep);
}

function renderTeBestellen(){
  const lijst = allBooksCache.filter(b => b.status === 'aangevraagd' || !b.status);
  renderOrderList(lijst, 'lijst-aangevraagd', 'sel-aangevraagd', 'aangevraagd', 'Niets te bestellen op dit moment.');
}

function renderOnderweg(){
  const lijst = allBooksCache.filter(b => b.status === 'besteld');
  renderOrderList(lijst, 'lijst-besteld', 'sel-besteld', 'besteld', 'Niets onderweg op dit moment.');
}

// ---------- Afwijzen / Uitstellen Modal Logica & Filters ----------
let activeAfwijzenBookId = null;
let activeAfgewezenRedenFilter = '__alle__';

function openAfwijzenModal(bookId, isEdit = false){
  const b = allBooksCache.find(x => String(x.id) === String(bookId));
  if (!b) return;
  activeAfwijzenBookId = bookId;

  const modal = document.getElementById('afwijzen-modal');
  if (!modal) return;

  const titleEl = document.getElementById('afwijzen-modal-title');
  if (titleEl){
    titleEl.textContent = isEdit ? 'Reden of toelichting aanpassen' : 'Aanvraag afwijzen of uitstellen';
  }

  const infoEl = document.getElementById('afwijzen-book-info');
  if (infoEl){
    infoEl.innerHTML = `
      <div class="preview-title">${escapeHtml(b.titel)}</div>
      <div class="preview-meta">
        ${b.auteur ? `<span>${escapeHtml(b.auteur)}</span>` : ''}
        <span class="tag">${escapeHtml(themaLabel(b))}</span>
        ${b.prijs != null && b.prijs !== '' ? `<span class="tag tag-prijs">${formatBedrag(b.prijs)}</span>` : ''}
        ${b.naam_aanvrager ? `<span>Aangevraagd door <strong>${escapeHtml(b.naam_aanvrager)}</strong></span>` : ''}
      </div>
    `;
  }

  const currentReden = b.afwijs_reden || (b.status === 'afgewezen' ? 'Niet leverbaar' : 'Geen budget dit jaar (uitgesteld)');
  const radios = modal.querySelectorAll('input[name="afwijs-reden-radio"]');
  const andersWrap = document.getElementById('afwijzen-anders-wrap');
  const andersInput = document.getElementById('afwijzen-anders-input');
  const toelichtingInput = document.getElementById('afwijzen-toelichting-input');

  const knownRedenen = [
    'Geen budget dit jaar (uitgesteld)',
    'Niet leverbaar',
    'Afgewezen',
    'Reeds aanwezig op school'
  ];

  let matched = false;
  radios.forEach(r => {
    if (r.value === currentReden){
      r.checked = true;
      matched = true;
    } else {
      r.checked = false;
    }
  });

  if (!matched){
    const andersRadio = modal.querySelector('input[name="afwijs-reden-radio"][value="Anders"]');
    if (andersRadio) andersRadio.checked = true;
    if (andersWrap) andersWrap.style.display = 'block';
    if (andersInput) andersInput.value = currentReden === 'Anders' ? '' : currentReden;
  } else {
    if (andersWrap) andersWrap.style.display = 'none';
    if (andersInput) andersInput.value = '';
  }

  if (toelichtingInput){
    toelichtingInput.value = b.afwijs_toelichting || '';
  }

  modal.classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closeAfwijzenModal(){
  const modal = document.getElementById('afwijzen-modal');
  if (modal){
    modal.classList.remove('open');
    document.body.style.overflow = '';
  }
  activeAfwijzenBookId = null;
}

function initAfwijzenModal(){
  const modal = document.getElementById('afwijzen-modal');
  if (!modal) return;

  const backdrop = document.getElementById('afwijzen-backdrop');
  const closeBtn = document.getElementById('afwijzen-close-btn');
  const cancelBtn = document.getElementById('afwijzen-cancel-btn');
  const saveBtn = document.getElementById('afwijzen-save-btn');
  const andersWrap = document.getElementById('afwijzen-anders-wrap');
  const andersInput = document.getElementById('afwijzen-anders-input');
  const toelichtingInput = document.getElementById('afwijzen-toelichting-input');

  [backdrop, closeBtn, cancelBtn].forEach(el => {
    el?.addEventListener('click', closeAfwijzenModal);
  });

  modal.querySelectorAll('input[name="afwijs-reden-radio"]').forEach(radio => {
    radio.addEventListener('change', () => {
      if (radio.value === 'Anders'){
        if (andersWrap) andersWrap.style.display = 'block';
        if (andersInput) andersInput.focus();
      } else {
        if (andersWrap) andersWrap.style.display = 'none';
      }
    });
  });

  saveBtn?.addEventListener('click', async () => {
    if (!activeAfwijzenBookId) return;
    const selectedRadio = modal.querySelector('input[name="afwijs-reden-radio"]:checked');
    let reden = selectedRadio ? selectedRadio.value : 'Geen budget dit jaar (uitgesteld)';

    if (reden === 'Anders'){
      const custom = (andersInput?.value || '').trim();
      reden = custom || 'Anders';
    }

    const toelichting = (toelichtingInput?.value || '').trim();

    saveBtn.disabled = true;
    saveBtn.textContent = 'Opslaan…';

    try {
      const ok = await dbUpdate(activeAfwijzenBookId, {
        status: 'afgewezen',
        afwijs_reden: reden,
        afwijs_toelichting: toelichting || null
      });

      if (ok){
        closeAfwijzenModal();
        await refreshCoordinatorData(true);
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Opslaan';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('open')){
      closeAfwijzenModal();
    }
  });
}
initAfwijzenModal();

function renderAfgewezen(){
  const allAfgewezen = allBooksCache.filter(b => b.status === 'afgewezen');
  const container = document.getElementById('lijst-afgewezen');
  const pillsContainer = document.getElementById('afgewezen-reden-pills');
  if (!container) return;

  if (!allAfgewezen.length){
    if (pillsContainer) pillsContainer.innerHTML = '';
    container.innerHTML = `<div class="empty-state">Geen afgewezen of uitgestelde boeken.</div>`;
    return;
  }

  // Tellingen per reden
  const counts = {
    '__alle__': allAfgewezen.length,
    'Geen budget dit jaar (uitgesteld)': 0,
    'Niet leverbaar': 0,
    'Afgewezen': 0,
    'Reeds aanwezig op school': 0,
    'Anders': 0
  };

  allAfgewezen.forEach(b => {
    const r = getNormalizedReden(b);
    if (counts[r] !== undefined){
      counts[r]++;
    } else {
      counts['Anders']++;
    }
  });

  // Render filter pills
  if (pillsContainer){
    const pills = [
      { key: '__alle__', label: `Alles tonen (${counts['__alle__']})` },
      { key: 'Geen budget dit jaar (uitgesteld)', label: `⏳ Geen budget (${counts['Geen budget dit jaar (uitgesteld)']})`, count: counts['Geen budget dit jaar (uitgesteld)'] },
      { key: 'Niet leverbaar', label: `🛑 Niet leverbaar (${counts['Niet leverbaar']})`, count: counts['Niet leverbaar'] },
      { key: 'Afgewezen', label: `❌ Afgewezen (${counts['Afgewezen']})`, count: counts['Afgewezen'] },
      { key: 'Reeds aanwezig op school', label: `📚 Reeds aanwezig (${counts['Reeds aanwezig op school']})`, count: counts['Reeds aanwezig op school'] },
      { key: 'Anders', label: `✏️ Anders (${counts['Anders']})`, count: counts['Anders'] },
    ];

    pillsContainer.innerHTML = pills
      .filter(p => p.key === '__alle__' || p.count > 0)
      .map(p => `
        <button type="button" class="pill ${activeAfgewezenRedenFilter === p.key ? 'active' : ''}" data-afwijs-filter="${escapeHtml(p.key)}">
          ${escapeHtml(p.label)}
        </button>
      `).join('');

    pillsContainer.querySelectorAll('[data-afwijs-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeAfgewezenRedenFilter = btn.dataset.afwijsFilter;
        renderAfgewezen();
      });
    });
  }

  // Filter de lijst op actieve pil
  let filtered = allAfgewezen;
  if (activeAfgewezenRedenFilter !== '__alle__'){
    if (activeAfgewezenRedenFilter === 'Anders'){
      const standard = ['Geen budget dit jaar (uitgesteld)', 'Niet leverbaar', 'Afgewezen', 'Reeds aanwezig op school'];
      filtered = allAfgewezen.filter(b => !standard.includes(getNormalizedReden(b)));
    } else {
      filtered = allAfgewezen.filter(b => getNormalizedReden(b) === activeAfgewezenRedenFilter);
    }
  }

  if (!filtered.length){
    container.innerHTML = `<div class="empty-state">Geen boeken met deze reden.</div>`;
    return;
  }

  container.innerHTML = filtered.map(b => {
    const reden = getNormalizedReden(b);
    const tagCls = getRedenTagClass(reden);
    return `
      <div class="book-row" style="grid-template-columns:1fr auto;">
        <div>
          <div style="font-weight:600; font-size:14px; color:var(--ink);">${escapeHtml(b.titel)}</div>
          <div class="row-meta" style="margin-top:4px; display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
            <span class="tag ${tagCls}">${escapeHtml(reden)}</span>
            <span class="tag">${escapeHtml(themaLabel(b))}</span>
            ${b.prijs != null && b.prijs !== '' ? `<span class="tag tag-prijs">${formatBedrag(b.prijs)}</span>` : ''}
            ${b.naam_aanvrager ? `<span style="font-size:12px; color:var(--ink-soft);">aangevraagd door <strong>${escapeHtml(b.naam_aanvrager)}</strong></span>` : ''}
          </div>
          ${b.afwijs_toelichting ? `<div style="margin-top:6px; font-size:12px; color:var(--ink); background:var(--bg); border-left:3px solid var(--gold-dark); padding:4px 8px; border-radius:0 4px 4px 0;"><strong>Toelichting:</strong> ${escapeHtml(b.afwijs_toelichting)}</div>` : ''}
          ${b.opmerking ? `<div style="margin-top:4px; font-size:12px; color:var(--ink-soft);"><em>Opmerking:</em> ${escapeHtml(b.opmerking)}</div>` : ''}
        </div>
        <div class="row-actions" style="display:flex; flex-direction:row; gap:8px; align-items:center; flex-wrap:wrap;">
          <button class="btn btn-secondary btn-sm restore" data-restore="${b.id}" title="Plaats terug in de 'Te bestellen'-lijst">Terug naar Te bestellen</button>
          <button class="btn btn-neutral btn-sm edit-reject" data-edit-reject="${b.id}" title="Reden of toelichting aanpassen">Reden bewerken</button>
          <button class="btn btn-ghost btn-sm" data-delete="${b.id}" style="color:var(--red);">Verwijderen</button>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-restore]').forEach(btn => btn.addEventListener('click', async () => {
    const ok = await dbUpdate(btn.dataset.restore, { status: 'aangevraagd', besteld_op: null });
    if (ok) await refreshCoordinatorData(true);
  }));

  container.querySelectorAll('[data-edit-reject]').forEach(btn => btn.addEventListener('click', () => {
    openAfwijzenModal(btn.dataset.editReject, true);
  }));

  container.querySelectorAll('[data-delete]').forEach(btn => btn.addEventListener('click', async () => {
    const boek = allBooksCache.find(x => String(x.id) === String(btn.dataset.delete));
    if (!bevestigVerwijderen(boek && boek.titel)) return;
    const { error } = await client.from('boeken').delete().eq('id', btn.dataset.delete);
    if (error){ alert('Verwijderen mislukt: ' + error.message); return; }
    allBooksCache = allBooksCache.filter(x => String(x.id) !== String(btn.dataset.delete));
    saveCachedBooks(allBooksCache);
    await refreshCoordinatorData(true);
  }));
}

function coordinatorStatusHtml(status, b){
  if (!status || status === 'binnen') return '<span class="tag summary-status" style="display:none;"></span>';
  let label = status;
  let tagCls = `status-${escapeHtml(status)}`;
  if (status === 'aangevraagd') label = 'te bestellen';
  else if (status === 'besteld') label = 'onderweg';
  else if (status === 'afgewezen'){
    const reden = b ? getNormalizedReden(b) : 'afgewezen / uitgesteld';
    label = reden;
    tagCls = getRedenTagClass(reden);
  }
  return `<span class="tag ${tagCls} summary-status">${escapeHtml(label)}</span>`;
}

function fullRowHtml(b){
  const prijsVal = b.prijs != null && b.prijs !== '' ? formatBedrag(b.prijs) : '';
  const veld = veldVoorCategorie(b.categorie);
  const isCustom = veld ? !isBekendThema(b.categorie, b[veld]) : false;
  const customVal = (isCustom && veld) ? (b[veld] || '') : '';

  return `
    <details class="book-details" data-id="${b.id}">
      <summary>
        <div class="summary-left">
          <input type="checkbox" class="sel-alle" data-id="${b.id}">
          <div class="summary-text">
            <span class="summary-titel">${escapeHtml(b.titel)}</span>
            ${coordinatorStatusHtml(b.status || 'aangevraagd', b)}
            <span class="summary-meta">${renderSummaryMeta(b)}</span>
          </div>
        </div>
        <span class="chevron">▶</span>
      </summary>
      <div class="book-details-body">
        <div class="edit-status-banner">
          <span style="font-size:12px; color:var(--ink-soft); font-weight:600;">Boek bewerken</span>
          <span class="save-badge"></span>
        </div>
        <div class="edit-grid">
          <div class="edit-field full-width">
            <label>Titel</label>
            <input type="text" class="titel-input" data-field="titel" data-id="${b.id}" value="${escapeHtml(b.titel)}">
          </div>

          <div class="edit-field">
            <label>Auteur</label>
            <input type="text" data-field="auteur" data-id="${b.id}" value="${escapeHtml(b.auteur || '')}" placeholder="Auteur">
          </div>

          <div class="edit-field">
            <label>Prijs (€)</label>
            <div class="prijs-input-wrap">
              <span class="currency-prefix">€</span>
              <input type="text" inputmode="decimal" class="prijs-input" data-field="prijs" data-id="${b.id}" value="${prijsVal}" placeholder="0,00">
            </div>
          </div>

          <div class="edit-field">
            <label>ISBN (13 cijfers)</label>
            <input type="text" data-field="isbn" data-id="${b.id}" value="${escapeHtml(b.isbn || '')}" placeholder="bijv. 97890..." inputmode="numeric" maxlength="13">
          </div>

          <div class="edit-field">
            <label>Aangevraagd door</label>
            <input type="text" data-field="naam_aanvrager" data-id="${b.id}" value="${escapeHtml(b.naam_aanvrager || '')}" placeholder="Naam leerkracht">
          </div>

          <div class="edit-field">
            <label>Categorie</label>
            <select data-field="categorie" data-id="${b.id}">
              <option value="" ${!b.categorie ? 'selected' : ''}>(geen categorie)</option>
              <option value="Groep" ${b.categorie==='Groep'?'selected':''}>Groep</option>
              <option value="Kleuters" ${b.categorie==='Kleuters'?'selected':''}>Kleuters</option>
              <option value="Jeelo" ${b.categorie==='Jeelo'?'selected':''}>Jeelo</option>
              <option value="Overig" ${b.categorie==='Overig'?'selected':''}>Overige thema's</option>
            </select>
          </div>

          <div class="edit-field">
            <label>Thema of groep</label>
            <select data-field="thema" data-id="${b.id}">${themaSelectHtml(b, b.id)}</select>
            <input type="text" class="thema-anders-input" data-id="${b.id}" placeholder="Vul eigen thema in…" value="${escapeHtml(customVal)}" style="${isCustom && customVal ? '' : 'display:none;'} margin-top:6px;">
          </div>

          <div class="edit-field">
            <label>Status</label>
            <select data-field="status" data-id="${b.id}">
              <option value="aangevraagd" ${b.status==='aangevraagd'||!b.status?'selected':''}>Aangevraagd (te bestellen)</option>
              <option value="besteld" ${b.status==='besteld'?'selected':''}>Besteld (onderweg)</option>
              <option value="binnen" ${b.status==='binnen'?'selected':''}>Binnen (ontvangen)</option>
              <option value="afgewezen" ${b.status==='afgewezen'?'selected':''}>Afgewezen / Uitgesteld</option>
            </select>
          </div>

          <div class="edit-field" id="edit-afwijs-reden-wrap-${b.id}" style="${b.status==='afgewezen'?'':'display:none;'}">
            <label>Reden afwijzing / uitstel</label>
            <select data-field="afwijs_reden" data-id="${b.id}">
              <option value="Geen budget dit jaar (uitgesteld)" ${b.afwijs_reden==='Geen budget dit jaar (uitgesteld)'?'selected':''}>Geen budget dit jaar (uitgesteld)</option>
              <option value="Niet leverbaar" ${b.afwijs_reden==='Niet leverbaar'||(!b.afwijs_reden&&b.status==='afgewezen')?'selected':''}>Niet leverbaar</option>
              <option value="Afgewezen" ${b.afwijs_reden==='Afgewezen'?'selected':''}>Afgewezen</option>
              <option value="Reeds aanwezig op school" ${b.afwijs_reden==='Reeds aanwezig op school'?'selected':''}>Reeds aanwezig op school</option>
              <option value="Anders" ${b.afwijs_reden && !['Geen budget dit jaar (uitgesteld)','Niet leverbaar','Afgewezen','Reeds aanwezig op school'].includes(b.afwijs_reden)?'selected':''}>Anders...</option>
            </select>
          </div>

          <div class="edit-field full-width" id="edit-afwijs-toelichting-wrap-${b.id}" style="${b.status==='afgewezen'?'':'display:none;'}">
            <label>Toelichting afwijzing / uitstel</label>
            <input type="text" data-field="afwijs_toelichting" data-id="${b.id}" value="${escapeHtml(b.afwijs_toelichting || '')}" placeholder="Optionele toelichting voor de coördinator">
          </div>

          <div class="edit-field full-width">
            <label>Opmerking</label>
            <input type="text" data-field="opmerking" data-id="${b.id}" value="${escapeHtml(b.opmerking || '')}" placeholder="Optionele opmerking">
          </div>
        </div>

        <div class="edit-save-bar" style="display:none;">
          <button type="button" class="btn btn-primary btn-sm save-book-btn" data-id="${b.id}">💾 Wijzigingen opslaan</button>
          <button type="button" class="btn btn-neutral btn-sm cancel-book-btn" data-id="${b.id}">Herstellen</button>
          <span style="font-size:12px; color:var(--gold-dark); font-weight:600;">● Niet-opgeslagen wijzigingen</span>
        </div>

        <div class="coord-boekentips-box" data-id="${b.id}" style="margin-top:14px; padding:10px 14px; background:var(--bg); border-radius:8px; border:1px solid var(--line); display:flex; justify-content:space-between; align-items:center; gap:12px;">
          <div>
            <div style="font-size:13px; font-weight:600; color:var(--ink);">💡 Boekentips &amp; Lesideeën</div>
            <div class="coord-tip-count-text" style="font-size:12px; color:var(--ink-soft);">
              ${(() => {
                const count = parseBoekentips(b.boekentip).length;
                return count > 0 ? (count === 1 ? '1 boekentip aanwezig' : `${count} boekentips aanwezig`) : 'Nog geen boekentips voor dit boek';
              })()}
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm open-coord-tip-btn ${parseBoekentips(b.boekentip).length > 0 ? 'has-tips' : ''}" data-id="${b.id}">
            ${parseBoekentips(b.boekentip).length > 0 ? '💡 Bekijken &amp; Beheren' : '+ Boekentip toevoegen'}
          </button>
        </div>

        <div class="row-actions" style="align-items:flex-start; margin-top:14px; padding-top:10px; border-top:1px solid var(--line);">
          <button class="btn btn-ghost btn-sm" data-delete="${b.id}" style="color:var(--red);">Dit boek definitief verwijderen</button>
        </div>
      </div>
    </details>
  `;
}

function wireFullRow(row){
  const id = row.dataset.id;
  const book = allBooksCache.find(b => String(b.id) === String(id));
  const selCb = row.querySelector('.sel-alle');
  if (selCb){
    selCb.addEventListener('click', e => e.stopPropagation());
    selCb.addEventListener('change', () => updateAlleBulkInfo());
  }
  const badge = row.querySelector('.save-badge');
  const saveBar = row.querySelector('.edit-save-bar');
  const saveBtn = row.querySelector('.save-book-btn');
  const cancelBtn = row.querySelector('.cancel-book-btn');

  const titelInp = row.querySelector('[data-field="titel"]');
  const auteurInp = row.querySelector('[data-field="auteur"]');
  const fullPrijsInp = row.querySelector('[data-field="prijs"]');
  const isbnInp = row.querySelector('[data-field="isbn"]');
  const naamInp = row.querySelector('[data-field="naam_aanvrager"]');
  const catSelect = row.querySelector('[data-field="categorie"]');
  const themaSelect = row.querySelector('[data-field="thema"]');
  const andersInp = row.querySelector('.thema-anders-input');
  const statusSelect = row.querySelector('[data-field="status"]');
  const afwijsRedenSelect = row.querySelector('[data-field="afwijs_reden"]');
  const afwijsToelichtingInp = row.querySelector('[data-field="afwijs_toelichting"]');
  const afwijsRedenWrap = row.querySelector(`#edit-afwijs-reden-wrap-${id}`);
  const afwijsToelichtingWrap = row.querySelector(`#edit-afwijs-toelichting-wrap-${id}`);
  const opmerkingInp = row.querySelector('[data-field="opmerking"]');

  function markDirty(){
    if (saveBar) saveBar.style.display = 'flex';
    row.classList.add('has-changes');
    if (badge){
      badge.textContent = '';
      badge.classList.remove('visible');
    }
  }

  function resetToSaved(){
    const currentBook = allBooksCache.find(b => String(b.id) === String(id)) || book;
    if (!currentBook) return;

    if (titelInp) titelInp.value = currentBook.titel || '';
    if (auteurInp) auteurInp.value = currentBook.auteur || '';
    if (fullPrijsInp) fullPrijsInp.value = currentBook.prijs != null && currentBook.prijs !== '' ? formatBedrag(currentBook.prijs) : '';
    if (isbnInp) isbnInp.value = currentBook.isbn || '';
    if (naamInp) naamInp.value = currentBook.naam_aanvrager || '';
    if (catSelect) catSelect.value = currentBook.categorie || '';
    if (themaSelect) themaSelect.innerHTML = themaSelectHtml(currentBook, id);

    const veld = veldVoorCategorie(currentBook.categorie);
    const isCustom = veld ? !isBekendThema(currentBook.categorie, currentBook[veld]) : false;
    const customVal = (isCustom && veld) ? (currentBook[veld] || '') : '';
    if (andersInp){
      andersInp.value = customVal;
      andersInp.style.display = (isCustom && customVal) ? '' : 'none';
    }

    if (statusSelect) statusSelect.value = currentBook.status || 'aangevraagd';
    if (afwijsRedenSelect){
      const reden = currentBook.afwijs_reden || 'Geen budget dit jaar (uitgesteld)';
      afwijsRedenSelect.value = STANDAARD_AFWIJS_REDENEN.includes(reden) ? reden : 'Anders';
    }
    if (afwijsToelichtingInp) afwijsToelichtingInp.value = currentBook.afwijs_toelichting || '';
    if (afwijsRedenWrap) afwijsRedenWrap.style.display = currentBook.status === 'afgewezen' ? '' : 'none';
    if (afwijsToelichtingWrap) afwijsToelichtingWrap.style.display = currentBook.status === 'afgewezen' ? '' : 'none';
    if (opmerkingInp) opmerkingInp.value = currentBook.opmerking || '';

    if (saveBar) saveBar.style.display = 'none';
    row.classList.remove('has-changes');
  }

  // Luister naar invoer (markeer dirty, GEEN automatische opslag)
  titelInp?.addEventListener('input', markDirty);
  auteurInp?.addEventListener('input', markDirty);
  isbnInp?.addEventListener('input', markDirty);
  naamInp?.addEventListener('input', markDirty);
  statusSelect?.addEventListener('change', () => {
    if (afwijsRedenWrap) afwijsRedenWrap.style.display = statusSelect.value === 'afgewezen' ? '' : 'none';
    if (afwijsToelichtingWrap) afwijsToelichtingWrap.style.display = statusSelect.value === 'afgewezen' ? '' : 'none';
    markDirty();
  });
  afwijsRedenSelect?.addEventListener('change', markDirty);
  afwijsToelichtingInp?.addEventListener('input', markDirty);
  opmerkingInp?.addEventListener('input', markDirty);
  andersInp?.addEventListener('input', markDirty);

  if (fullPrijsInp){
    fullPrijsInp.addEventListener('input', markDirty);
    fullPrijsInp.addEventListener('blur', e => {
      const val = e.target.value.trim();
      if (val !== '') e.target.value = formatBedrag(val);
    });
  }

  catSelect?.addEventListener('change', e => {
    const newCat = e.target.value;
    if (themaSelect){
      themaSelect.innerHTML = themaSelectHtml({ categorie: newCat }, id);
    }
    if (andersInp){
      andersInp.style.display = 'none';
      andersInp.value = '';
    }
    markDirty();
  });

  themaSelect?.addEventListener('change', e => {
    const val = e.target.value;
    if (val === ANDERS){
      if (andersInp){
        andersInp.style.display = '';
        andersInp.focus();
      }
    } else {
      if (andersInp){
        andersInp.style.display = 'none';
        andersInp.value = '';
      }
    }
    markDirty();
  });

  // Opslaan knop
  saveBtn?.addEventListener('click', async () => {
    const currentBook = allBooksCache.find(b => String(b.id) === String(id));
    if (!currentBook) return;

    const newTitel = titelInp ? titelInp.value.trim() : currentBook.titel;
    if (!newTitel){
      alert('Vul een titel in voor dit boek.');
      titelInp?.focus();
      return;
    }

    const newAuteur = auteurInp ? (auteurInp.value.trim() || null) : null;
    const newPrijsRaw = fullPrijsInp ? fullPrijsInp.value.trim() : '';
    const newPrijs = newPrijsRaw ? parsePrijs(newPrijsRaw) : null;
    const newIsbn = isbnInp ? (isbnInp.value.replace(/\D/g, '').slice(0, 13) || null) : null;
    const newNaam = naamInp ? (naamInp.value.trim() || null) : null;
    const newCat = catSelect ? catSelect.value : currentBook.categorie;

    let newThema = themaSelect ? themaSelect.value : null;
    if (newThema === ANDERS){
      newThema = andersInp ? (andersInp.value.trim() || null) : null;
    }

    const newStatus = statusSelect ? statusSelect.value : (currentBook.status || 'aangevraagd');
    const newOpmerking = opmerkingInp ? (opmerkingInp.value.trim() || null) : null;

    const veld = newCat ? veldVoorCategorie(newCat) : null;
    const updates = {
      titel: newTitel,
      auteur: newAuteur,
      prijs: newPrijs,
      isbn: newIsbn,
      naam_aanvrager: newNaam,
      categorie: newCat || null,
      groep: null,
      jeelo_thema: null,
      overig_thema: null,
      kleuters_thema: null,
      status: newStatus,
      opmerking: newOpmerking
    };
    if (newThema && veld){
      updates[veld] = newThema;
    }

    if (newStatus === 'afgewezen'){
      let nieuweReden = afwijsRedenSelect ? afwijsRedenSelect.value : (currentBook.afwijs_reden || 'Niet leverbaar');
      // "Anders..." staat voor een zelf ingevulde reden: die tekst behouden in plaats van
      // hem te overschrijven met het woord "Anders".
      if (nieuweReden === 'Anders' && currentBook.afwijs_reden && !STANDAARD_AFWIJS_REDENEN.includes(currentBook.afwijs_reden)){
        nieuweReden = currentBook.afwijs_reden;
      }
      updates.afwijs_reden = nieuweReden;
      updates.afwijs_toelichting = afwijsToelichtingInp ? (afwijsToelichtingInp.value.trim() || null) : null;
    } else {
      updates.afwijs_reden = null;
      updates.afwijs_toelichting = null;
    }

    if (newStatus !== currentBook.status){
      if (newStatus === 'aangevraagd'){ updates.besteld_op = null; updates.binnen_op = null; }
      if (newStatus === 'besteld'){ updates.besteld_op = new Date().toISOString(); }
      if (newStatus === 'binnen'){ updates.binnen_op = new Date().toISOString(); }
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Opslaan…';

    const ok = await dbUpdate(id, updates);
    saveBtn.disabled = false;
    saveBtn.textContent = '💾 Wijzigingen opslaan';

    if (ok !== false){
      Object.assign(currentBook, updates);
      if (saveBar) saveBar.style.display = 'none';
      row.classList.remove('has-changes');
      updateSummaryHeader(row, currentBook);
      showSaveFeedback(badge);
      renderBudget();
    }
  });

  // Herstellen knop
  cancelBtn?.addEventListener('click', () => {
    resetToSaved();
  });

  // Verwijderen knop
  row.querySelector('[data-delete]')?.addEventListener('click', async () => {
    const boek = allBooksCache.find(x => String(x.id) === String(id));
    if (!bevestigVerwijderen(boek && boek.titel)) return;
    const { error } = await client.from('boeken').delete().eq('id', id);
    if (error){ alert('Verwijderen mislukt: ' + error.message); return; }
    allBooksCache = allBooksCache.filter(x => String(x.id) !== String(id));
    saveCachedBooks(allBooksCache);
    await refreshCoordinatorData(true);
  });

  const tipBtn = row.querySelector('.open-coord-tip-btn');
  if (tipBtn){
    tipBtn.addEventListener('click', e => {
      e.stopPropagation();
      openBoekentipModal(id);
    });
  }
}

// ---- Filters "Alle boeken" ----
let alleCategorieFilter = '';
let alleSubThemaFilter = '';
const alleLeegFilters = new Set();

function populateAlleSubThemaPills(){
  const container = document.getElementById('alle-sub-thema-container');
  const pillsEl = document.getElementById('alle-sub-thema-pills');
  const titleEl = document.getElementById('alle-sub-thema-title');
  if (!container || !pillsEl) return;

  if (!alleCategorieFilter || alleCategorieFilter === '__zonder_cat__'){
    container.style.display = 'none';
    pillsEl.innerHTML = '';
    alleSubThemaFilter = '';
    return;
  }

  container.style.display = '';
  if (alleCategorieFilter === 'Kleuters'){
    titleEl.textContent = "Thema's binnen Kleuters:";
    const waarden = [...new Set(allBooksCache.filter(b => b.categorie === 'Kleuters' && b.kleuters_thema).map(b => b.kleuters_thema))].sort((a,b) => a.localeCompare(b,'nl'));
    let html = `<button class="pill ${alleSubThemaFilter===''?'active':''}" data-subthema="">Alle kleuterthema's</button>`;
    html += waarden.map(w => `<button class="pill ${alleSubThemaFilter===w?'active':''}" data-subthema="${escapeHtml(w)}">${escapeHtml(w)}</button>`).join('');
    pillsEl.innerHTML = html;
  } else if (alleCategorieFilter === 'Overig'){
    titleEl.textContent = "Thema's binnen Overige thema's:";
    const waarden = [...new Set(allBooksCache.filter(b => b.categorie === 'Overig' && b.overig_thema).map(b => b.overig_thema))].sort((a,b) => a.localeCompare(b,'nl'));
    let html = `<button class="pill ${alleSubThemaFilter===''?'active':''}" data-subthema="">Alle overige thema's</button>`;
    html += waarden.map(w => `<button class="pill ${alleSubThemaFilter===w?'active':''}" data-subthema="${escapeHtml(w)}">${escapeHtml(w)}</button>`).join('');
    pillsEl.innerHTML = html;
  } else if (alleCategorieFilter === 'Groep'){
    titleEl.textContent = "Groepen:";
    let html = `<button class="pill ${alleSubThemaFilter===''?'active':''}" data-subthema="">Alle groepen</button>`;
    html += GROEPEN.map(g => `<button class="pill ${alleSubThemaFilter===g?'active':''}" data-subthema="${escapeHtml(g)}">${escapeHtml(g)}</button>`).join('');
    pillsEl.innerHTML = html;
  } else if (alleCategorieFilter === 'Jeelo'){
    titleEl.textContent = "Jeelo projecten:";
    let html = `<button class="pill ${alleSubThemaFilter===''?'active':''}" data-subthema="">Alle Jeelo thema's</button>`;
    html += JEELO_THEMAS.map(j => `<button class="pill ${alleSubThemaFilter===j?'active':''}" data-subthema="${escapeHtml(j)}">${escapeHtml(j)}</button>`).join('');
    pillsEl.innerHTML = html;
  }

  pillsEl.querySelectorAll('.pill').forEach(p => {
    p.addEventListener('click', () => {
      alleSubThemaFilter = p.dataset.subthema || '';
      pillsEl.querySelectorAll('.pill').forEach(btn => btn.classList.toggle('active', btn === p));
      renderAlleBoeken();
    });
  });
}

function updateResetButtonVisibility(q, statusFilter){
  const resetBtn = document.getElementById('alle-reset-filters');
  if (!resetBtn) return;
  const hasFilter = Boolean(
    q ||
    statusFilter !== '' ||
    alleCategorieFilter !== '' ||
    alleSubThemaFilter !== '' ||
    alleLeegFilters.size > 0
  );
  resetBtn.style.display = hasFilter ? 'inline-block' : 'none';
}

const ALLE_PAGE_SIZE = 40;
let alleDisplayCount = ALLE_PAGE_SIZE;

function renderAlleBoeken(resetCount = true){
  if (resetCount){
    alleDisplayCount = ALLE_PAGE_SIZE;
  }
  const openIds = new Set([...document.querySelectorAll('#lijst-alle details[open]')].map(d => d.dataset.id));
  const q = (document.getElementById('alle-zoek')?.value || '').trim().toLowerCase();
  const statusFilter = document.getElementById('alle-status-filter')?.value || '';

  updateResetButtonVisibility(q, statusFilter);

  let lijst = [...allBooksCache];

  if (q){
    lijst = lijst.filter(b => boekZoekTekst(b).includes(q));
  }

  if (statusFilter === ''){
    lijst = lijst.filter(b => (b.status || 'aangevraagd') !== 'afgewezen');
  } else if (statusFilter === '__alle__'){
    // Alles tonen
  } else {
    lijst = lijst.filter(b => (b.status || 'aangevraagd') === statusFilter);
  }

  if (alleCategorieFilter === '__zonder_cat__'){
    lijst = lijst.filter(b => !b.categorie || String(b.categorie).trim() === '');
  } else if (alleCategorieFilter){
    lijst = lijst.filter(b => b.categorie === alleCategorieFilter);
  }

  if (alleSubThemaFilter){
    lijst = lijst.filter(b => themaVan(b) === alleSubThemaFilter);
  }

  if (alleLeegFilters.has('zonder_kleuters_thema')){
    lijst = lijst.filter(b => b.categorie === 'Kleuters' && (!b.kleuters_thema || b.kleuters_thema.trim() === ''));
  }
  if (alleLeegFilters.has('met_kleuters_thema')){
    lijst = lijst.filter(b => b.categorie === 'Kleuters' && b.kleuters_thema && b.kleuters_thema.trim() !== '');
  }

  if (alleLeegFilters.has('zonder_overig_thema')){
    lijst = lijst.filter(b => b.categorie === 'Overig' && (!b.overig_thema || b.overig_thema.trim() === ''));
  }
  if (alleLeegFilters.has('met_overig_thema')){
    lijst = lijst.filter(b => b.categorie === 'Overig' && b.overig_thema && b.overig_thema.trim() !== '');
  }

  if (alleLeegFilters.has('zonder_groep')){
    lijst = lijst.filter(b => b.categorie === 'Groep' && (!b.groep || b.groep.trim() === ''));
  }
  if (alleLeegFilters.has('met_groep')){
    lijst = lijst.filter(b => b.categorie === 'Groep' && b.groep && b.groep.trim() !== '');
  }

  if (alleLeegFilters.has('zonder_categorie')){
    lijst = lijst.filter(b => !b.categorie || String(b.categorie).trim() === '');
  }
  if (alleLeegFilters.has('met_categorie')){
    lijst = lijst.filter(b => b.categorie && String(b.categorie).trim() !== '');
  }

  if (alleLeegFilters.has('zonder_isbn')){
    lijst = lijst.filter(b => !b.isbn || String(b.isbn).trim() === '');
  }
  if (alleLeegFilters.has('met_isbn')){
    lijst = lijst.filter(b => b.isbn && String(b.isbn).trim() !== '');
  }

  if (alleLeegFilters.has('zonder_auteur')){
    lijst = lijst.filter(b => !b.auteur || String(b.auteur).trim() === '');
  }
  if (alleLeegFilters.has('met_auteur')){
    lijst = lijst.filter(b => b.auteur && String(b.auteur).trim() !== '');
  }

  if (alleLeegFilters.has('zonder_prijs')){
    lijst = lijst.filter(b => b.prijs == null || b.prijs === '' || parsePrijs(b.prijs) === 0);
  }
  if (alleLeegFilters.has('met_prijs')){
    lijst = lijst.filter(b => b.prijs != null && b.prijs !== '' && parsePrijs(b.prijs) > 0);
  }

  if (alleLeegFilters.has('zonder_opmerking')){
    lijst = lijst.filter(b => !b.opmerking || String(b.opmerking).trim() === '');
  }
  if (alleLeegFilters.has('met_opmerking')){
    lijst = lijst.filter(b => b.opmerking && String(b.opmerking).trim() !== '');
  }

  const countEl = document.getElementById('alle-count');
  if (countEl){
    countEl.textContent = lijst.length + (lijst.length === 1 ? ' boek gevonden' : ' boeken gevonden');
  }

  const container = document.getElementById('lijst-alle');
  if (!container) return;
  if (!lijst.length){
    container.innerHTML = `<div class="empty-state">Geen boeken gevonden met de huidige filters.</div>`;
    updateAlleBulkInfo();
    return;
  }

  const zichtbaar = lijst.slice(0, alleDisplayCount);
  const heeftMeer = lijst.length > alleDisplayCount;
  const resterend = lijst.length - alleDisplayCount;

  const loadMoreHtml = heeftMeer ? `
    <div class="load-more-wrap" style="margin-top:16px;">
      <div class="load-more-info">Je bekijkt ${zichtbaar.length} van de ${lijst.length} boeken</div>
      <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center;">
        <button type="button" class="btn btn-neutral btn-load-more" id="btn-alle-load-more">
          Toon nog ${Math.min(resterend, ALLE_PAGE_SIZE)} boeken (${resterend} resterend)
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-alle-load-all" style="color:var(--ink-soft);">
          Toon alle ${lijst.length} boeken
        </button>
      </div>
    </div>
  ` : '';

  container.innerHTML = zichtbaar.map(fullRowHtml).join('') + loadMoreHtml;
  container.querySelectorAll('.book-details').forEach(row => {
    wireFullRow(row);
    if (openIds.has(row.dataset.id)) row.open = true;
  });

  document.getElementById('btn-alle-load-more')?.addEventListener('click', () => {
    alleDisplayCount += ALLE_PAGE_SIZE;
    renderAlleBoeken(false);
  });

  document.getElementById('btn-alle-load-all')?.addEventListener('click', () => {
    alleDisplayCount = lijst.length;
    renderAlleBoeken(false);
  });

  updateAlleBulkInfo();
}

const debouncedRenderAlleBoeken = debounce(() => renderAlleBoeken(true), 150);
document.getElementById('alle-zoek')?.addEventListener('input', debouncedRenderAlleBoeken);
document.getElementById('alle-status-filter')?.addEventListener('change', () => renderAlleBoeken(true));

document.querySelectorAll('#alle-cat-pills .pill').forEach(btn => {
  btn.addEventListener('click', () => {
    alleCategorieFilter = btn.dataset.cat || '';
    document.querySelectorAll('#alle-cat-pills .pill').forEach(p => p.classList.toggle('active', p === btn));
    alleSubThemaFilter = '';
    populateAlleSubThemaPills();
    renderAlleBoeken(true);
  });
});

const FILTER_PAIRS = {
  'zonder_kleuters_thema': 'met_kleuters_thema',
  'met_kleuters_thema': 'zonder_kleuters_thema',
  'zonder_overig_thema': 'met_overig_thema',
  'met_overig_thema': 'zonder_overig_thema',
  'zonder_groep': 'met_groep',
  'met_groep': 'zonder_groep',
  'zonder_categorie': 'met_categorie',
  'met_categorie': 'zonder_categorie',
  'zonder_isbn': 'met_isbn',
  'met_isbn': 'zonder_isbn',
  'zonder_auteur': 'met_auteur',
  'met_auteur': 'zonder_auteur',
  'zonder_prijs': 'met_prijs',
  'met_prijs': 'zonder_prijs',
  'zonder_opmerking': 'met_opmerking',
  'met_opmerking': 'zonder_opmerking'
};

document.querySelectorAll('#alle-eigenschappen-filters .pill[data-leegfilter]').forEach(btn => {
  btn.addEventListener('click', () => {
    const f = btn.dataset.leegfilter;
    const opposite = FILTER_PAIRS[f];
    if (alleLeegFilters.has(f)){
      alleLeegFilters.delete(f);
      btn.classList.remove('active');
    } else {
      alleLeegFilters.add(f);
      btn.classList.add('active');
      if (opposite && alleLeegFilters.has(opposite)){
        alleLeegFilters.delete(opposite);
        document.querySelector(`#alle-eigenschappen-filters .pill[data-leegfilter="${opposite}"]`)?.classList.remove('active');
      }
    }
    renderAlleBoeken(true);
  });
});

document.getElementById('alle-reset-filters')?.addEventListener('click', () => {
  document.getElementById('alle-zoek').value = '';
  document.getElementById('alle-status-filter').value = '';
  alleCategorieFilter = '';
  alleSubThemaFilter = '';
  alleLeegFilters.clear();
  document.querySelectorAll('#alle-cat-pills .pill').forEach(p => p.classList.toggle('active', p.dataset.cat === ''));
  document.querySelectorAll('#alle-eigenschappen-filters .pill').forEach(p => p.classList.remove('active'));
  populateAlleSubThemaPills();
  renderAlleBoeken(true);
});

// ---- Bulk Toolbar ----
function updateAlleBulkInfo(){
  const allCbs = [...document.querySelectorAll('.sel-alle')];
  const checked = allCbs.filter(cb => cb.checked);

  const masterCb = document.getElementById('sel-all-alle');
  if (masterCb){
    masterCb.disabled = allCbs.length === 0;
    masterCb.checked = allCbs.length > 0 && checked.length === allCbs.length;
    masterCb.indeterminate = checked.length > 0 && checked.length < allCbs.length;
  }
  const infoEl = document.getElementById('alle-bulk-info');
  if (infoEl){
    if (allCbs.length === 0){
      infoEl.textContent = '0 geselecteerd';
    } else if (checked.length === 0){
      infoEl.textContent = `0 van de ${allCbs.length} geselecteerd`;
    } else {
      infoEl.innerHTML = `<strong>${checked.length}</strong> van de <strong>${allCbs.length}</strong> geselecteerd`;
    }
  }

  const deselectBtn = document.getElementById('alle-bulk-deselect');
  if (deselectBtn){
    deselectBtn.style.display = checked.length > 0 ? 'inline-block' : 'none';
  }

  const hasSel = checked.length > 0;
  const statusBtn = document.getElementById('alle-bulk-status-apply');
  if (statusBtn) statusBtn.disabled = !hasSel;
  const themaBtn = document.getElementById('alle-bulk-thema-apply');
  if (themaBtn) themaBtn.disabled = !hasSel;
  const opmSetBtn = document.getElementById('alle-bulk-opmerking-set');
  if (opmSetBtn) opmSetBtn.disabled = !hasSel;
  const opmDelBtn = document.getElementById('alle-bulk-opmerking-delete');
  if (opmDelBtn) opmDelBtn.disabled = !hasSel;
  const deleteBtn = document.getElementById('alle-bulk-delete');
  if (deleteBtn) deleteBtn.disabled = !hasSel;
}

function populateBulkThemaSelect(cat, themaEl){
  let html = '';
  if (cat === '__geen__' || !cat){
    html = `<option value="" selected>(geen thema)</option>`;
  } else if (cat === 'Groep'){
    html = `<option value="" disabled selected>Kies groep…</option>`
      + `<option value="__leeg__">(Geen groep)</option>`
      + GROEPEN.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  } else if (cat === 'Jeelo'){
    html = `<option value="" disabled selected>Kies thema…</option>`
      + `<option value="__leeg__">(Geen Jeelo-thema)</option>`
      + JEELO_THEMAS.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  } else if (cat === 'Kleuters'){
    html = `<option value="" disabled selected>Kies kleuterthema…</option>`
      + `<option value="__leeg__">(Geen kleuterthema)</option>`
      + KLEUTERS_THEMAS.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('')
      + `<option value="${ANDERS}">Anders, namelijk…</option>`;
  } else {
    html = `<option value="" disabled selected>Kies overig thema…</option>`
      + `<option value="__leeg__">(Geen overig thema)</option>`
      + OVERIGE_THEMAS.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('')
      + `<option value="${ANDERS}">Anders, namelijk…</option>`;
  }
  themaEl.innerHTML = html;
}

function initAlleBulkThema(){
  const catEl = document.getElementById('alle-bulk-cat');
  const themaEl = document.getElementById('alle-bulk-thema');
  const andersEl = document.getElementById('alle-bulk-thema-anders');
  if (!catEl || !themaEl) return;
  populateBulkThemaSelect(catEl.value, themaEl);
  catEl.addEventListener('change', () => {
    populateBulkThemaSelect(catEl.value, themaEl);
    if (andersEl) andersEl.style.display = 'none';
  });
  themaEl.addEventListener('change', () => {
    if (andersEl){
      andersEl.style.display = themaEl.value === ANDERS ? 'inline-block' : 'none';
      if (themaEl.value === ANDERS) andersEl.focus();
    }
  });
}
initAlleBulkThema();

document.getElementById('sel-all-alle')?.addEventListener('change', e => {
  document.querySelectorAll('.sel-alle').forEach(cb => { cb.checked = e.target.checked; });
  updateAlleBulkInfo();
});

document.getElementById('alle-bulk-deselect')?.addEventListener('click', () => {
  document.querySelectorAll('.sel-alle').forEach(cb => { cb.checked = false; });
  const masterCb = document.getElementById('sel-all-alle');
  if (masterCb) masterCb.checked = false;
  updateAlleBulkInfo();
});

document.getElementById('alle-bulk-status-apply')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-alle:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const nieuweStatus = document.getElementById('alle-bulk-status').value;
  const updates = { status: nieuweStatus };
  if (nieuweStatus === 'aangevraagd'){ updates.besteld_op = null; updates.binnen_op = null; }
  if (nieuweStatus === 'besteld'){ updates.besteld_op = new Date().toISOString(); }
  if (nieuweStatus === 'binnen'){ updates.binnen_op = new Date().toISOString(); }

  const { error } = await client.from('boeken').update(updates).in('id', ids);
  if (error){ alert('Bulk-wijziging status mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (ids.includes(String(b.id))) Object.assign(b, updates);
  });
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

document.getElementById('alle-bulk-thema-apply')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-alle:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const cat = document.getElementById('alle-bulk-cat').value;
  if (cat === '__geen__' || !cat){
    const updates = {
      categorie: null,
      groep: null,
      jeelo_thema: null,
      overig_thema: null,
      kleuters_thema: null
    };
    const { error } = await client.from('boeken').update(updates).in('id', ids);
    if (error){ alert('Bulk-wijziging categorie mislukt: ' + error.message); return; }
    allBooksCache.forEach(b => {
      if (ids.includes(String(b.id))) Object.assign(b, updates);
    });
    saveCachedBooks(allBooksCache);
    await refreshCoordinatorData(true);
    return;
  }
  const rawThema = document.getElementById('alle-bulk-thema').value;
  if (!rawThema){
    alert('Kies eerst een thema of groep uit de lijst.');
    return;
  }
  let thema = rawThema;
  if (rawThema === '__leeg__'){
    thema = null;
  } else if (rawThema === ANDERS){
    const andersInp = document.getElementById('alle-bulk-thema-anders');
    thema = (andersInp ? andersInp.value : '').trim();
    if (!thema){
      alert('Vul het eigen thema in het invoerveld in.');
      if (andersInp) andersInp.focus();
      return;
    }
  }

  const veld = veldVoorCategorie(cat);
  const updates = {
    categorie: cat,
    groep: null,
    jeelo_thema: null,
    overig_thema: null,
    kleuters_thema: null
  };
  updates[veld] = thema;

  const { error } = await client.from('boeken').update(updates).in('id', ids);
  if (error){ alert('Bulk-wijziging categorie/thema mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (ids.includes(String(b.id))) Object.assign(b, updates);
  });
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

document.getElementById('alle-bulk-opmerking-set')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-alle:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const txt = document.getElementById('alle-bulk-opmerking-tekst').value.trim();
  if (!txt){
    if (!confirm('Er is geen tekst ingevuld. Wil je de opmerking van alle geselecteerde boeken leegmaken?')) return;
  }
  const updates = { opmerking: txt || null };
  const { error } = await client.from('boeken').update(updates).in('id', ids);
  if (error){ alert('Instellen van opmerking mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (ids.includes(String(b.id))) Object.assign(b, updates);
  });
  saveCachedBooks(allBooksCache);
  document.getElementById('alle-bulk-opmerking-tekst').value = '';
  await refreshCoordinatorData(true);
});

document.getElementById('alle-bulk-opmerking-delete')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-alle:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const metOpmerking = allBooksCache.filter(b => ids.includes(String(b.id)) && b.opmerking && String(b.opmerking).trim() !== '');
  if (!metOpmerking.length){
    alert('Geen van de geselecteerde boeken heeft een opmerking.');
    return;
  }
  const vraag = metOpmerking.length === 1
    ? 'Weet je zeker dat je de opmerking van 1 geselecteerd boek wilt wissen?'
    : `Weet je zeker dat je de opmerking van ${metOpmerking.length} geselecteerde boeken wilt wissen?`;
  if (!confirm(vraag)) return;
  const idsToClear = metOpmerking.map(b => b.id);
  const { error } = await client.from('boeken').update({ opmerking: null }).in('id', idsToClear);
  if (error){ alert('Wissen van opmerkingen mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (idsToClear.includes(b.id)) b.opmerking = null;
  });
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

document.getElementById('alle-bulk-delete')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-alle:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  if (!confirm(`${ids.length} boek(en) definitief verwijderen?\n\nDit kan NIET ongedaan worden gemaakt (geen back-up).`)) return;
  const resultaten = await Promise.all(ids.map(id => client.from('boeken').delete().eq('id', id)));
  const mislukteIds = ids.filter((id, i) => resultaten[i].error);
  if (mislukteIds.length) alert(`Verwijderen van ${mislukteIds.length} boek(en) mislukt.`);
  allBooksCache = allBooksCache.filter(b => !ids.includes(String(b.id)) || mislukteIds.includes(String(b.id)));
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

function updateBulkInfo(groep){
  const checkboxClass = groep === 'aangevraagd' ? '.sel-aangevraagd' : '.sel-besteld';
  const infoId = groep === 'aangevraagd' ? 'te-bestellen-info' : 'onderweg-info';
  const buttonId = groep === 'aangevraagd' ? 'bulk-besteld' : 'bulk-binnen';
  const allCheckboxId = groep === 'aangevraagd' ? 'sel-all-aangevraagd' : 'sel-all-besteld';

  const allCbs = [...document.querySelectorAll(checkboxClass)];
  const checked = allCbs.filter(cb => cb.checked);

  const masterCb = document.getElementById(allCheckboxId);
  if (masterCb){
    masterCb.disabled = allCbs.length === 0;
    masterCb.checked = allCbs.length > 0 && checked.length === allCbs.length;
    masterCb.indeterminate = checked.length > 0 && checked.length < allCbs.length;
  }

  const total = checked.reduce((sum, cb) => {
    const b = allBooksCache.find(x => String(x.id) === String(cb.dataset.id));
    return sum + (b ? parsePrijs(b.prijs) : 0);
  }, 0);
  const infoEl = document.getElementById(infoId);
  if (infoEl){
    if (allCbs.length === 0){
      infoEl.textContent = '0 geselecteerd';
    } else if (checked.length === 0){
      infoEl.textContent = `0 van de ${allCbs.length} geselecteerd`;
    } else {
      infoEl.innerHTML = `<strong>${checked.length}</strong> van de <strong>${allCbs.length}</strong> geselecteerd &middot; totaal <strong>${euro(total)}</strong>`;
    }
  }
  const btn = document.getElementById(buttonId);
  if (btn) btn.disabled = checked.length === 0;
}

document.getElementById('sel-all-aangevraagd')?.addEventListener('change', e => {
  document.querySelectorAll('.sel-aangevraagd').forEach(cb => { cb.checked = e.target.checked; });
  updateBulkInfo('aangevraagd');
});

document.getElementById('sel-all-besteld')?.addEventListener('change', e => {
  document.querySelectorAll('.sel-besteld').forEach(cb => { cb.checked = e.target.checked; });
  updateBulkInfo('besteld');
});

document.getElementById('bulk-besteld')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-aangevraagd:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const now = new Date().toISOString();
  const { error } = await client.from('boeken').update({ status: 'besteld', besteld_op: now }).in('id', ids);
  if (error){ console.error(error); alert('Markeren als besteld is mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (ids.includes(String(b.id))) { b.status = 'besteld'; b.besteld_op = now; }
  });
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

document.getElementById('bulk-binnen')?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.sel-besteld:checked')].map(cb => cb.dataset.id);
  if (!ids.length) return;
  const now = new Date().toISOString();
  const { error } = await client.from('boeken').update({ status: 'binnen', binnen_op: now }).in('id', ids);
  if (error){ console.error(error); alert('Markeren als binnengekomen is mislukt: ' + error.message); return; }
  allBooksCache.forEach(b => {
    if (ids.includes(String(b.id))) { b.status = 'binnen'; b.binnen_op = now; }
  });
  saveCachedBooks(allBooksCache);
  await refreshCoordinatorData(true);
});

// ---------- Export: CSV & Printbare Bestelbon (Keuze 18) ----------
function exportBestellingenCsv(){
  const checked = [...document.querySelectorAll('.sel-aangevraagd:checked')].map(cb => cb.dataset.id);
  let boeken = checked.length
    ? allBooksCache.filter(b => checked.includes(String(b.id)))
    : allBooksCache.filter(b => b.status === 'aangevraagd' || !b.status);

  if (!boeken.length){
    alert('Geen boeken om te exporteren.');
    return;
  }

  // Tekst die iemand in het aanvraagformulier typt kan met = + - of @ beginnen; Excel zou dat
  // als formule uitvoeren. Een apostrof ervoor maakt er gewone tekst van.
  const cel = waarde => {
    let tekst = String(waarde == null ? '' : waarde);
    if (/^[=+\-@\t\r]/.test(tekst)) tekst = "'" + tekst;
    return `"${tekst.replace(/"/g, '""')}"`;
  };
  const header = ['Titel', 'Auteur', 'ISBN', 'Prijs', 'Categorie', 'Thema of Groep', 'Aanvrager', 'Opmerking'];
  const rows = boeken.map(b => [
    cel(b.titel),
    cel(b.auteur),
    cel(b.isbn),
    `"${formatBedrag(b.prijs || 0)}"`,
    cel(b.categorie),
    cel(themaVan(b)),
    cel(b.naam_aanvrager),
    cel(b.opmerking)
  ]);

  const csvContent = '\uFEFF' + [header.join(';'), ...rows.map(r => r.join(';'))].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const datumStr = new Date().toISOString().slice(0, 10);
  a.download = `bestelling-sterrenwerk-${datumStr}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function printBestelbon(){
  const checked = [...document.querySelectorAll('.sel-aangevraagd:checked')].map(cb => cb.dataset.id);
  let boeken = checked.length
    ? allBooksCache.filter(b => checked.includes(String(b.id)))
    : allBooksCache.filter(b => b.status === 'aangevraagd' || !b.status);

  if (!boeken.length){
    alert('Geen te bestellen boeken geselecteerd om te printen.');
    return;
  }

  const datum = new Date().toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' });
  const totaalBedrag = boeken.reduce((sum, b) => sum + parsePrijs(b.prijs), 0);

  const printArea = document.getElementById('print-bestelbon-area');
  if (!printArea) return;

  function bestemdVoorTekst(b){
    const parts = [];
    const thema = themaLabel(b);
    if (thema) parts.push(thema);
    if (b.naam_aanvrager) parts.push(b.naam_aanvrager);
    return parts.join(' — ') || '—';
  }

  printArea.innerHTML = `
    <div class="print-order-sheet">
      <div class="print-header">
        <div style="display:flex; justify-content:space-between; align-items:flex-start;">
          <div>
            <h1 style="font-size:18pt; margin:0 0 4px; font-weight:700; color:#000;">Bestellijst Boeken</h1>
            <div style="font-size:12pt; font-weight:600; color:#111;">Basisschool Het Sterrenwerk</div>
            <div style="font-size:9.5pt; color:#555; margin-top:2px;">Bestemd voor boekhandel / leverancier</div>
          </div>
          <div style="text-align:right; font-size:9.5pt; color:#222; line-height:1.4;">
            <div><strong>Besteldatum:</strong> ${datum}</div>
            <div><strong>Aantal titels:</strong> ${boeken.length}</div>
            <div><strong>Totaalbedrag (indicatie):</strong> ${euro(totaalBedrag)}</div>
          </div>
        </div>
      </div>

      <table class="print-table">
        <thead>
          <tr>
            <th style="width:30px; text-align:center;">#</th>
            <th style="width:45px; text-align:center;">Aantal</th>
            <th style="width:145px;">ISBN-13</th>
            <th>Titel</th>
            <th style="width:150px;">Auteur</th>
            <th style="width:130px;">Bestemd voor</th>
            <th style="width:75px; text-align:right;">Prijs</th>
          </tr>
        </thead>
        <tbody>
          ${boeken.map((b, idx) => `
            <tr>
              <td style="text-align:center; color:#555;">${idx + 1}</td>
              <td style="text-align:center; font-weight:700;">1x</td>
              <td class="isbn-cell">${escapeHtml(b.isbn || '—')}</td>
              <td><strong>${escapeHtml(b.titel)}</strong></td>
              <td>${escapeHtml(b.auteur || '—')}</td>
              <td style="font-size:9pt; color:#333;">${escapeHtml(bestemdVoorTekst(b))}</td>
              <td style="text-align:right;">${b.prijs ? euro(b.prijs) : '—'}</td>
            </tr>
          `).join('')}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="6" style="text-align:right; font-weight:700;">
              Totaal (${boeken.length} ${boeken.length === 1 ? 'boek' : 'boeken'}):
            </td>
            <td style="text-align:right; font-weight:700;">${euro(totaalBedrag)}</td>
          </tr>
        </tfoot>
      </table>

      <div class="print-footer" style="margin-top:20px; padding-top:10px; border-top:1px solid #CCC; display:flex; justify-content:space-between; font-size:8.5pt; color:#555;">
        <div>Basisschool Het Sterrenwerk &middot; Boekenbestelling</div>
        <div>Graag leveren t.a.v. de taalcoördinator / administratie</div>
      </div>
    </div>
  `;

  // Maak printgebied zichtbaar voor de afdruk-dialoog
  printArea.style.display = 'block';

  // Roep print aan en verberg het gebied naderhand weer
  setTimeout(() => {
    window.print();
    setTimeout(() => {
      printArea.style.display = 'none';
    }, 400);
  }, 100);
}

document.getElementById('btn-export-csv')?.addEventListener('click', exportBestellingenCsv);
document.getElementById('btn-print-bestelbon')?.addEventListener('click', printBestelbon);

// Waarschuwing bij verlaten van de pagina als er nog niet-opgeslagen wijzigingen zijn
window.addEventListener('beforeunload', e => {
  if (document.querySelector('.book-row.has-changes, .book-details.has-changes')){
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- Init ----------
// 1. Direct uit lokale cache tonen (binnen ~10ms!)
const cachedStartupBooks = loadCachedBooks();
if (cachedStartupBooks && cachedStartupBooks.length > 0){
  allBooksCache = cachedStartupBooks;
  renderZoekLijst();
  if (coordUnlocked) refreshCoordinatorData(true);
}

// 2. Verse data op de achtergrond synchroniseren
fetchAllBooks().then(() => {
  // Als er nog geen cache was (koude eerste start), toon dan nu de boeken
  if (!cachedStartupBooks || !cachedStartupBooks.length){
    renderZoekLijst();
    if (coordUnlocked) refreshCoordinatorData(true);
  }
});
