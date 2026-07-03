/* ==========================================================================
   components.js — reusable UI widgets:
     - createFloatingPanel(): shared open/close/position logic for every
       dropdown sheet (combobox, airlines filter, priority list)
     - enhanceSelect(): searchable combobox layered over a native <select>
     - createDatePicker(): dropdown calendar bound to a hidden input
   ========================================================================== */

/* ---- floating panel base ----
   Panels are portaled to <body> (fixed positioning) so they're never clipped
   by overflow:hidden ancestors, and closed on outside click / Escape while
   staying positioned during page scroll. */
function scrollTriggerIntoDropdownView(triggerEl, opts={}){
  const r = triggerEl.getBoundingClientRect();
  const targetTop = opts.topOffset || 86;
  const bottomRoom = opts.bottomRoom || 460;
  const needsMoreRoom = window.innerHeight - r.bottom < bottomRoom;
  const tooLow = r.top > targetTop + 30;
  if(!needsMoreRoom && !tooLow) return;
  const y = Math.max(0, window.scrollY + r.top - targetTop);
  window.scrollTo({ top:y, behavior:'smooth' });
}

function createFloatingPanel(triggerEl, panelEl, opts={}){
  document.body.appendChild(panelEl);
  const width = opts.width || 340;

  function reposition(){
    const r = triggerEl.getBoundingClientRect();
    const panelW = Math.min(width, window.innerWidth - 24);
    panelEl.style.width = panelW + 'px';
    let left = Math.max(12, Math.min(r.left, window.innerWidth - panelW - 12));
    panelEl.style.left = left + 'px';
    // Pick whichever side of the trigger has more room, then cap the
    // panel's height to the space actually available on that side so long
    // lists scroll inside the panel instead of running off the viewport.
    const spaceBelow = window.innerHeight - r.bottom - 20;
    const spaceAbove = r.top - 20;
    const wanted = Math.min(560, panelEl.scrollHeight || 560);
    const openUp = spaceBelow < Math.min(wanted, 260) && spaceAbove > spaceBelow;
    if(openUp){
      panelEl.style.top = '';
      panelEl.style.bottom = (window.innerHeight - r.top + 8) + 'px';
      panelEl.style.maxHeight = Math.max(180, Math.min(560, spaceAbove)) + 'px';
    }else{
      panelEl.style.bottom = '';
      panelEl.style.top = (r.bottom + 8) + 'px';
      panelEl.style.maxHeight = Math.max(180, Math.min(560, spaceBelow)) + 'px';
    }
  }
  function isOpen(){ return panelEl.classList.contains('open'); }
  function open(){
    if(isOpen()) return;
    scrollTriggerIntoDropdownView(triggerEl, { bottomRoom: opts.bottomRoom || 460, topOffset: opts.topOffset || 86 });
    panelEl.classList.add('open');
    reposition();
    if(opts.onOpen) opts.onOpen();
    // Re-measure once content is rendered (onOpen may have rebuilt the list).
    requestAnimationFrame(reposition);
  }
  function close(){
    if(!isOpen()) return;
    panelEl.classList.remove('open');
    if(opts.onClose) opts.onClose();
  }
  function toggle(){ isOpen() ? close() : open(); }

  // Most panels open on a plain trigger click; the combobox opts out
  // (bindTrigger:false) because it gates the click on select.disabled.
  if(opts.bindTrigger !== false){
    triggerEl.addEventListener('click', (e)=>{ e.stopPropagation(); toggle(); });
  }

  document.addEventListener('click', (e)=>{
    if(isOpen() && !panelEl.contains(e.target) && !triggerEl.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e)=>{ if(e.key==='Escape' && isOpen()) close(); });
  window.addEventListener('scroll', ()=>{ if(isOpen()) reposition(); }, true);
  window.addEventListener('resize', ()=>{ if(isOpen()) reposition(); });

  return { open, close, toggle, isOpen, reposition, panel: panelEl };
}

/* ---- searchable combobox ----
   Layers a search-driven dropdown over a native <select> WITHOUT changing
   the select's API: the select keeps its options, .value, .disabled and
   'change' events, so all existing populate/read code works untouched. The
   native select is visually hidden; a trigger button mirrors its state.
   Repopulation (innerHTML/appendChild) and .disabled flips are picked up by
   a MutationObserver; programmatic .value writes should go through
   setSelectValue()/fillSelect() which call refreshSearchSelect(). */
function enhanceSelect(sel, opts={}){
  if(sel._ss) return sel._ss;
  const title = opts.title || sel.dataset.ssTitle || '';
  const searchable = opts.search !== false;

  sel.style.display = 'none';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ss-trigger' + (opts.pill ? ' pill' : '');
  trigger.setAttribute('aria-haspopup','listbox');
  trigger.setAttribute('aria-expanded','false');
  trigger.innerHTML = `<span class="ss-value placeholder"></span><span class="ss-caret">▼</span>`;
  sel.after(trigger);
  const valueEl = trigger.querySelector('.ss-value');

  const panel = document.createElement('div');
  panel.className = 'dd-panel ss-panel';
  panel.innerHTML = `
    <div class="dd-head"><div class="dd-title">${escapeHtml(title)}</div>
      <button type="button" class="dd-close" aria-label="Close">×</button></div>
    <div class="ss-search">
      <span class="ss-search-icon">🔍</span>
      <input type="text" placeholder="${escapeHtml(opts.searchPlaceholder || 'Search…')}" autocomplete="off">
    </div>
    <div class="ss-list" role="listbox"></div>`;
  const searchInput = panel.querySelector('input');
  const listEl = panel.querySelector('.ss-list');
  if(!searchable) panel.querySelector('.ss-search').style.display = 'none';

  const fp = createFloatingPanel(trigger, panel, {
    width: opts.width || (opts.pill ? 240 : 340),
    bindTrigger: false,
    onOpen(){
      trigger.setAttribute('aria-expanded','true');
      searchInput.value = '';
      renderList('');
      if(searchable) setTimeout(()=>searchInput.focus(), 30);
    },
    onClose(){ trigger.setAttribute('aria-expanded','false'); },
  });
  panel.querySelector('.dd-close').addEventListener('click', fp.close);

  // "Hanoi (HAN)" → {label:"Hanoi", code:"HAN"}; anything that doesn't match
  // just renders without the code chip. The length cap is generous enough
  // for slash-separated fare-letter groups like "(Q/N/R/T/E)".
  function parseOption(o){
    const m = /^(.*)\(([A-Za-z0-9/ .\-]{1,14})\)\s*$/.exec(o.textContent.trim());
    return m && m[1].trim() ? {label:m[1].trim(), code:m[2].trim()} : {label:o.textContent.trim(), code:''};
  }
  function realOptions(){
    return [...sel.options].filter(o=>o.value!=='');
  }
  function placeholderText(){
    const ph=[...sel.options].find(o=>o.value==='');
    return ph ? ph.textContent : 'Select…';
  }

  let hlIndex = -1;
  let visible = [];

  function renderList(query){
    const q = query.trim().toLowerCase();
    visible = realOptions().filter(o=>{
      if(!q) return true;
      return o.textContent.toLowerCase().includes(q) || o.value.toLowerCase().includes(q);
    });
    hlIndex = visible.length ? 0 : -1;
    if(!visible.length){
      listEl.innerHTML = `<div class="ss-empty">No matches${q?` for “${escapeHtml(query)}”`:''}.</div>`;
      return;
    }
    listEl.innerHTML = visible.map((o,i)=>{
      const p = parseOption(o);
      const isSel = o.value===sel.value && sel.value!=='';
      return `<button type="button" class="ss-option${isSel?' selected':''}${i===hlIndex?' hl':''}" data-i="${i}" role="option" ${o.disabled?'disabled':''}>
        <span class="ss-opt-main"><span class="ss-opt-label">${escapeHtml(p.label)}</span></span>
        ${p.code?`<span class="ss-opt-code">${escapeHtml(p.code)}</span>`:''}
      </button>`;
    }).join('');
    const selBtn=listEl.querySelector('.ss-option.selected');
    if(selBtn) selBtn.scrollIntoView({block:'center'});
  }

  function choose(i){
    const o = visible[i];
    if(!o || o.disabled) return;
    sel.value = o.value;
    refreshTrigger();
    fp.close();
    sel.dispatchEvent(new Event('change'));
  }

  listEl.addEventListener('click', (e)=>{
    const btn=e.target.closest('.ss-option');
    if(btn) choose(Number(btn.dataset.i));
  });
  searchInput.addEventListener('input', ()=>renderList(searchInput.value));
  searchInput.addEventListener('keydown', (e)=>{
    if(e.key==='ArrowDown' || e.key==='ArrowUp'){
      e.preventDefault();
      if(!visible.length) return;
      hlIndex = (hlIndex + (e.key==='ArrowDown'?1:-1) + visible.length) % visible.length;
      listEl.querySelectorAll('.ss-option').forEach((b,i)=>b.classList.toggle('hl', i===hlIndex));
      const hlBtn=listEl.querySelector('.ss-option.hl');
      if(hlBtn) hlBtn.scrollIntoView({block:'nearest'});
    }else if(e.key==='Enter'){
      e.preventDefault();
      if(hlIndex>=0) choose(hlIndex);
    }
  });

  function refreshTrigger(){
    const cur=[...sel.options].find(o=>o.value===sel.value && o.value!=='');
    if(cur){
      const p = parseOption(cur);
      valueEl.innerHTML = p.code
        ? `<span class="ss-value-label">${escapeHtml(p.label)}</span><span class="ss-value-code">${escapeHtml(p.code)}</span>`
        : escapeHtml(p.label);
      valueEl.classList.remove('placeholder');
    }else{
      valueEl.textContent = placeholderText();
      valueEl.classList.add('placeholder');
    }
    trigger.disabled = sel.disabled;
  }

  trigger.addEventListener('click', (e)=>{ e.stopPropagation(); if(!sel.disabled) fp.toggle(); });

  // Track repopulation + disabled flips done by existing app code.
  const mo = new MutationObserver(()=>{
    refreshTrigger();
    if(fp.isOpen()) renderList(searchInput.value);
  });
  mo.observe(sel, {childList:true, subtree:true, attributes:true, attributeFilter:['disabled']});

  refreshTrigger();
  const api = { refresh: refreshTrigger, close: fp.close, select: sel };
  sel._ss = api;
  return api;
}

// Safe hook for code that writes select.value programmatically (swap button,
// etc.) — MutationObserver can't see .value writes.
function refreshSearchSelect(sel){ if(sel && sel._ss) sel._ss.refresh(); }

// Enhance everything marked <select data-searchable> in one pass.
function enhanceAllSearchableSelects(){
  document.querySelectorAll('select[data-searchable]').forEach(sel=>enhanceSelect(sel));
}

/* ---- custom dropdown date picker ----
   Replaces native <input type=date> with a themed dropdown calendar (month
   nav + day grid) plus dedicated prev/next-day step buttons. The hidden
   #<prefix> input keeps the exact same YYYY-MM-DD .value contract the rest
   of the app relies on (buildPayload, callSearch, the mCalcBtn handler...)
   so nothing else needs to change. */
function createDatePicker(prefix, opts){
  opts = opts || {};
  const wrapper = $(prefix+'Picker');
  const toggle  = $(prefix+'Toggle');
  const text    = $(prefix+'Text');
  const hidden  = $(prefix);
  const panel   = $(prefix+'Panel');
  const title   = $(prefix+'Title');
  const daysEl  = $(prefix+'Days');
  const todayBtn= $(prefix+'Today');

  const jump = document.createElement('div');
  jump.className = 'dpk-jump';
  jump.innerHTML = `
    <select class="dpk-jump-select" aria-label="Month"></select>
    <select class="dpk-jump-select" aria-label="Year"></select>`;
  title.style.display = 'none';
  title.after(jump);
  const monthSel = jump.querySelectorAll('select')[0];
  const yearSel = jump.querySelectorAll('select')[1];

  // The panel is fixed-positioned but lives inside .fields, which can clip
  // it -- move it to <body> and position it manually relative to the toggle.
  document.body.appendChild(panel);

  let viewDate = new Date(); viewDate.setDate(1);
  let selected = null;

  function pad(n){ return String(n).padStart(2,'0'); }
  function fmt(d){ return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
  function sameDay(a,b){ return !!a && !!b && a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate(); }
  function displayStr(d){
    const dows=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${dows[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
  }
  function minDate(){
    if(!opts.min) return null;
    const m = typeof opts.min==='function' ? opts.min() : opts.min;
    return m ? new Date(m.getFullYear(),m.getMonth(),m.getDate()) : null;
  }
  function isBeforeMin(d){ const m=minDate(); return !!m && d < m; }
  function normalizeViewDate(){
    const m = minDate();
    if(m && new Date(viewDate.getFullYear(), viewDate.getMonth()+1, 0) < m){
      viewDate = new Date(m.getFullYear(), m.getMonth(), 1);
    }
  }
  function yearBounds(){
    const m = minDate();
    const base = selected || viewDate || new Date();
    const minYear = m ? m.getFullYear() : base.getFullYear()-100;
    const maxYear = Math.max(base.getFullYear()+10, minYear+10);
    return [minYear, maxYear];
  }
  function renderJump(months){
    const [minYear, maxYear] = yearBounds();
    const selectedYear = String(viewDate.getFullYear());
    if(yearSel.dataset.minYear!==String(minYear) || yearSel.dataset.maxYear!==String(maxYear)){
      let yearHtml = '';
      for(let y=minYear; y<=maxYear; y++) yearHtml += `<option value="${y}">${y}</option>`;
      yearSel.innerHTML = yearHtml;
      yearSel.dataset.minYear = String(minYear);
      yearSel.dataset.maxYear = String(maxYear);
    }
    monthSel.innerHTML = months.map((m,i)=>{
      const monthEnd = new Date(viewDate.getFullYear(), i+1, 0);
      return `<option value="${i}" ${isBeforeMin(monthEnd)?'disabled':''}>${m}</option>`;
    }).join('');
    monthSel.value = String(viewDate.getMonth());
    yearSel.value = selectedYear;
  }

  function render(){
    const months=['January','February','March','April','May','June','July','August','September','October','November','December'];
    normalizeViewDate();
    title.textContent = `${months[viewDate.getMonth()]} ${viewDate.getFullYear()}`;
    renderJump(months);
    const firstOfMonth = new Date(viewDate.getFullYear(), viewDate.getMonth(), 1);
    const startDow = firstOfMonth.getDay();
    const daysInMonth = new Date(viewDate.getFullYear(), viewDate.getMonth()+1, 0).getDate();
    const today = new Date(); today.setHours(0,0,0,0);
    let html='';
    for(let i=0;i<startDow;i++) html += '<span class="dpk-day empty"></span>';
    for(let day=1; day<=daysInMonth; day++){
      const d = new Date(viewDate.getFullYear(), viewDate.getMonth(), day);
      const disabled = isBeforeMin(d);
      const cls=['dpk-day'];
      if(sameDay(d,today)) cls.push('is-today');
      if(selected && sameDay(d,selected)) cls.push('is-selected');
      if(disabled) cls.push('is-disabled');
      html += `<button type="button" class="${cls.join(' ')}" ${disabled?'disabled':''} data-day="${day}">${day}</button>`;
    }
    daysEl.innerHTML = html;
  }
  function reposition(){
    const r = toggle.getBoundingClientRect();
    const panelWidth = 320;
    panel.style.top = `${r.bottom + 8}px`;
    panel.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - panelWidth - 8))}px`;
  }
  function open(){
    scrollTriggerIntoDropdownView(toggle, { bottomRoom: 390, topOffset: 86 });
    reposition();
    panel.classList.add('open');
    render();
    requestAnimationFrame(reposition);
  }
  function close(){ panel.classList.remove('open'); }
  function isOpen(){ return panel.classList.contains('open'); }

  function setValue(d, { silent }={}){
    selected = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    viewDate = new Date(selected.getFullYear(), selected.getMonth(), 1);
    hidden.value = fmt(selected);
    text.textContent = displayStr(selected);
    if(isOpen()) render();
    if(!silent){ hidden.dispatchEvent(new Event('change')); if(opts.onChange) opts.onChange(selected); }
  }

  toggle.addEventListener('click', (e)=>{ e.stopPropagation(); isOpen() ? close() : open(); });
  daysEl.addEventListener('click', (e)=>{
    const btn = e.target.closest('.dpk-day'); if(!btn || btn.disabled || !btn.dataset.day) return;
    setValue(new Date(viewDate.getFullYear(), viewDate.getMonth(), Number(btn.dataset.day)));
    close();
  });
  panel.querySelectorAll('[data-dpk-nav]').forEach(b=>{
    b.addEventListener('click', (e)=>{
      e.stopPropagation();
      viewDate = new Date(viewDate.getFullYear(), viewDate.getMonth()+Number(b.dataset.dpkNav), 1);
      render();
    });
  });
  monthSel.addEventListener('change', ()=>{
    viewDate = new Date(viewDate.getFullYear(), Number(monthSel.value), 1);
    render();
  });
  yearSel.addEventListener('change', ()=>{
    viewDate = new Date(Number(yearSel.value), viewDate.getMonth(), 1);
    normalizeViewDate();
    render();
  });
  todayBtn.addEventListener('click', (e)=>{
    e.stopPropagation();
    const t = new Date(); t.setHours(0,0,0,0);
    if(!isBeforeMin(t)) setValue(t);
    close();
  });
  wrapper.querySelectorAll('[data-dpk-step]').forEach(b=>{
    b.addEventListener('click', ()=>{
      const base = selected || new Date();
      const next = new Date(base.getFullYear(), base.getMonth(), base.getDate()+Number(b.dataset.dpkStep));
      if(isBeforeMin(next)) return;
      setValue(next);
    });
  });
  document.addEventListener('click', (e)=>{ if(isOpen() && !panel.contains(e.target) && !wrapper.contains(e.target)) close(); });
  document.addEventListener('keydown', (e)=>{ if(e.key==='Escape' && isOpen()) close(); });
  window.addEventListener('scroll', ()=>{ if(isOpen()) reposition(); }, true);
  window.addEventListener('resize', ()=>{ if(isOpen()) reposition(); });

  return { setValue, getValue: ()=>hidden.value };
}
