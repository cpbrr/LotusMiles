/* ==========================================================================
   mileage.js — miles calculator (public endpoints, no login).
   Separate cache (data/mileage_cache.json via /api/mileage/*) and a separate
   airline list (partner + alliance carriers, not just the 11 redeemable
   SkyTeam ones).
   ========================================================================== */

let mileageInitDone=false;
let mCarriersList=[];
let mReservedAccounts=[];
let mBookingClassList=[];
let mCache=null;

// Order fare groups the way a traveler thinks about them (Economy →
// Premium Economy → Business → First) instead of the API's arbitrary order.
// Matters most for Vietnam Airlines, whose 8 groups otherwise come back
// with Business first and the cabins interleaved.
const CABIN_CATEGORY_ORDER = { ECONOMY:0, PREMIUM_ECONOMY:1, BUSINESS:2, FIRST:3 };
function bookingClassSortKey(item, index){
  const cat = item && item.raw && item.raw.bookingClassGroupCategory;
  const rank = cat!=null && CABIN_CATEGORY_ORDER[cat]!=null ? CABIN_CATEGORY_ORDER[cat] : 9;
  return [rank, index];
}
function sortBookingClasses(list){
  return list
    .map((item,i)=>({item, key:bookingClassSortKey(item,i)}))
    .sort((a,b)=>(a.key[0]-b.key[0]) || (a.key[1]-b.key[1]))
    .map(x=>x.item)
    // Defensive dedupe by group code — stale caches have produced doubles.
    .filter((item,i,arr)=>arr.findIndex(o=>o.code===item.code)===i);
}

