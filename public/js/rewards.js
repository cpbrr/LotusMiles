/* ==========================================================================
   rewards.js — SkyTeam award-seat search (by airline / by airport), the
   airlines filter dropdown, and the carrier priority list.
   ========================================================================== */

let airlineMap = {};
let allAirlinesList = [];
let routesCache = null;

function setStatus(msg, type){ const el=$('status'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }

/* ---- airline list ---- */
async function loadAirlines(){
  try{
    const r=await fetch('/api/airlines'); const j=await r.json();
    allAirlinesList=j.data||[];
    allAirlinesList.forEach(a=>{airlineMap[a.iataCode]=a;});
  }catch(e){ allAirlinesList=[]; }
}
function populateAirlineSelectMaster(){
  const sel=$('airline');
  if(!allAirlinesList.length){ sel.innerHTML='<option value="">Failed to load airlines</option>'; sel.disabled=true; refreshSearchSelect(sel); return; }
  sel.innerHTML='<option value="">Select airline…</option>';
  allAirlinesList.forEach(a=>{
    const opt=document.createElement('option');
    opt.value=a.iataCode; opt.textContent=`${a.airlineName.trim()} (${a.iataCode})`;
    sel.appendChild(opt);
  });
  sel.disabled=false;
  refreshSearchSelect(sel);
}
function airlineLabel(iata){ const a=airlineMap[iata]; return a?`${a.airlineName.trim()} (${iata})`:iata; }
function airlineName(iata){ const a=airlineMap[iata]; return a?a.airlineName.trim():iata; }
function escapeRegExp(s){ return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function airportLabel(a){
  const code = String((a && a.code) || '').trim().toUpperCase();
  const label = String((a && (a.displayName || a.label || a.cityName)) || code).trim();
  if(!code || !label || label.toUpperCase()===code) return label || code;
  if(new RegExp(`\\(${escapeRegExp(code)}\\)\\s*$`, 'i').test(label)) return label;
  return `${label} (${code})`;
}

function fillSelect(selectId, airports, placeholder){
  const sel=$(selectId);
  sel.innerHTML=`<option value="">${placeholder}</option>`;
  airports.forEach(a=>{
    const opt=document.createElement('option');
    opt.value=a.code; opt.textContent=a.label; sel.appendChild(opt);
  });
  refreshSearchSelect(sel);
}
function setSelectValue(selectId, code){
  const sel=$(selectId);
  if([...sel.options].some(o=>o.value===code)){ sel.value=code; refreshSearchSelect(sel); return true; }
  return false;
}

/* ---- route cache ---- */
async function loadRoutesCache(){
  try{ const r=await fetch('/api/routes-cache'); routesCache=await r.json(); }
  catch(e){ routesCache={syncedAt:null,airlines:{},lastFailures:[]}; }
  refreshCacheStatusUI();
}
function setCacheWarning(msg){ $('cacheWarnings').textContent=msg||''; }
function refreshCacheStatusUI(){
  refreshAirlineFilter();
  refreshPriorityCodes();
  if(!routesCache||!routesCache.syncedAt){
    $('cacheStatus').textContent='No route data bundled with this deployment yet.';
  }else{
    const n=Object.keys(routesCache.airlines||{}).length;
    $('cacheStatus').textContent=`Route data last synced ${routesCache.syncedAt} · ${n} airline(s) · refreshed every other week.`;
  }
  const mode=searchMode();
  if(mode==='airline'){
    const iata=$('airline').value;
    if(iata&&(!routesCache||!routesCache.airlines||!routesCache.airlines[iata])){
      setCacheWarning(`No route data for ${airlineLabel(iata)} yet — it will appear after the next scheduled data sync.`); return;
    }
  }else if(!routesCache||!routesCache.airlines||!Object.keys(routesCache.airlines).length){
    setCacheWarning('Route data is empty — By airport mode will work again after the next scheduled data sync.'); return;
  }
  if(routesCache&&routesCache.lastFailures&&routesCache.lastFailures.length){
    setCacheWarning(`Last sync had failures: ${routesCache.lastFailures.map(f=>`${f.airlineName} (${f.iataCode}): ${f.error}`).join(' · ')}`);
  }else setCacheWarning('');
}
function airlineOriginsMap(iata){ return (routesCache&&routesCache.airlines&&routesCache.airlines[iata]&&routesCache.airlines[iata].origins)||{}; }
function allCachedAirlineCodes(){ return Object.keys((routesCache&&routesCache.airlines)||{}); }
function unionOrigins(){ const map={}; allCachedAirlineCodes().forEach(iata=>{ Object.values(airlineOriginsMap(iata)).forEach(a=>{if(!map[a.code])map[a.code]=a;}); }); return map; }
function unionDestinationsFromOrigin(originCode){ const map={}; allCachedAirlineCodes().forEach(iata=>{ const o=airlineOriginsMap(iata)[originCode]; if(!o)return; (o.destinations||[]).forEach(d=>{if(!map[d.code])map[d.code]=d;}); }); return map; }
function toOptionList(map){ return Object.values(map).map(a=>({code:a.code,label:airportLabel(a)})).sort((x,y)=>x.label.localeCompare(y.label)); }

/* ==========================================================================
   Carrier priority
   Persisted, user-ordered list of airline codes: index 0 = most preferred.
   Affects (a) the order candidate paths are fetched and rendered in the
   by-airport search, and (b) a small "Priority #n" chip on each result so
   it's obvious why the list is ordered the way it is. Airlines never break
   or hide because of priority — it's purely an ordering preference.
   ========================================================================== */
const PRIORITY_STORAGE_KEY = 'lmh-carrier-priority';
const PRIORITY_ENABLED_KEY = 'lmh-carrier-priority-enabled';
let carrierPriority = [];
let priorityEnabled = false;

// Default ranking: Vietnam Airlines first, then carriers by how close their
// home base is to Vietnam (XiamenAir/China Airlines/Garuda before the Middle
// East, then Europe, with the Americas last). Codes not listed here (new
// cache entries) append after, alphabetically.
const DEFAULT_CARRIER_ORDER = ['VN','MF','CI','GA','ME','RO','SK','AF','KL','VS','UX','AR'];
function defaultCarrierRank(code){
  const i = DEFAULT_CARRIER_ORDER.indexOf(code);
  return i===-1 ? DEFAULT_CARRIER_ORDER.length : i;
}
function sortByDefaultOrder(codes){
  return codes.slice().sort((a,b)=>
    (defaultCarrierRank(a)-defaultCarrierRank(b)) || airlineName(a).localeCompare(airlineName(b)));
}

function loadCarrierPriority(){
  try{
    const raw = localStorage.getItem(PRIORITY_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : null;
    carrierPriority = Array.isArray(arr) ? arr.filter(c=>typeof c==='string') : [];
    // Ordering is opt-in: only enabled when the user explicitly switched it
    // on before (the default order still decides fetch order when off).
    priorityEnabled = localStorage.getItem(PRIORITY_ENABLED_KEY) === '1';
  }catch(e){ carrierPriority = []; priorityEnabled = false; }
  updatePriorityBtnState();
}
function saveCarrierPriority(){
  try{
    localStorage.setItem(PRIORITY_STORAGE_KEY, JSON.stringify(carrierPriority));
    localStorage.setItem(PRIORITY_ENABLED_KEY, priorityEnabled ? '1' : '0');
  }catch(e){}
}
function updatePriorityBtnState(){
  const btn=$('priorityBtn');
  if(btn) btn.classList.toggle('active', priorityEnabled);
}
// Keep the priority list in sync with whatever airlines are actually cached:
// new codes slot in per the default distance-to-Vietnam ranking, stale codes
// drop out. A user with no saved custom order gets the full default ranking.
function refreshPriorityCodes(){
  const cached = allCachedAirlineCodes();
  const cachedSet = new Set(cached);
  const kept = carrierPriority.filter(c=>cachedSet.has(c));
  const missing = sortByDefaultOrder(cached.filter(c=>!kept.includes(c)));
  const next = kept.concat(missing);
  if(JSON.stringify(next)!==JSON.stringify(carrierPriority)){
    carrierPriority = next;
    saveCarrierPriority();
  }
  if(priorityPanelApi && priorityPanelApi.isOpen()) renderPriorityList();
}
function priorityRank(iata){
  const i = carrierPriority.indexOf(iata);
  return i===-1 ? carrierPriority.length : i;
}
// A path's priority = the priority of its *worst* airline: an itinerary is
// only as attractive as the least-preferred carrier you'd have to fly on it.
// With the toggle off (the default), the built-in distance-to-Vietnam order
// still applies — Vietnam Airlines itineraries first, Americas-based
// carriers last; the toggle only switches to the user's custom ranking
// (and shows the "Priority #n" chips).
function pathPriorityRank(path){
  if(!priorityEnabled) return Math.max(...path.map(e=>defaultCarrierRank(e.iata)));
  return Math.max(...path.map(e=>priorityRank(e.iata)));
}

let priorityPanelApi = null;
function renderPriorityList(){
  const listEl = priorityPanelApi.panel.querySelector('.pri-list');
  priorityPanelApi.panel.querySelector('.pri-toggle-row input').checked = priorityEnabled;
  if(!carrierPriority.length){
    listEl.innerHTML = '<div class="ss-empty">No cached airlines yet — sync route data first.</div>';
    return;
  }
  listEl.innerHTML = carrierPriority.map((code,i)=>`
    <div class="pri-row" data-code="${code}" draggable="true">
      <span class="pri-grip" title="Drag to reorder">⠿</span>
      <span class="pri-rank">${i+1}</span>
      <span class="pri-name">${escapeHtml(airlineLabel(code))}</span>
      <button type="button" class="pri-move" data-dir="-1" ${i===0?'disabled':''} title="Move up">▲</button>
      <button type="button" class="pri-move" data-dir="1" ${i===carrierPriority.length-1?'disabled':''} title="Move down">▼</button>
    </div>`).join('');
}
function priorityChanged(){
  saveCarrierPriority();
  renderPriorityList();
  updatePriorityBtnState();
  // Priority is display-order only, so re-sort already-fetched results
  // live instead of marking them stale.
  if(lastAirportSearch) renderAirportSearchResults();
}
function initPriorityPanel(){
  const panel = document.createElement('div');
  panel.className = 'dd-panel pri-panel';
  panel.innerHTML = `
    <div class="dd-head"><div class="dd-title">Carrier priority</div>
      <button type="button" class="dd-close" aria-label="Close">×</button></div>
    <div class="pri-toggle-row">
      <span>Order results by priority</span>
      <label class="switch"><input type="checkbox"><span class="track"></span></label>
    </div>
    <p class="pri-desc" style="padding-top:8px;">Drag rows (or use the arrows) to rank carriers from most to least preferred. Itineraries using your top carriers appear first — nothing is hidden.</p>
    <div class="pri-list"></div>
    <button type="button" class="btn pri-reset">Reset to default order</button>`;
  priorityPanelApi = createFloatingPanel($('priorityBtn'), panel, {
    width: 340,
    onOpen(){ renderPriorityList(); },
  });
  panel.querySelector('.dd-close').addEventListener('click', priorityPanelApi.close);

  panel.querySelector('.pri-toggle-row input').addEventListener('change', (e)=>{
    priorityEnabled = e.target.checked;
    priorityChanged();
  });

  const listEl = panel.querySelector('.pri-list');
  listEl.addEventListener('click', (e)=>{
    const btn = e.target.closest('.pri-move');
    if(!btn || btn.disabled) return;
    const row = btn.closest('.pri-row');
    const code = row.dataset.code;
    const i = carrierPriority.indexOf(code);
    const j = i + Number(btn.dataset.dir);
    if(i<0 || j<0 || j>=carrierPriority.length) return;
    [carrierPriority[i], carrierPriority[j]] = [carrierPriority[j], carrierPriority[i]];
    priorityChanged();
  });

  // Drag to reorder: rows are moved in the DOM while dragging (standard
  // insertBefore trick), and the new order is committed from the DOM on
  // dragend. Arrow buttons remain as a keyboard/precision fallback.
  let draggingRow = null;
  listEl.addEventListener('dragstart', (e)=>{
    const row = e.target.closest('.pri-row');
    if(!row) return;
    draggingRow = row;
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try{ e.dataTransfer.setData('text/plain', row.dataset.code); }catch(err){}
  });
  listEl.addEventListener('dragover', (e)=>{
    if(!draggingRow) return;
    e.preventDefault();
    const over = e.target.closest('.pri-row');
    if(!over || over===draggingRow) return;
    const rect = over.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height/2;
    listEl.insertBefore(draggingRow, before ? over : over.nextSibling);
  });
  listEl.addEventListener('drop', (e)=>{ e.preventDefault(); });
  listEl.addEventListener('dragend', ()=>{
    if(!draggingRow) return;
    draggingRow.classList.remove('dragging');
    draggingRow = null;
    carrierPriority = [...listEl.querySelectorAll('.pri-row')].map(r=>r.dataset.code);
    priorityChanged();
  });

  panel.querySelector('.pri-reset').addEventListener('click', ()=>{
    carrierPriority = sortByDefaultOrder(allCachedAirlineCodes());
    priorityChanged();
  });
}

/* ==========================================================================
   Airlines filter dropdown (by-airport mode)
   Google-Flights-style: a "Select all airlines" master switch, a checkbox
   per airline, and an "Only" shortcut that appears on row hover. State is
   kept here (a Set of UNCHECKED codes) rather than in the DOM, so cache
   reloads / re-renders never silently reset the user's choices.
   ========================================================================== */
const airlineFilterUnchecked = new Set();
let airlineFilterPanelApi = null;

function getSelectedAirlineFilter(){
  const codes = allCachedAirlineCodes();
  if(!codes.length) return null; // nothing cached => no filter
  return codes.filter(c=>!airlineFilterUnchecked.has(c));
}
function airlineFilterSummary(){
  const codes = allCachedAirlineCodes();
  const selected = codes.filter(c=>!airlineFilterUnchecked.has(c));
  const badge = $('airlineFilterCount');
  if(!codes.length || selected.length===codes.length){
    badge.style.display='none';
    $('airlineFilterBtn').classList.remove('active');
  }else{
    badge.style.display='';
    badge.textContent = `${selected.length}/${codes.length}`;
    $('airlineFilterBtn').classList.add('active');
  }
}
function airlineFilterChanged(){
  airlineFilterSummary();
  markResultsStale();
  if(searchMode()==='airport'){
    const origin=$('origin').value, dest=$('destination').value;
    if(origin&&dest) updateRouteAirlinesPreview(origin,dest);
  }
}
function renderAirlineFilterList(){
  const panel = airlineFilterPanelApi.panel;
  const listEl = panel.querySelector('.alf-list');
  const codes = allCachedAirlineCodes().slice()
    .sort((a,b)=>airlineName(a).localeCompare(airlineName(b)));
  // Drop stale codes from the unchecked set so a re-synced cache can't leave
  // ghosts behind.
  [...airlineFilterUnchecked].forEach(c=>{ if(!codes.includes(c)) airlineFilterUnchecked.delete(c); });

  panel.querySelector('.alf-selectall input').checked = airlineFilterUnchecked.size===0;
  if(!codes.length){
    listEl.innerHTML = '<div class="ss-empty">No cached airlines — sync route data first.</div>';
    return;
  }
  listEl.innerHTML = codes.map(code=>`
    <label class="alf-row" data-code="${code}">
      <input type="checkbox" ${airlineFilterUnchecked.has(code)?'':'checked'}>
      <span class="alf-name">${escapeHtml(airlineName(code))} <span class="muted">(${code})</span></span>
      <button type="button" class="alf-only">Only</button>
    </label>`).join('');
}
// Keeps the button summary current and, if the panel is open, re-renders it.
function refreshAirlineFilter(){
  airlineFilterSummary();
  if(airlineFilterPanelApi && airlineFilterPanelApi.isOpen()) renderAirlineFilterList();
}
function initAirlineFilterPanel(){
  const panel = document.createElement('div');
  panel.className = 'dd-panel alf-panel';
  panel.innerHTML = `
    <div class="dd-head"><div class="dd-title">Airlines</div>
      <button type="button" class="dd-close" aria-label="Close">×</button></div>
    <div class="alf-selectall">
      <span>Select all airlines</span>
      <label class="switch"><input type="checkbox" checked><span class="track"></span></label>
    </div>
    <div class="alf-list"></div>
    <div class="alf-foot"><button type="button" class="alf-clear">Clear</button></div>`;
  airlineFilterPanelApi = createFloatingPanel($('airlineFilterBtn'), panel, {
    width: 330,
    onOpen(){ renderAirlineFilterList(); },
  });
  panel.querySelector('.dd-close').addEventListener('click', airlineFilterPanelApi.close);

  panel.querySelector('.alf-selectall input').addEventListener('change', (e)=>{
    airlineFilterUnchecked.clear();
    if(!e.target.checked) allCachedAirlineCodes().forEach(c=>airlineFilterUnchecked.add(c));
    renderAirlineFilterList();
    airlineFilterChanged();
  });
  panel.querySelector('.alf-list').addEventListener('click', (e)=>{
    const row = e.target.closest('.alf-row');
    if(!row) return;
    const code = row.dataset.code;
    if(e.target.closest('.alf-only')){
      e.preventDefault();
      airlineFilterUnchecked.clear();
      allCachedAirlineCodes().forEach(c=>{ if(c!==code) airlineFilterUnchecked.add(c); });
      renderAirlineFilterList();
      airlineFilterChanged();
      return;
    }
    if(e.target.matches('input[type=checkbox]')){
      if(e.target.checked) airlineFilterUnchecked.delete(code);
      else airlineFilterUnchecked.add(code);
      panel.querySelector('.alf-selectall input').checked = airlineFilterUnchecked.size===0;
      airlineFilterChanged();
    }
  });
  // "Clear" mirrors the Google Flights footer action: back to everything on.
  panel.querySelector('.alf-clear').addEventListener('click', ()=>{
    airlineFilterUnchecked.clear();
    renderAirlineFilterList();
    airlineFilterChanged();
  });
}

/* ---- route graph ---- */
// HARD_STOP_CAP is an absolute ceiling on how many stops "by airport" search
// will ever consider: an N-stop itinerary means N+1 live search calls (with a
// throttling delay between each), so this keeps a single search from
// ballooning into a dozen+ calls on a well-connected network.
const HARD_STOP_CAP=3, MAX_STOP_CANDIDATES=8;

function outgoingEdges(code){
  const edges=[];
  const allowed=getSelectedAirlineFilter();
  allCachedAirlineCodes().forEach(iata=>{
    if(allowed && !allowed.includes(iata)) return;
    const origin=airlineOriginsMap(iata)[code]; if(!origin)return;
    (origin.destinations||[]).forEach(d=>edges.push({iata,from:code,to:d.code,toAirport:d}));
  });
  return edges;
}

// Every simple path (no repeated airport) from origin to destination using
// at most maxStops intermediate stops (maxStops=0 -> direct only), capped at
// maxCandidates total paths (depth-first, so these are "some" valid paths
// found first, not necessarily the shortest or cheapest).
function findPathsUpToStops(origin, destination, maxStops, maxCandidates){
  const results=[];
  function dfs(current, path, visited){
    if(results.length>=maxCandidates) return;
    if(path.length>0 && current===destination){ results.push(path.slice()); return; }
    if(path.length>=maxStops+1) return;
    for(const e of outgoingEdges(current)){
      if(results.length>=maxCandidates) return;
      if(visited.has(e.to)) continue;
      visited.add(e.to);
      path.push(e);
      dfs(e.to, path, visited);
      path.pop();
      visited.delete(e.to);
    }
  }
  dfs(origin, [], new Set([origin]));
  return results;
}

// Shortest number of stops (edges-1) reachable from origin to destination
// across the whole cached graph, capped at hardCap; null if unreachable
// within that cap. Used to grey out "Max stops" choices that could never
// return anything for the currently selected route.
function minStopsBetween(origin, destination, hardCap){
  if(origin===destination) return 0;
  let frontier=new Set([origin]);
  const visited=new Set([origin]);
  for(let edges=1; edges<=hardCap+1; edges++){
    const next=new Set();
    for(const a of frontier){
      for(const e of outgoingEdges(a)){
        if(e.to===destination) return edges-1;
        if(!visited.has(e.to)){ visited.add(e.to); next.add(e.to); }
      }
    }
    frontier=next;
    if(!frontier.size) break;
  }
  return null;
}

function getSelectedMaxStops(){
  const v=Number($('maxStops').value);
  return Number.isFinite(v) ? v : 0;
}

// Repopulates the "Max stops" dropdown for the currently selected
// origin/destination: options always run 0..HARD_STOP_CAP, but anything
// below the graph's actual shortest path is disabled since it can never
// return a result, and the shortest feasible value is selected by default.
function refreshMaxStopsOptions(origin, destination){
  const sel=$('maxStops');
  const min=(origin&&destination)?minStopsBetween(origin,destination,HARD_STOP_CAP):0;
  const selectValue = min==null ? 0 : min;
  sel.innerHTML='';
  for(let s=0; s<=HARD_STOP_CAP; s++){
    const opt=document.createElement('option');
    opt.value=String(s);
    opt.textContent = s===0 ? 'Direct only' : `Up to ${s} stop${s>1?'s':''}`;
    if(min!=null && s<min) opt.disabled=true;
    sel.appendChild(opt);
  }
  sel.value=String(selectValue);
  refreshLayoverFieldVisibility();
}

/* ---- airline-first / airport-first population ---- */
function populateAirlineFirstOrigin(iata){
  const list=toOptionList(airlineOriginsMap(iata));
  if(!list.length){ $('origin').innerHTML='<option value="">No cached routes — sync first</option>'; $('origin').disabled=true; }
  else{ fillSelect('origin',list,'Select origin…'); $('origin').disabled=false; }
  $('destination').innerHTML='<option value="">Select origin first</option>'; $('destination').disabled=true;
  refreshCacheStatusUI();
}
function populateAirlineFirstDestination(iata, originCode){
  const origin=airlineOriginsMap(iata)[originCode];
  const list=toOptionList(Object.fromEntries(((origin&&origin.destinations)||[]).map(d=>[d.code,d])));
  fillSelect('destination',list,list.length?'Select destination…':'No destinations cached');
  $('destination').disabled=!list.length;
}
function populateAirportFirstOrigin(){
  const list=toOptionList(unionOrigins());
  if(!list.length){ $('origin').innerHTML='<option value="">No cached airports — sync first</option>'; $('origin').disabled=true; }
  else{ fillSelect('origin',list,'Select origin…'); $('origin').disabled=false; }
  $('destination').innerHTML='<option value="">Select origin first</option>'; $('destination').disabled=true;
}
function populateAirportFirstDestination(originCode){
  const list=toOptionList(unionDestinationsFromOrigin(originCode));
  fillSelect('destination',list,list.length?'Select destination…':'No destinations found');
  $('destination').disabled=!list.length; $('routeAirlinesInfo').textContent='';
}

/* ---- connecting-leg helpers: multi-day search + layover filtering ---- */
// A "flight option" here is one entry of seg.flightList from the search
// response -- itself possibly a multi-hop routing, so its overall departure/
// arrival are the first/last hop's times, not the object's own top-level
// dates (there isn't one).
function extractFlightOptions(json){
  const segments=(json&&json.data&&json.data.itneary)||[];
  const opts=[];
  segments.forEach(seg=>{
    if(seg.isNoSeatAvailable) return;
    (seg.flightList||[]).forEach(o=>opts.push(o));
  });
  return opts;
}
function optionDepartureTime(opt){ const l=opt.flightList||[]; return l.length?parseApiTime(l[0].departureDate):null; }
function optionArrivalTime(opt){ const l=opt.flightList||[]; return l.length?parseApiTime(l[l.length-1].arrivalDate):null; }
// An overnight connection is defined simply as "the calendar date changes
// between landing and the next departure" -- duration alone isn't a
// reliable signal (a long daytime layover isn't overnight; a short one that
// straddles midnight is), and this matches what a traveler actually cares
// about (needing a hotel / spending the night at the airport).
function isOvernightLayover(arrDate, depDate){
  return arrDate.getFullYear()!==depDate.getFullYear() || arrDate.getMonth()!==depDate.getMonth() || arrDate.getDate()!==depDate.getDate();
}
// Finds the soonest next-leg option this specific option can actually
// connect to within the layover window, for display purposes.
function bestLayoverToNextLeg(opt, nextLegOpts, minLayoverMinutes, maxLayoverMinutes){
  const arr=optionArrivalTime(opt);
  if(!arr) return null;
  let best=null;
  (nextLegOpts||[]).forEach(nextOpt=>{
    const dep=optionDepartureTime(nextOpt);
    if(!dep) return;
    const mins=(dep-arr)/60000;
    if(mins<minLayoverMinutes || mins>maxLayoverMinutes) return;
    if(!best || mins<best.mins) best={mins, dep};
  });
  return best;
}
// Internal layover (between a combined option's own hops) is a pure waste of
// time when two options land at the same place -- an option with a shorter
// internal layover gets you there just as reliably but faster overall.
function totalInternalLayoverMinutes(opt){
  const legs=opt.flightList||[];
  let total=0;
  for(let i=0;i<legs.length-1;i++){
    const arr=parseApiTime(legs[i].arrivalDate), dep=parseApiTime(legs[i+1].departureDate);
    if(arr&&dep) total+=(dep-arr)/60000;
  }
  return total;
}
// Ranks an option by (fewest hops, lowest internal layover, shortest total
// travel time) so comparing two options always prefers: a nonstop over any
// connection, then the one that wastes the least time at the connecting
// airport, then the overall-fastest as a final tie-break.
function optionEfficiencyKey(opt){
  const legs=opt.flightList||[];
  const dep=optionDepartureTime(opt), arr=optionArrivalTime(opt);
  const totalMinutes=(dep&&arr)?(arr-dep)/60000:Infinity;
  return [legs.length, totalInternalLayoverMinutes(opt), totalMinutes];
}
function findMostEfficientOption(opts){
  if(opts.length<2) return null; // nothing to distinguish with only one choice
  return opts.reduce((best,o)=>{
    const a=optionEfficiencyKey(o), b=optionEfficiencyKey(best);
    for(let i=0;i<a.length;i++){ if(a[i]!==b[i]) return a[i]<b[i] ? o : best; }
    return best;
  });
}
// connectInfo (optional): { nextLegOpts, nextLegFailed, minLayoverMinutes,
// maxLayoverMinutes, airportLabel } -- when given, each rendered option gets
// a layover badge *inside its own card* so it's unambiguous which flight it
// follows and which flight it leads into, flagged red if the connection
// spans an overnight stay.
// "Most efficient only" is a live display filter: it's read fresh on every
// render and never requires a new search.
function getEfficientOnly(){ return $('efficientOnly').checked; }
function renderFlightOptionsHtml(opts, iata, emptyMessage, connectInfo){
  if(!opts.length) return `<div class="empty-row">${emptyMessage||'No award seats found for this route / date.'}</div>`;
  const mostEfficient=findMostEfficientOption(opts);
  const toRender = (getEfficientOnly() && mostEfficient) ? [mostEfficient] : opts;
  return toRender.map(o=>{
    let footer='';
    if(connectInfo && connectInfo.nextLegOpts && !connectInfo.nextLegFailed){
      const best=bestLayoverToNextLeg(o, connectInfo.nextLegOpts, connectInfo.minLayoverMinutes, connectInfo.maxLayoverMinutes);
      if(best){
        const overnight=isOvernightLayover(optionArrivalTime(o), best.dep);
        footer = `<div class="connect-layover${overnight?' overnight':''}">`
          + `${overnight?'Overnight — ':''}${durationStr(best.mins)} layover before next flight${connectInfo.airportLabel?` · ${connectInfo.airportLabel}`:''}`
          + `</div>`;
      }
    }
    return renderOptionCard(o, iata, footer, o===mostEfficient);
  }).join('');
}

// A connecting flight can't be searched by the "obvious" date if it departs
// on the calendar day *after* the one you searched for (e.g. red-eye
// connections) -- the VNA API only ever returns flights for the exact date
// you ask it for. So every leg after the first is queried across a rolling
// window of CONNECTING_LEG_SEARCH_DAYS consecutive days starting at the
// originally selected date, and the results are pooled together. Leg 1
// itself always stays pinned to exactly the date the user picked.
const CONNECTING_LEG_SEARCH_DAYS=2;

function getSelectedMinLayoverMinutes(){
  const v=Number($('minLayover').value);
  return Number.isFinite(v) ? v : 120;
}
function getSelectedMaxLayoverMinutes(){
  const v=Number($('maxLayover').value);
  return Number.isFinite(v) ? v : 24*60;
}
function refreshLayoverFieldVisibility(){
  const show = getSelectedMaxStops()>=1 ? '' : 'none';
  $('minLayoverField').style.display = show;
  $('maxLayoverField').style.display = show;
}

// Caches successful (edge, date) fetches for the lifetime of the tab. This
// is what makes "sign in again" after a mid-search 401 cheap instead of a
// full restart: re-running the same by-airport search reuses every call
// that already succeeded and only re-fetches the ones that hadn't happened
// yet (or that failed) when the token expired. Failures are never cached so
// a retry after re-login actually hits the network again.
const searchCallCache = new Map();
function searchCallKey(edge, dateStr){ return `${edge.iata}|${edge.from}|${edge.to}|${dateStr}`; }

// Throttling only matters between real network calls, so it's applied here
// (immediately before an actual cache-miss fetch) rather than unconditionally
// between loop iterations -- a resumed search that's mostly cache hits isn't
// artificially slowed down by 400ms waits it no longer needs.
let searchThrottleArmed = false;

async function fetchLegOptions(edge, dateStr, signal){
  const key = searchCallKey(edge, dateStr);
  const cached = searchCallCache.get(key);
  if(cached) return cached;
  if(searchThrottleArmed) await sleep(400, signal);
  searchThrottleArmed = true;
  const res=await callSearch(edge.iata, edge.from, edge.to, dateStr, signal);
  const result = { res, opts: res.ok ? extractFlightOptions(res.json) : [] };
  if(res.ok) searchCallCache.set(key, result);
  return result;
}

function updateRouteAirlinesPreview(o,d){
  const maxStops=getSelectedMaxStops();
  const paths=findPathsUpToStops(o,d,maxStops,MAX_STOP_CANDIDATES);
  if(!paths.length){ $('routeAirlinesInfo').textContent=`No cached airline route within ${maxStops} stop${maxStops===1?'':'s'}.`; return; }
  const direct=paths.filter(p=>p.length===1)
    .sort((a,b)=>pathPriorityRank(a)-pathPriorityRank(b));
  const withStops=paths.filter(p=>p.length>1);
  const bits=[];
  if(direct.length) bits.push(`Direct: ${direct.map(p=>airlineLabel(p[0].iata)).join(', ')}`);
  if(withStops.length) bits.push(`${withStops.length} possible connection(s) up to ${maxStops} stop${maxStops===1?'':'s'}`);
  $('routeAirlinesInfo').textContent=bits.join(' · ');
}

/* ---- search button freshness ---- */
// The search button reflects whether the results on screen still match the
// current filter/field state: markResultsFresh() disables it right after a
// search completes cleanly, and markResultsStale() re-enables it the moment
// something changes that a new search would actually need to pick up.
// Purely-display filters (min/max layover, show all routes, most efficient
// only, carrier priority) deliberately do NOT call this: they re-render live
// from the last fetched data with no new network calls needed.
function markResultsStale(){
  const btn=$('searchBtn');
  btn.disabled=false;
  btn.classList.add('search-stale');
}
function markResultsFresh(){
  const btn=$('searchBtn');
  btn.disabled=true;
  btn.classList.remove('search-stale');
}
function resetSearchButtonState(){
  const btn=$('searchBtn');
  btn.disabled=false;
  btn.classList.remove('search-stale');
}

/* ---- mode toggle ----
   Four sub-sections share the Redeem Miles page: the upgrade and baggage
   calculators (implemented in extras.js), and the two reward-flight search
   modes. 'airport' is currently hidden in the markup pending more polish —
   all its code stays live behind the hidden button. */
let _mode='airline';
function searchMode(){ return _mode; }

// Default route everywhere: Vietnam Airlines, Hanoi -> Ho Chi Minh City.
// Only fills empty fields, so it never overrides a user's own picks (or a
// carried-over route) when applyMode re-runs.
function applyFlightDefaults(){
  if(searchMode()!=='airline' || $('airline').value) return;
  if(!setSelectValue('airline','VN')) return;
  populateAirlineFirstOrigin('VN');
  if(setSelectValue('origin','HAN')){
    populateAirlineFirstDestination('VN','HAN');
    setSelectValue('destination','SGN');
  }
}

function applyMode(){
  const mode=searchMode();
  const isFlights = mode==='airline' || mode==='airport';
  $('areaFlights').style.display = isFlights ? '' : 'none';
  $('areaUpgrade').style.display = mode==='upgrade' ? '' : 'none';
  $('areaBaggage').style.display = mode==='baggage' ? '' : 'none';
  if(mode==='upgrade'){
    if(!upgradeInitDone) initUpgradeTab();
    applyRouteContextToUpgrade();
    return;
  }
  if(mode==='baggage'){
    if(!baggageInitDone) initBaggageTab();
    applyRouteContextToBaggage();
    return;
  }
  resetSearchButtonState();
  $('routeAirlinesInfo').textContent='';
  $('airportOptions').style.display = mode==='airport' ? '' : 'none';
  if(mode==='airline'){
    $('airlineField').style.display='';
    populateAirlineSelectMaster();
    $('modeHint').textContent='Pick the airline first, then its origin and destination airports. Search shows the estimated cost first — finding live reward seats requires signing in.';
    $('origin').innerHTML='<option value="">Select airline first</option>'; $('origin').disabled=true;
    $('destination').innerHTML='<option value="">Select airline first</option>'; $('destination').disabled=true;
    applyFlightDefaults();
  }else{
    $('airlineField').style.display='none';
    $('modeHint').textContent='Pick any origin and destination — every cached airline flying it, up to the selected stop limit, is checked.';
    populateAirportFirstOrigin();
    refreshMaxStopsOptions(null,null);
  }
  refreshCacheStatusUI();
  refreshEstimateOffer();
}
document.querySelectorAll('#modeSeg button').forEach(b=>{
  b.addEventListener('click', ()=>{
    _mode=b.dataset.mode;
    document.querySelectorAll('#modeSeg button').forEach(x=>x.classList.toggle('active',x===b));
    applyMode();
  });
});

// Called by showTab('rewards') so a route searched before leaving the page
// still carries into whichever calculator sub-section is active on return.
function onRewardsTabShown(){
  if(searchMode()==='upgrade' && upgradeInitDone) applyRouteContextToUpgrade();
  if(searchMode()==='baggage' && baggageInitDone) applyRouteContextToBaggage();
}

$('airline').addEventListener('change', e=>{
  if(searchMode()!=='airline')return;
  markResultsStale();
  const iata=e.target.value;
  if(!iata){ $('origin').innerHTML='<option value="">Select airline first</option>'; $('origin').disabled=true; $('destination').innerHTML='<option value="">Select airline first</option>'; $('destination').disabled=true; refreshCacheStatusUI(); refreshEstimateOffer(); return; }
  populateAirlineFirstOrigin(iata);
  refreshEstimateOffer();
});
$('origin').addEventListener('change', e=>{
  markResultsStale();
  const origin=e.target.value;
  if(searchMode()==='airline'){
    const iata=$('airline').value;
    if(!origin){ $('destination').innerHTML='<option value="">Select origin first</option>'; $('destination').disabled=true; refreshEstimateOffer(); return; }
    populateAirlineFirstDestination(iata,origin);
  }else{
    if(!origin){ $('destination').innerHTML='<option value="">Select origin first</option>'; $('destination').disabled=true; return; }
    populateAirportFirstDestination(origin);
  }
  refreshEstimateOffer();
});
$('destination').addEventListener('change', e=>{
  markResultsStale();
  if(searchMode()==='airport'){
    const origin=$('origin').value, dest=e.target.value;
    if(!origin||!dest){ $('routeAirlinesInfo').textContent=''; return; }
    refreshMaxStopsOptions(origin,dest);
    updateRouteAirlinesPreview(origin,dest);
  }
  refreshEstimateOffer();
});
$('maxStops').addEventListener('change', ()=>{
  markResultsStale();
  refreshLayoverFieldVisibility();
  if(searchMode()!=='airport') return;
  const origin=$('origin').value, dest=$('destination').value;
  if(origin&&dest) updateRouteAirlinesPreview(origin,dest);
});
$('departureDate').addEventListener('change', refreshEstimateOffer);

$('swapBtn').addEventListener('click', ()=>{
  const a=$('origin').value, b=$('destination').value;
  if(!a&&!b) return;
  if(searchMode()==='airline'){
    const iata=$('airline').value;
    if(setSelectValue('origin',b)&&b) populateAirlineFirstDestination(iata,b);
    setSelectValue('destination',a);
  }else{
    if(setSelectValue('origin',b)&&b) populateAirportFirstDestination(b);
    if(setSelectValue('destination',a)&&a&&b) updateRouteAirlinesPreview(b,a);
  }
  // setSelectValue() assigns .value programmatically, which never fires a
  // native 'change' event, so the field-change hooks above wouldn't otherwise
  // notice the swap.
  refreshEstimateOffer();
});

/* ---- payload ---- */
// Vietnam Airlines' own metal isn't a SkyTeam *partner* redemption from
// VNA's own perspective -- it's direct Lotusmiles redemption on VNA's own
// network -- so isSkyteam/skyteamData are omitted for VN. This is inferred
// from how the rest of the API is shaped, not confirmed against a real VN
// search response; if VN searches error out, this is the first place to check.
function buildSearchPayload(iata, origin, destination, departureDate){
  const airline=airlineMap[iata];
  const isVN = iata==='VN';
  return {
    numOfAdult:1,numOfChild:0,numOfInfant:0,promotionCode:null,searchType:'ONE_WAY',
    segments:[{segmentIndex:1,origin,destination,departureDate,returnDate:null,lastPosition:0,maxRecordOnPage:10}],
    isSkyteam: !isVN,
    skyteamData: isVN ? null : (airline?{id:airline.id,airlineName:airline.airlineName,iataCode:airline.iataCode,icaoCode:airline.icaoCode}:{iataCode:iata}),
    airlineCode:iata
  };
}

function buildPayload(){
  const iata=$('airline').value, airline=airlineMap[iata];
  if(!airline) throw new Error('Select an airline first');
  const origin=$('origin').value, destination=$('destination').value, departureDate=$('departureDate').value;
  if(!origin||!destination) throw new Error('Select origin and destination');
  if(!departureDate) throw new Error('Select a departure date');
  return buildSearchPayload(iata, origin, destination, departureDate);
}

/* ---- search ---- */
async function callSearch(iata,origin,destination,departureDate,signal){
  const payload=buildSearchPayload(iata, origin, destination, departureDate);
  renderDebugJson($('debugReq'), JSON.stringify(payload));
  const r=await fetch('/api/search',{method:'POST',headers:{'Content-Type':'application/json','X-Auth-Token':token()},body:JSON.stringify(payload),signal});
  const text=await r.text(); renderDebugJson($('debugRes'), text);
  let json; try{json=JSON.parse(text);}catch{json={};}
  // Thrown (not returned) so a 401 partway through a multi-leg/multi-path
  // search loop aborts the whole loop immediately instead of grinding
  // through every remaining call with the same dead token.
  if(r.status===401) throw new AuthExpiredError('Session expired');
  if(!r.ok||json.success===false){
    let msg = json.message || `HTTP ${r.status}`;
    // The VNA redemption API returns a bare 400 with an empty message for
    // accounts it can't resolve (e.g. incomplete Lotusmiles profiles that
    // also fail the member APIs with "NO NAME OR SECURED"). Explain that
    // instead of showing a naked status code.
    if(r.status===400 && !json.message){
      msg += ' — Vietnam Airlines rejected this search for the signed-in account. This usually means the Lotusmiles profile is incomplete on VNA\'s side (missing name or security info). Check the account on the official site/app, or sign in with a different account.';
    }
    return {ok:false,status:r.status,error:msg};
  }
  return {ok:true,status:r.status,json};
}

// 401 = token almost certainly expired
function setStatus401(){
  const el=$('status');
  el.className='status error';
  el.innerHTML='Search failed — your session has most likely expired. '
    + '<a href="#" id="reloginLink" style="color:var(--primary-2);font-weight:600;text-decoration:none;">Sign in again?</a>';
  $('reloginLink').addEventListener('click', (e)=>{ e.preventDefault(); openAuthModal('search'); });
}

// Search runs entirely client-side driven (a sequence of fetches with
// throttling delays), so cancelling just means aborting whichever fetch is
// currently in flight and letting the AbortError propagate up.
let currentSearchAbort=null;

$('searchBtn').addEventListener('click', async ()=>{
  $('results').innerHTML='';
  setStatus('');
  const departureDate=$('departureDate').value;
  if(!departureDate){ setStatus('Select a departure date','error'); return; }

  if(searchMode()==='airline'){
    // By-airline Search only shows the public redemption-cost estimate —
    // signed in or not. The estimate's own "Find reward flights" button is
    // what fires the live availability search (signing in first if needed),
    // so a signed-in visitor who just wants pricing never burns a live
    // search call. The button greys out until a field changes.
    let payload; try{ payload=buildPayload(); }catch(e){ setStatus(e.message,'error'); return; }
    runEstimate(payload.airlineCode, payload.segments[0].origin, payload.segments[0].destination, departureDate);
    setRouteContext({ iata: payload.airlineCode, origin: payload.segments[0].origin,
                      destination: payload.segments[0].destination, date: departureDate });
    markResultsFresh();
    return;
  }

  if(!token()){ openAuthModal('search'); return; }
  $('searchBtn').disabled=true;
  $('searchBtn').style.display='none';
  $('cancelSearchBtn').style.display='flex';
  const abortController=new AbortController();
  currentSearchAbort=abortController;
  let completedOk=false;
  try{
    const origin=$('origin').value, destination=$('destination').value;
    if(!origin||!destination){ setStatus('Select origin and destination','error'); return; }
    setStatus('Searching…');
    await runAirportFirstSearch(origin,destination,departureDate,abortController.signal);
    setStatus('');
    completedOk=true;
  }catch(e){
    if(e && e.name==='AbortError') setStatus('Search cancelled.');
    else if(e instanceof AuthExpiredError) setStatus401();
    else setStatus('Network error: '+e.message,'error');
  }
  finally{
    if(completedOk) markResultsFresh(); else markResultsStale();
    $('searchBtn').style.display='';
    $('cancelSearchBtn').style.display='none';
    currentSearchAbort=null;
  }
});
$('cancelSearchBtn').addEventListener('click', ()=>{
  if(currentSearchAbort) currentSearchAbort.abort();
});

// The live by-airline availability search — one call, one route, so the
// result renders as a plain section (no collapsible wrapper) and skips the
// most-efficient highlight, which only means something when several
// candidate itineraries compete.
async function runFlightSearch(){
  let payload; try{ payload=buildPayload(); }catch(e){ setStatus(e.message,'error'); return; }
  const departureDate=$('departureDate').value;
  if(!departureDate){ setStatus('Select a departure date','error'); return; }
  $('results').innerHTML='';
  setStatus('Searching…');
  $('estimateFindBtn').disabled=true;
  const abortController=new AbortController();
  currentSearchAbort=abortController;
  try{
    const res=await callSearch(payload.airlineCode,payload.segments[0].origin,payload.segments[0].destination,departureDate,abortController.signal);
    if(!res.ok){ setStatus(`Search failed: ${res.error}`,'error'); return; }
    const sec=document.createElement('div'); sec.className='result-section';
    sec.innerHTML=`<div class="section-head"><span class="section-title">${routeTitle(payload.segments[0].origin,payload.segments[0].destination)} <span class="muted">· ${airlineLabel(payload.airlineCode)}</span></span></div>`+
      `<div class="section-body">`+buildSegmentCardsHtml(res.json,payload.airlineCode)+`</div>`;
    $('results').appendChild(sec);
    setStatus('');
  }catch(e){
    if(e && e.name==='AbortError') setStatus('Search cancelled.');
    else if(e instanceof AuthExpiredError) setStatus401();
    else setStatus('Network error: '+e.message,'error');
  }finally{
    $('estimateFindBtn').disabled=false;
    currentSearchAbort=null;
  }
}

// Resumes the flow after a sign-in triggered by the 'search' pendingAction
// (called from authSuccess in auth.js).
function resumePendingSearch(){
  if(searchMode()==='airline'){ runFlightSearch(); }
  else { markResultsStale(); $('searchBtn').click(); }
}

function routeTitle(o,d){ return `${o} → ${d}`; }

// "Show all routes" doesn't trigger a re-search: every candidate path is
// always fetched and rendered in one pass (tagged data-feasible="1"/"0"),
// and this just shows/hides the already-rendered sections.
function applyShowAllRoutesFilter(){
  const showAll=$('showAllRoutes').checked;
  const sections=$('results').querySelectorAll('.result-section[data-feasible]');
  let anyVisible=false;
  sections.forEach(sec=>{
    const feasible=sec.dataset.feasible==='1';
    const show=showAll||feasible;
    sec.style.display=show?'':'none';
    if(show) anyVisible=true;
  });
  const hint=$('resultsEmptyHint');
  if(hint) hint.style.display=(sections.length&&!anyVisible)?'':'none';
}
$('showAllRoutes').addEventListener('change', applyShowAllRoutesFilter);

// Raw per-path leg data from the most recent by-airport search, kept around
// so changing the min/max layover controls (or the carrier priority order)
// can re-filter/re-sort and re-render instantly without hitting the network.
let lastAirportSearch = null;

async function runAirportFirstSearch(origin,destination,departureDate,signal){
  lastAirportSearch = null;
  const maxStops=getSelectedMaxStops();
  // Fetch in priority order too, so if the user cancels a long search midway
  // the carriers they care about most have already been checked.
  const paths=findPathsUpToStops(origin,destination,maxStops,MAX_STOP_CANDIDATES)
    .sort((a,b)=>(pathPriorityRank(a)-pathPriorityRank(b)) || (a.length-b.length));
  if(!paths.length){
    $('results').innerHTML=`<div class="empty-row">No cached airline flies this route within ${maxStops} stop${maxStops===1?'':'s'}. Try syncing route data, raising the stop limit, or picking a different route.</div>`;
    return;
  }
  searchThrottleArmed=false;
  const pathResults=[];
  const progress=startClientProgress(
    {wrap:'airportSearchProgress',fill:'airportSearchProgressFill',label:'airportSearchProgressLabel',pct:'airportSearchProgressPct'},
    paths.length
  );

  try{
    for(const path of paths){
      // Leg 1 is pinned to the selected date. Every later leg's search window
      // is anchored to the *actual* arrival day(s) of the previous leg's own
      // fetched options -- not to the original departure date -- so a 3rd+ leg
      // isn't searched on a day before its connection has even landed.
      const legOptsList=[], legFailedList=[], legErrorList=[];
      for(let i=0;i<path.length;i++){
        const edge=path[i];
        let datesToTry;
        if(i===0){
          datesToTry=[departureDate];
        }else{
          const baseDates=new Set();
          legOptsList[i-1].forEach(opt=>{
            const arr=optionArrivalTime(opt);
            if(arr) baseDates.add(dateKeyFromDate(arr));
          });
          if(!baseDates.size) baseDates.add(departureDate); // previous leg failed outright -- best-effort fallback
          const dateSet=new Set();
          baseDates.forEach(base=>{
            for(let d=0; d<CONNECTING_LEG_SEARCH_DAYS; d++) dateSet.add(addDaysToDateStr(base,d));
          });
          datesToTry=[...dateSet].sort();
        }
        let opts=[], anyOk=false, lastError='';
        for(const dateStr of datesToTry){
          const {res,opts:dayOpts}=await fetchLegOptions(edge,dateStr,signal);
          if(res.ok){ anyOk=true; opts=opts.concat(dayOpts); }
          else lastError=res.error;
        }
        legOptsList.push(opts);
        legFailedList.push(!anyOk);
        legErrorList.push(lastError);
      }
      pathResults.push({path, legOptsList, legFailedList, legErrorList});
      progress.update(pathResults.length, `Checked ${path.map(e=>`${e.from}→${e.to}`).join(' + ')}`);
    }
  } finally {
    progress.finish();
    progress.hide();
  }

  lastAirportSearch = { origin, destination, paths: pathResults };
  renderAirportSearchResults();
}

// Pure(ish) render pass over lastAirportSearch: reads the *current* min/max
// layover, show-all and carrier-priority values every time it runs, so it
// can be re-invoked whenever those controls change without any new network
// calls.
function renderAirportSearchResults(){
  if(!lastAirportSearch) return;
  const {origin, destination, paths} = lastAirportSearch;
  const minLayoverMinutes=getSelectedMinLayoverMinutes();
  const maxLayoverMinutes=getSelectedMaxLayoverMinutes();
  $('results').innerHTML='';
  let feasibleCount=0;

  // Order by carrier priority (worst airline in the itinerary decides), then
  // by fewer legs as a tie-break.
  const ordered = paths.slice().sort((a,b)=>
    (pathPriorityRank(a.path)-pathPriorityRank(b.path)) || (a.path.length-b.path.length));

  ordered.forEach(({path, legOptsList, legFailedList, legErrorList})=>{
    // Layover filtering: for multi-leg paths, drop any flight option that
    // can't connect to at least one option in the adjacent leg(s) within
    // [minLayoverMinutes, maxLayoverMinutes]. A leg whose fetch outright
    // failed is left unfiltered (and doesn't block its neighbors) since
    // there's nothing meaningful to filter against.
    let filteredLegOptsList=legOptsList;
    if(path.length>1){
      filteredLegOptsList=legOptsList.map((opts,i)=>{
        if(legFailedList[i]) return opts;
        return opts.filter(opt=>{
          const arr=optionArrivalTime(opt), dep=optionDepartureTime(opt);
          let okPrev=true, okNext=true;
          if(i>0 && !legFailedList[i-1]){
            okPrev=legOptsList[i-1].some(prevOpt=>{
              const prevArr=optionArrivalTime(prevOpt);
              if(!prevArr||!dep) return false;
              const layover=(dep-prevArr)/60000;
              return layover>=minLayoverMinutes && layover<=maxLayoverMinutes;
            });
          }
          if(i<path.length-1 && !legFailedList[i+1]){
            okNext=legOptsList[i+1].some(nextOpt=>{
              const nextDep=optionDepartureTime(nextOpt);
              if(!arr||!nextDep) return false;
              const layover=(nextDep-arr)/60000;
              return layover>=minLayoverMinutes && layover<=maxLayoverMinutes;
            });
          }
          return okPrev && okNext;
        });
      });
    }

    const allLegsOk = legFailedList.every(f=>!f) && filteredLegOptsList.every(opts=>opts.length>0);
    if(allLegsOk) feasibleCount++;

    const rank = priorityEnabled ? Math.max(...path.map(e=>priorityRank(e.iata))) : 0;
    const priChip = (priorityEnabled && carrierPriority.length>1) ? `<span class="pri-chip">Priority #${rank+1}</span>` : '';

    const sec=document.createElement('details'); sec.className='result-section';
    sec.dataset.feasible = allLegsOk ? '1' : '0';
    if(path.length===1){
      const e=path[0];
      sec.innerHTML=`<summary class="section-title">${routeTitle(origin,destination)} <span class="muted">· ${airlineLabel(e.iata)} · direct</span> ${priChip}</summary>`+
        `<div class="section-body">`+
        (legFailedList[0]?`<div class="empty-row">${legErrorList[0]}</div>`:renderFlightOptionsHtml(filteredLegOptsList[0],e.iata))+
        `</div>`;
    }else{
      const stopAirports=path.slice(0,-1).map(e=>airportLabel(e.toAirport)).join(' → ');
      let html=`<div class="section-body"><p class="muted" style="margin:-4px 0 4px;">Legs are searched separately — only options that connect within the selected layover window are shown.</p>`;
      path.forEach((e,idx)=>{
        html+=`<div class="connect-subhead">Leg ${idx+1} · ${e.from} → ${e.to} · ${airlineLabel(e.iata)}</div>`;
        const connectInfo = idx<path.length-1 ? {
          nextLegOpts: filteredLegOptsList[idx+1],
          nextLegFailed: legFailedList[idx+1],
          minLayoverMinutes,
          maxLayoverMinutes,
          airportLabel: airportLabel(e.toAirport),
        } : null;
        html+= legFailedList[idx]
          ? `<div class="empty-row">${legErrorList[idx]}</div>`
          : renderFlightOptionsHtml(filteredLegOptsList[idx],e.iata,'No award seats connect within the selected layover window.',connectInfo);
      });
      html+=`</div>`;
      sec.innerHTML=`<summary class="section-title">Connect via ${stopAirports} <span class="muted">· ${path.map(e=>airlineLabel(e.iata)).join(' + ')}</span> ${priChip}</summary>`+html;
    }
    $('results').appendChild(sec);
  });

  if(feasibleCount===0){
    const hint=document.createElement('div');
    hint.className='empty-row'; hint.id='resultsEmptyHint';
    hint.textContent='Every candidate route had at least one leg with no availability within the selected layover window. Turn on "Show all routes" to see the partial itineraries that were found, or try widening the layover window / picking a different route.';
    $('results').appendChild(hint);
  }
  applyShowAllRoutesFilter();
}
$('minLayover').addEventListener('change', ()=>{ if(lastAirportSearch) renderAirportSearchResults(); });
$('maxLayover').addEventListener('change', ()=>{ if(lastAirportSearch) renderAirportSearchResults(); });
$('efficientOnly').addEventListener('change', ()=>{ if(lastAirportSearch) renderAirportSearchResults(); });

/* ---- cabin classification ---- */
// Returns 'business' | 'economy' | 'premium_economy' | null. Tries any
// explicit cabin field the API exposes, then a few unambiguous business fare
// letters. Fare letters are unreliable (e.g. China Airlines award business
// books into "O"), so anything it can't confidently place returns null and
// is resolved later by price tier.
// Vietnam Airlines' own award fare classes are fixed and known exactly:
// O = Business, X = Economy, U = Premium Economy. That's checked first (and
// only for VN) so it never falls through to the generic heuristics below.
const VN_CABIN_LETTERS = { O: 'business', X: 'economy', U: 'premium_economy' };
function cabinHint(c, iata){
  const id=(c.id||c.bookingClass||c.classCode||'').toUpperCase().trim();
  if(iata==='VN' && VN_CABIN_LETTERS[id]) return VN_CABIN_LETTERS[id];
  const fields=['cabinClass','cabin','cabinName','cabinCode','cabinType','className',
                'classType','fareCabin','fareFamily','bookingClassType','serviceClass'];
  let name='';
  for(const f of fields){ if(c[f]!=null) name+=' '+String(c[f]); }
  name=name.toUpperCase();
  if(/FIRST|BUSINESS|SUITE/.test(name)) return 'business';
  if(/PREMIUM\s*ECON/.test(name)) return 'premium_economy';
  if(/ECONOMY|COACH|\bMAIN\b/.test(name)) return 'economy';
  if(/^(J|C|D|I|Z|F|A|P)$/.test(id)) return 'business';
  return null;
}

/* ---- render one itinerary as a flight row ---- */
// footerHtml (optional): extra markup rendered inside the same card, below
// the leg rows -- used for the connect-layover badge so it's visually part
// of the flight it follows rather than a separate floating box.
// isMostEfficient (optional): highlights this card as the best of its
// sibling options (see findMostEfficientOption).
function renderOptionCard(opt, iata, footerHtml, isMostEfficient){
  const legs=opt.flightList||[];
  let legsHtml='';
  legs.forEach((l,idx)=>{
    const dur=travelTime(l.departureDate,l.arrivalDate);
    const fno=`${l.marketingAirline||''}${l.marketingFlightNo?' '+l.marketingFlightNo:''}`.trim();
    legsHtml+=`
      <div class="leg">
        <div class="endpoint">
          <div class="t">${bigTime(l.departureDate)}</div>
          <div class="code">${l.origin||''}</div>
          <div class="sub">${dayLabel(l.departureDate)}</div>
        </div>
        <div class="path">
          <div class="line"></div>
          <div class="badge">${dur||'Direct'}</div>
        </div>
        <div class="endpoint arr">
          <div class="t">${bigTime(l.arrivalDate)}</div>
          <div class="code">${l.destination||''}</div>
          <div class="sub">${dayLabel(l.arrivalDate)}</div>
        </div>
      </div>`;
    if(fno) legsHtml+=`<div class="leg-meta"><span class="fno">${fno}</span>${dur?`<span>${dur} flight</span>`:''}</div>`;
    if(idx<legs.length-1){
      const lo=layoverTime(l.arrivalDate,legs[idx+1].departureDate);
      if(lo) legsHtml+=`<div class="layover">${lo} layover · ${l.destination}</div>`;
    }
  });

  // Group classes into cabin buckets, keeping the cheapest of each. Unresolved
  // classes are split by price: a fare clearly pricier than the cheapest one
  // in the itinerary is treated as business (handles unknown "biz" letters).
  const classes=(opt.bookClassList||[]).filter(c=>c&&c.totalMiles!=null);
  const minMiles=classes.length?Math.min(...classes.map(c=>Number(c.totalMiles))):0;
  const byCabin={};
  classes.forEach(c=>{
    let cab=cabinHint(c, iata);
    if(!cab) cab=(Number(c.totalMiles)>minMiles*1.25)?'business':'economy';
    if(!byCabin[cab]||Number(c.totalMiles)<Number(byCabin[cab].totalMiles)) byCabin[cab]=c;
  });
  const cell=(c,cabinClass,label)=>{
    if(!c) return `<div class="cabin empty ${cabinClass}"><div class="cabin-name">${label}</div><div class="miles">—</div></div>`;
    return `<div class="cabin ${cabinClass}">
      ${c.seatLeft?`<div class="seats">${c.seatLeft} left</div>`:''}
      <div class="cabin-name">${label}</div>
      <div class="miles">${Number(c.totalMiles).toLocaleString()}</div>
      <div class="miles-l">miles</div>
    </div>`;
  };

  // VN flights get a dedicated Premium Economy column since its O/X/U fare
  // letters are known exactly; other airlines only ever show two columns,
  // since the price-tier fallback above can't reliably separate a third.
  const cabinOrder = iata==='VN' ? ['economy','premium_economy','business'] : ['economy','business'];
  const cabinLabels = {economy:'Economy', premium_economy:'Premium Economy', business:'Business'};

  return `<div class="flight${isMostEfficient?' efficient':''}">
    <div class="flight-main">${isMostEfficient?'<div class="efficient-badge">Most efficient</div>':''}${legsHtml}${footerHtml||''}</div>
    <div class="classes">
      ${cabinOrder.map(cab=>cell(byCabin[cab], cab, cabinLabels[cab])).join('')}
    </div>
  </div>`;
}

// By-airline results: no most-efficient highlight — that comparison only
// means something in the by-airport search, where several candidate
// itineraries compete.
function buildSegmentCardsHtml(json, iata){
  const segments=(json.data&&json.data.itneary)||[];
  if(!segments.length) return '<div class="empty-row">No results returned.</div>';
  return segments.map(seg=>{
    const flights=seg.flightList||[];
    if(seg.isNoSeatAvailable||!flights.length) return '<div class="empty-row">No award seats found for this route / date.</div>';
    return flights.map(f=>renderOptionCard(f, iata, null, false)).join('');
  }).join('');
}

/* ==========================================================================
   Redemption-cost estimate (public API, no sign-in) — By airline mode only.
   Runs as the first step of every by-airline Search press (one call per
   route+date, cached for the tab's lifetime — never fired by mere field
   changes). Signed-out visitors get the estimate alone, with a CTA that
   routes them through the sign-in modal (the existing 'search'
   pendingAction flow then auto-resumes the full search after login).
   ========================================================================== */
let estimateAbort = null;
const estimateResultCache = new Map(); // "iata|origin|dest|date" -> parsed JSON
function estimateCacheKey(iata,o,d,date){ return `${iata}|${o}|${d}|${date}`; }

function hideEstimatePanel(){
  $('estimatePanel').style.display='none';
  $('estimateFindBtn').style.display='none';
  $('estimateStatus').textContent='';
  if(estimateAbort){ estimateAbort.abort(); estimateAbort=null; }
}

// Called after every field change that could invalidate the shown estimate:
// it no longer matches the current fields, so it simply hides (the next
// Search press re-runs it — cached routes cost nothing).
function refreshEstimateOffer(){
  hideEstimatePanel();
}

async function runEstimate(iata, origin, destination, date){
  const key=estimateCacheKey(iata,origin,destination,date);
  $('estimatePanel').style.display='';
  $('estimateFindBtn').style.display='none';
  $('estimateStatus').textContent='';

  const cached=estimateResultCache.get(key);
  if(cached){ renderEstimateResult(cached, iata); return; }

  if(estimateAbort) estimateAbort.abort();
  const ctrl=new AbortController(); estimateAbort=ctrl;
  $('estimateCabins').innerHTML='<div class="estimate-skel"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>';
  $('estimateSeason').textContent=''; $('estimateSeason').className='estimate-season';
  try{
    const r=await fetch('/api/rewards/estimate',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({origin,destination,operatingAirline:iata,departureDate:date}),
      signal:ctrl.signal,
    });
    const text=await r.text();
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok||json.success===false){
      $('estimateCabins').innerHTML='';
      $('estimateStatus').innerHTML=`<span class="status error" style="padding:0;">Couldn't load an estimate for this route${json.message?': '+escapeHtml(json.message):''}.</span>`;
      return;
    }
    estimateResultCache.set(key, json);
    renderEstimateResult(json, iata);
  }catch(e){
    if(e && e.name==='AbortError') return; // superseded by a newer field change
    $('estimateCabins').innerHTML='';
    $('estimateStatus').innerHTML=`<span class="status error" style="padding:0;">Network error: ${escapeHtml(e.message)}</span>`;
  }finally{
    if(estimateAbort===ctrl) estimateAbort=null;
  }
}

// Confirmed live response shape:
//   data.bookClassList: [{id:"O", bookClassName:"BUSINESS", totalMiles:60000},
//                        {id:"X", bookClassName:"ECONOMY",  totalMiles:30000}]
//   data.peakSeason: null | boolean | string
// Cabins are matched on bookClassName (falling back to the VN fare letter in
// id); duplicates keep the cheapest.
function extractEstimateCabins(json){
  const data=(json&&json.data)||{};
  const out={economy:null, premium_economy:null, business:null};
  const put=(cab,miles)=>{ if(out[cab]==null||miles<out[cab]) out[cab]=miles; };
  (data.bookClassList||[]).forEach(item=>{
    if(!item||typeof item!=='object') return;
    const miles=Number(item.totalMiles);
    if(!isFinite(miles)) return;
    const name=String(item.bookClassName||'').toUpperCase();
    const id=String(item.id||'').toUpperCase();
    if(/PREMIUM/.test(name) || (!name && id==='U')) put('premium_economy',miles);
    else if(/BUSINESS|FIRST/.test(name) || (!name && id==='O')) put('business',miles);
    else if(/ECONOMY/.test(name) || (!name && id==='X')) put('economy',miles);
  });
  return out;
}
function extractEstimateSeason(json){
  const v=((json&&json.data)||{}).peakSeason;
  if(v==null) return null;
  if(v===true) return 'peak';
  if(v===false) return 'regular';
  const raw=String(v).toUpperCase();
  if(/^(Y|YES|TRUE|1)$/.test(raw) || /PEAK|CAO/.test(raw)) return 'peak';
  if(/^(N|NO|FALSE|0)$/.test(raw) || /REGULAR|LOW|NORMAL|TH/.test(raw)) return 'regular';
  return null;
}

function estimateCabinCell(miles, cabinClass, label){
  if(miles==null) return `<div class="cabin empty ${cabinClass}"><div class="cabin-name">${label}</div><div class="miles">—</div></div>`;
  return `<div class="cabin ${cabinClass}">
    <div class="cabin-name">${label}</div>
    <div class="miles">${Number(miles).toLocaleString()}</div>
    <div class="miles-l">miles</div>
  </div>`;
}
function renderEstimateResult(json, iata){
  const cabins=extractEstimateCabins(json);
  const season=extractEstimateSeason(json);
  // Same rule as real search results: only Vietnam Airlines' own metal has
  // a Premium Economy cabin — every other SkyTeam partner only ever shows
  // Economy and Business.
  const cabinOrder = iata==='VN' ? ['economy','premium_economy','business'] : ['economy','business'];
  const cabinLabels = {economy:'Economy', premium_economy:'Premium Economy', business:'Business'};
  $('estimateCabins').innerHTML = `<div class="estimate-classes">${cabinOrder.map(c=>estimateCabinCell(cabins[c], c, cabinLabels[c])).join('')}</div>`;

  const seasonEl=$('estimateSeason');
  if(season==='peak'){ seasonEl.textContent='Peak season'; seasonEl.className='estimate-season peak'; }
  else if(season==='regular'){ seasonEl.textContent='Regular season'; seasonEl.className='estimate-season regular'; }
  else{ seasonEl.textContent=''; seasonEl.className='estimate-season'; }

  // The CTA is the ONLY way to fire the live availability search — signed
  // in or not — so someone who just wants the pricing never triggers one.
  const anyMiles = cabinOrder.some(c=>cabins[c]!=null);
  $('estimateFindBtn').style.display = anyMiles ? '' : 'none';
  $('estimateStatus').textContent = anyMiles ? '' : 'This route returned no redemption cost information.';
}

$('estimateFindBtn').addEventListener('click', ()=>{
  if(!token()){ openAuthModal('search'); return; }
  runFlightSearch();
});