function setMStatus(msg,type){ const el=$('mStatus'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }
function setMCacheWarning(msg){ $('mCacheWarnings').textContent=msg||''; }

// Small helper: replace a select's options and keep its searchable overlay
// in sync in one call.
function setSelectOptions(sel, html, disabled){
  sel.innerHTML = html;
  sel.disabled = !!disabled;
  refreshSearchSelect(sel);
}

async function initMileageTab(){
  mileageInitDone=true;
  const d=new Date(); d.setDate(d.getDate()+1);
  mDatePicker.setValue(d, {silent:true});
  await loadMileageCacheStatus();
  await Promise.all([loadMCarriers(), loadMReservedAccounts()]);
  await applyMileageDefaults();
}

// Default route on first open: Vietnam Airlines, Hanoi -> Ho Chi Minh City.
// Only fills empty fields — never overrides a carried-over route or the
// user's own picks.
async function applyMileageDefaults(){
  if($('mCarrier').value || !mCarriersList.some(c=>c.code==='VN')) return;
  if(!setSelectValue('mCarrier','VN')) return;
  await Promise.all([loadMBookingClasses('VN'), loadMOrigins('VN')]);
  if(setSelectValue('mOrigin','HAN')){
    await loadMDestinationsFor('VN','HAN');
    setSelectValue('mDestination','SGN');
  }
}

async function loadMileageCacheStatus(){
  try{ const r=await fetch('/api/mileage/cache'); mCache=await r.json(); }
  catch(e){ mCache=null; }
  refreshMCacheStatusUI();
}
function refreshMCacheStatusUI(){
  if(!mCache||!mCache.syncedAt){
    $('mCacheStatus').textContent='Not synced yet — carriers, booking classes and origins load lazily as you use the form below.';
  }else{
    // origins is a single shared list (same airports regardless of carrier),
    // not one per airline -- see the backend migration note in server.py.
    const nOrigins=(mCache.origins||[]).length;
    $('mCacheStatus').textContent=`Mileage data last synced ${mCache.syncedAt} · ${(mCache.carriers||[]).length} carrier(s) · ${nOrigins} origin airport(s) · refreshed every other week.`;
  }
  if(mCache&&mCache.lastFailures&&mCache.lastFailures.length){
    setMCacheWarning(`Last sync had failures: ${mCache.lastFailures.map(f=>`${f.resource}: ${f.error}`).join(' · ')}`);
  }else setMCacheWarning('');
}

async function loadMCarriers(){
  setSelectOptions($('mCarrier'),'<option value="">Loading…</option>',true);
  try{
    const r=await fetch('/api/mileage/carriers');
    const j=await r.json();
    if(!r.ok||j.error){ setSelectOptions($('mCarrier'),'<option value="">Failed to load</option>',true); setMStatus(j.message||'Failed to load carriers','error'); return; }
    mCarriersList=j.data||[];
    const sel=$('mCarrier');
    sel.innerHTML='<option value="">Select carrier…</option>';
    mCarriersList.forEach(c=>{
      const opt=document.createElement('option'); opt.value=c.code; opt.textContent=`${c.label} (${c.code})`; sel.appendChild(opt);
    });
    sel.disabled=false;
    refreshSearchSelect(sel);
  }catch(e){ setSelectOptions($('mCarrier'),'<option value="">Network error</option>',true); }
}

async function loadMReservedAccounts(){
  setSelectOptions($('mTier'),'<option value="">Loading…</option>',true);
  try{
    const r=await fetch('/api/mileage/reserved-accounts');
    const j=await r.json();
    if(!r.ok||j.error){ setSelectOptions($('mTier'),'<option value="">Failed to load</option>',true); return; }
    mReservedAccounts=j.data||[];
    const sel=$('mTier');
    sel.innerHTML='<option value="">Select tier</option>';
    mReservedAccounts.forEach(a=>{
      const opt=document.createElement('option'); opt.value=a.customerId; opt.textContent=a.label; sel.appendChild(opt);
    });
    sel.disabled=false;
    refreshSearchSelect(sel);
  }catch(e){ setSelectOptions($('mTier'),'<option value="">Network error</option>',true); }
}

async function loadMBookingClasses(iata){
  setSelectOptions($('mBookingClass'),'<option value="">Loading…</option>',true);
  try{
    const r=await fetch(`/api/mileage/booking-classes?airlineCode=${encodeURIComponent(iata)}`);
    const j=await r.json();
    if(!r.ok||j.error){ setSelectOptions($('mBookingClass'),'<option value="">Failed to load</option>',true); setMStatus(j.message||'Failed to load fare groups','error'); return; }
    const list=sortBookingClasses(j.data||[]);
    mBookingClassList=list;
    const sel=$('mBookingClass');
    sel.innerHTML=list.length?'<option value="">Select fare group</option>':'<option value="">No fare groups found</option>';
    list.forEach(c=>{ const opt=document.createElement('option'); opt.value=c.code; opt.textContent=(c.label&&c.label!==c.code)?`${c.label} (${c.code})`:c.code; sel.appendChild(opt); });
    sel.disabled=!list.length;
    refreshSearchSelect(sel);
  }catch(e){ setSelectOptions($('mBookingClass'),'<option value="">Network error</option>',true); }
}

async function loadMOrigins(iata){
  setSelectOptions($('mOrigin'),'<option value="">Loading…</option>',true);
  try{
    const r=await fetch(`/api/mileage/origins?airlineCode=${encodeURIComponent(iata)}`);
    const j=await r.json();
    if(!r.ok||j.error){ setSelectOptions($('mOrigin'),'<option value="">Failed to load</option>',true); setMStatus(j.message||'Failed to load origins','error'); return; }
    const list=j.data||[];
    const sel=$('mOrigin');
    sel.innerHTML=list.length?'<option value="">Select origin</option>':'<option value="">No origins found</option>';
    list.forEach(a=>{ const opt=document.createElement('option'); opt.value=a.code; opt.textContent=`${a.label} (${a.code})`; sel.appendChild(opt); });
    sel.disabled=!list.length;
    refreshSearchSelect(sel);
  }catch(e){ setSelectOptions($('mOrigin'),'<option value="">Network error</option>',true); }
}

// Destinations are fetched per (carrier, origin) the moment an origin is
// picked, and the dropdown is populated ONLY with what that call returns.
// This is what fixes the "shows every airport, then nothing" bug from the
// live site: instead of a generic unfiltered airport list, the destination
// field is empty/disabled until we know exactly which airports are valid
// for this carrier+origin, and says so plainly if there are none.
// Shared by the real 'change' handler below and applyRouteContextToMileage()
// (carrying over a route from Award Search), so both stay in sync.
async function loadMDestinationsFor(iata, origin){
  setSelectOptions($('mDestination'),'<option value="">Select destination</option>',true);
  if(!origin||!iata) return;
  setSelectOptions($('mDestination'),'<option value="">Loading…</option>',true);
  try{
    const r=await fetch(`/api/mileage/destinations?airlineCode=${encodeURIComponent(iata)}&origin=${encodeURIComponent(origin)}`);
    const j=await r.json();
    if(!r.ok||j.error){ setSelectOptions($('mDestination'),'<option value="">Failed to load</option>',true); setMStatus(j.message||'Failed to load destinations','error'); return; }
    const list=j.data||[];
    const sel=$('mDestination');
    sel.innerHTML=list.length?'<option value="">Select destination</option>':'<option value="">This carrier has no destinations from this origin</option>';
    list.forEach(a=>{ const opt=document.createElement('option'); opt.value=a.code; opt.textContent=`${a.label} (${a.code})`; sel.appendChild(opt); });
    sel.disabled=!list.length;
    refreshSearchSelect(sel);
  }catch(e){ setSelectOptions($('mDestination'),'<option value="">Network error</option>',true); }
}
$('mOrigin').addEventListener('change', e=>{ loadMDestinationsFor($('mCarrier').value, e.target.value); });

$('mCarrier').addEventListener('change', async ()=>{
  const iata=$('mCarrier').value;
  setSelectOptions($('mBookingClass'),'<option value="">Select fare group</option>',true);
  setSelectOptions($('mOrigin'),'<option value="">Select origin</option>',true);
  setSelectOptions($('mDestination'),'<option value="">Select destination</option>',true);
  $('mResults').innerHTML=''; setMStatus('');
  if(!iata) return;
  await Promise.all([loadMBookingClasses(iata), loadMOrigins(iata)]);
});

/* ---- carry over a route searched/estimated in Award Search ----
   Only applies once per new search (tracked via routeContextVersion from
   main.js), so revisiting this tab without a fresh search never clobbers
   fields the visitor has since edited by hand. Carrier is only carried
   over when it's actually in this tab's (broader) carrier list — booking
   class / tier are left alone since neither has a meaningful equivalent
   from an award-search route. */
let mileageContextVersion = -1;
async function applyRouteContextToMileage(){
  if(!lastRouteContext || routeContextVersion===mileageContextVersion) return;
  mileageContextVersion = routeContextVersion;
  const {iata, origin, destination, date} = lastRouteContext;
  if(!mCarriersList.some(c=>c.code===iata)) return;

  const carrierSel=$('mCarrier');
  if(carrierSel.value!==iata){
    carrierSel.value=iata; refreshSearchSelect(carrierSel);
    setSelectOptions($('mBookingClass'),'<option value="">Select fare group</option>',true);
    $('mResults').innerHTML=''; setMStatus('');
    await Promise.all([loadMBookingClasses(iata), loadMOrigins(iata)]);
  }
  const originSel=$('mOrigin');
  if([...originSel.options].some(o=>o.value===origin)){
    originSel.value=origin; refreshSearchSelect(originSel);
    await loadMDestinationsFor(iata, origin);
    const destSel=$('mDestination');
    if([...destSel.options].some(o=>o.value===destination)){
      destSel.value=destination; refreshSearchSelect(destSel);
    }
  }
  const parsedDate=dateFromYMD(date);
  if(parsedDate) mDatePicker.setValue(parsedDate);
}

// Response field names for the estimator are unconfirmed until tested
// against the live API, so this searches a handful of likely keys and always
// leaves the raw JSON visible in developer tools as a fallback.
function findNumericField(obj, keys){
  const data=(obj&&obj.data)||obj||{};
  for(const k of keys){
    if(data[k]!=null && !isNaN(Number(data[k]))) return Number(data[k]);
  }
  return null;
}
function statCard(label,val){
  return `<div class="stat-card"><div class="stat-label">${label}</div><div class="stat-value">${val==null?'—':val.toLocaleString()}</div></div>`;
}
function renderMileageResult(json){
  const distance=findNumericField(json,['distance','flightDistance','mileage','miles']);
  const rewardMiles=findNumericField(json,['rewardMiles','earnMiles','accrualMiles','bonusMiles']);
  const qualifyingMiles=findNumericField(json,['qualifyingMiles','tierMiles','statusMiles','eliteMiles']);
  $('mResults').innerHTML=`
    <div class="section-title" style="margin-top:22px;">Result</div>
    <p class="muted" style="margin:4px 0 4px;">Estimates are indicative only, valid at the time of calculation.</p>
    <div class="stat-grid">
      ${statCard('Flight distance',distance)}
      ${statCard('Bonus miles',rewardMiles)}
      ${statCard('Qualifying miles',qualifyingMiles)}
    </div>`;
}

$('mCalcBtn').addEventListener('click', async ()=>{
  $('mResults').innerHTML=''; setMStatus('');
  const iata=$('mCarrier').value, bookingClassGroup=$('mBookingClass').value, date=$('mDate').value,
        origin=$('mOrigin').value, destination=$('mDestination').value, customerId=$('mTier').value;
  if(!iata||!bookingClassGroup||!date||!origin||!destination||!customerId){ setMStatus('Fill in all fields before calculating.','error'); return; }
  const account=mReservedAccounts.find(a=>String(a.customerId)===String(customerId));
  if(!account){ setMStatus('Selected tier account not found — reload the page.','error'); return; }
  // firstName/lastName always come from the matched reserved account, never
  // free-typed, so they can't drift out of sync with the chosen customerId.
  const payload={ customerId, firstName:account.firstName, lastName:account.lastName,
                  marketingAirline:iata, bookingClassGroup, origin, destination, departureDate:date };
  // Vietnam Airlines fare groups carry richer identifiers (e.g.
  // bookingClassGroupCode "ECONOMY_QNRTE" alongside group "Q/N/R/T/E") —
  // include them when known so the estimator resolves VN groups reliably.
  const selectedGroup = mBookingClassList.find(c=>c.code===bookingClassGroup);
  if(selectedGroup && selectedGroup.raw){
    if(selectedGroup.raw.bookingClassGroupCode) payload.bookingClassGroupCode = selectedGroup.raw.bookingClassGroupCode;
    if(selectedGroup.raw.bookingClassGroupCategory) payload.bookingClassGroupCategory = selectedGroup.raw.bookingClassGroupCategory;
  }
  renderDebugJson($('mDebugReq'), JSON.stringify(payload));
  const btn=$('mCalcBtn'), label=$('mCalcBtnLabel');
  btn.disabled=true; btn.classList.add('is-loading'); label.textContent='Calculating…';
  try{
    const r=await fetch('/api/mileage/estimate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const text=await r.text(); renderDebugJson($('mDebugRes'), text);
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok||json.success===false){ setMStatus(`Calculation failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'see developer tools'}`,'error'); return; }
    renderMileageResult(json);
    setMStatus('');
  }catch(e){ setMStatus('Network error: '+e.message,'error'); }
  finally{ btn.disabled=false; btn.classList.remove('is-loading'); label.textContent='Calculate miles'; }
});

