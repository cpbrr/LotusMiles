/* ==========================================================================
   extras.js — Upgrade Calculator + Baggage Calculator tabs.
   Both are Vietnam Airlines-only and fully public (no login): route
   dropdowns come straight from the bundled VN routes cache (the same
   airlineOriginsMap('VN') data Award Search uses — zero extra API calls),
   and the estimates hit the public /api/upgrade/* and /api/baggage/*
   proxies. Load order: after rewards.js (cache helpers) and mileage.js
   (setSelectOptions), before main.js (which creates uDatePicker /
   bDatePicker and wires the nav tabs).
   ========================================================================== */

let upgradeInitDone = false;
let baggageInitDone = false;
let upgradeOptionGroups = []; // /api/upgrade/options data[] — static catalogue

const U_CALC_LABEL = 'Calculate upgrade';
const B_CALC_LABEL = 'Calculate baggage';
let upgradeCalculatedKey = null;
let baggageCalculatedKey = null;
let upgradeIsCalculating = false;
let baggageIsCalculating = false;

function calcParamKey(values){
  return values.map(v=>String(v||'')).join('\u001f');
}
function upgradeCalcKey(){
  return calcParamKey([$('uOrigin').value, $('uDestination').value, $('uDate').value, $('uOption').value]);
}
function baggageCalcKey(){
  return calcParamKey([$('bOrigin').value, $('bDestination').value, $('bDate').value]);
}
function setCalcButtonIdle(btnId, labelId, labelText){
  const btn=$(btnId), label=$(labelId);
  btn.disabled=false;
  btn.classList.remove('is-loading','is-calculated');
  label.textContent=labelText;
}
function setCalcButtonLoading(btnId, labelId, labelText){
  const btn=$(btnId), label=$(labelId);
  btn.disabled=true;
  btn.classList.remove('is-calculated');
  btn.classList.add('is-loading');
  label.textContent=labelText;
}
function setCalcButtonCalculated(btnId, labelId){
  const btn=$(btnId), label=$(labelId);
  btn.disabled=true;
  btn.classList.remove('is-loading');
  btn.classList.add('is-calculated');
  label.textContent='Calculated';
}
function syncUpgradeCalcButton(){
  if(upgradeIsCalculating) return;
  if(upgradeCalculatedKey && upgradeCalculatedKey===upgradeCalcKey()) setCalcButtonCalculated('uCalcBtn','uCalcBtnLabel');
  else setCalcButtonIdle('uCalcBtn','uCalcBtnLabel',U_CALC_LABEL);
}
function syncBaggageCalcButton(){
  if(baggageIsCalculating) return;
  if(baggageCalculatedKey && baggageCalculatedKey===baggageCalcKey()) setCalcButtonCalculated('bCalcBtn','bCalcBtnLabel');
  else setCalcButtonIdle('bCalcBtn','bCalcBtnLabel',B_CALC_LABEL);
}
function markUpgradeParamsChanged(){
  if(upgradeCalculatedKey && upgradeCalculatedKey!==upgradeCalcKey()){
    upgradeCalculatedKey=null;
    $('uResults').innerHTML='';
    setUStatus('');
  }
  syncUpgradeCalcButton();
}
function markBaggageParamsChanged(){
  if(baggageCalculatedKey && baggageCalculatedKey!==baggageCalcKey()){
    baggageCalculatedKey=null;
    $('bResults').innerHTML='';
    setBStatus('');
  }
  syncBaggageCalcButton();
}
function watchCalcParams(ids, onChange){
  ids.forEach(id=>$(id).addEventListener('change', onChange));
}

function setUStatus(msg, type){ const el=$('uStatus'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }
function setBStatus(msg, type){ const el=$('bStatus'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }

/* ---- VN route dropdowns from the bundled cache ---- */
function vnOriginOptionList(){
  return toOptionList(airlineOriginsMap('VN'));
}
function vnDestinationOptionList(originCode){
  const origin = airlineOriginsMap('VN')[originCode];
  return toOptionList(Object.fromEntries(((origin && origin.destinations) || []).map(d=>[d.code, d])));
}
function fillVnRouteSelects(originSel, destSel, statusFn){
  const origins = vnOriginOptionList();
  if(!origins.length){
    setSelectOptions(originSel, '<option value="">Route data unavailable</option>', true);
    statusFn('Vietnam Airlines route data has not loaded (yet) — try reopening this tab in a moment.', 'error');
    return false;
  }
  originSel.innerHTML = '<option value="">Select origin</option>';
  origins.forEach(a=>{
    const opt=document.createElement('option'); opt.value=a.code; opt.textContent=a.label; originSel.appendChild(opt);
  });
  originSel.disabled = false;
  refreshSearchSelect(originSel);
  setSelectOptions(destSel, '<option value="">Select origin first</option>', true);
  return true;
}
function onVnOriginChange(originSel, destSel){
  const origin = originSel.value;
  if(!origin){ setSelectOptions(destSel, '<option value="">Select origin first</option>', true); return; }
  const list = vnDestinationOptionList(origin);
  destSel.innerHTML = list.length ? '<option value="">Select destination</option>'
                                  : '<option value="">No VN destinations from this origin</option>';
  list.forEach(a=>{
    const opt=document.createElement('option'); opt.value=a.code; opt.textContent=a.label; destSel.appendChild(opt);
  });
  destSel.disabled = !list.length;
  refreshSearchSelect(destSel);
}

/* ---- shared: peak-season chip (same look as the award-search estimate) ---- */
function seasonChipHtml(peak){
  if(peak === true)  return '<span class="estimate-season peak">Peak season</span>';
  if(peak === false) return '<span class="estimate-season regular">Regular season</span>';
  return '';
}

/* ==========================================================================
   Upgrade calculator
   ========================================================================== */
async function initUpgradeTab(){
  upgradeInitDone = true;
  const d=new Date(); d.setDate(d.getDate()+1);
  uDatePicker.setValue(d, {silent:true});
  fillVnRouteSelects($('uOrigin'), $('uDestination'), setUStatus);
  // Static catalogue: which fare groups can upgrade into which cabin.
  // Cached server-side for a day; fetched once per page load here.
  try{
    const r=await fetch('/api/upgrade/options');
    const j=await r.json();
    if(!r.ok || j.success===false) throw new Error(j.message||`HTTP ${r.status}`);
    upgradeOptionGroups = j.data||[];
    const sel=$('uOption');
    sel.innerHTML = upgradeOptionGroups.length ? '<option value="">Select upgrade</option>'
                                               : '<option value="">No upgrade options</option>';
    upgradeOptionGroups.forEach(g=>{
      const opt=document.createElement('option');
      opt.value=g.optionUpgradeCode; opt.textContent=g.optionUpgradeName||g.optionUpgradeCode;
      sel.appendChild(opt);
    });
    sel.disabled = !upgradeOptionGroups.length;
    refreshSearchSelect(sel);
  }catch(e){
    setSelectOptions($('uOption'), '<option value="">Failed to load</option>', true);
    setUStatus('Could not load upgrade options: '+e.message, 'error');
  }
}
$('uOrigin').addEventListener('change', ()=>onVnOriginChange($('uOrigin'), $('uDestination')));
watchCalcParams(['uOrigin','uDestination','uDate','uOption'], markUpgradeParamsChanged);

/* ---- carry over a route searched/estimated in Award Search ----
   VN-only (this tab's whole route cache is Vietnam Airlines' own network),
   so a search on any other carrier is simply ignored. Only applies once
   per new search (tracked via routeContextVersion from main.js) — a plain
   tab revisit never clobbers fields the visitor has since edited by hand. */
let upgradeContextVersion = -1;
function applyRouteContextToUpgrade(){
  if(!lastRouteContext || routeContextVersion===upgradeContextVersion) return;
  upgradeContextVersion = routeContextVersion;
  if(lastRouteContext.iata!=='VN') return;
  const {origin, destination, date} = lastRouteContext;
  const originSel=$('uOrigin');
  if([...originSel.options].some(o=>o.value===origin)){
    originSel.value=origin; refreshSearchSelect(originSel);
    onVnOriginChange(originSel, $('uDestination'));
    const destSel=$('uDestination');
    if([...destSel.options].some(o=>o.value===destination)){
      destSel.value=destination; refreshSearchSelect(destSel);
    }
  }
  const parsedDate=dateFromYMD(date);
  if(parsedDate) uDatePicker.setValue(parsedDate);
}

// English fare-group label from the cached catalogue (the estimate response
// may localize its names; upgradeGroupOptionCode is the stable join key).
function upgradeGroupLabel(groupOptionCode, fallback){
  for(const g of upgradeOptionGroups){
    for(const o of (g.options||[])){
      if(o.upgradeGroupOptionCode===groupOptionCode && o.upgradeGroupOptionName) return o.upgradeGroupOptionName;
    }
  }
  return fallback||groupOptionCode||'';
}

function renderUpgradeResult(json, group){
  const data=(json&&json.data)||{};
  const rows=(data.upgradeBookingClassesInfo||[]).filter(x=>x&&x.requiredMiles!=null);
  if(!rows.length){
    $('uResults').innerHTML = '<div class="empty-row" style="margin-top:18px;">No upgrade pricing returned for this route / date / upgrade combination.</div>';
    return;
  }
  // Row tint follows the cabin you'd land in: Business gold, Premium
  // Economy purple — same palette as the award-search cabin cells.
  const target=((group&&group.options&&group.options[0])||{}).destinationCabinClass;
  const rowCls = target==='P' ? 'to-p' : 'to-b';
  $('uResults').innerHTML = `
    <div class="section-title" style="margin-top:22px;">Result</div>
    <p class="muted" style="margin:4px 0 10px;">Estimates are indicative only, valid at the time of calculation.</p>
    <div class="xcalc-head">
      <span class="xcalc-route">${escapeHtml(data.originCityName||data.origin||'')} → ${escapeHtml(data.destinationCityName||data.destination||'')} · ${prettyDate(data.departureDate)}</span>
      ${seasonChipHtml(data.peakSeason)}
    </div>
    <div class="xcalc-sub">${escapeHtml((group&&group.optionUpgradeName)||'Upgrade')}</div>
    ${rows.map(x=>`
      <div class="xrow ${rowCls}">
        <span class="xrow-label">${escapeHtml(upgradeGroupLabel(x.upgradeGroupOptionCode, x.bookingClassGroupCodeName))} (${escapeHtml(x.bookingClassGroup||'')})</span>
        <span class="xrow-miles">${fmtNum(x.requiredMiles)} <small>miles</small></span>
      </div>`).join('')}`;
}

$('uCalcBtn').addEventListener('click', async ()=>{
  const requestKey=upgradeCalcKey();
  if(upgradeCalculatedKey && upgradeCalculatedKey===requestKey) return;
  $('uResults').innerHTML=''; setUStatus('');
  const origin=$('uOrigin').value, destination=$('uDestination').value,
        date=$('uDate').value, code=$('uOption').value;
  if(!origin||!destination||!date||!code){ setUStatus('Fill in all fields before calculating.','error'); return; }
  const group=upgradeOptionGroups.find(g=>g.optionUpgradeCode===code);
  upgradeIsCalculating=true;
  setCalcButtonLoading('uCalcBtn','uCalcBtnLabel','Calculating...');
  let completedOk=false;
  try{
    const r=await fetch('/api/upgrade/estimate',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({origin,destination,departureDate:date,optionUpgradeCode:code}),
    });
    const text=await r.text();
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok||json.success===false){ setUStatus(`Calculation failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'unknown error'}`,'error'); return; }
    renderUpgradeResult(json, group);
    completedOk=true;
  }catch(e){ setUStatus('Network error: '+e.message,'error'); }
  finally{
    upgradeIsCalculating=false;
    if(completedOk && upgradeCalcKey()===requestKey){
      upgradeCalculatedKey=requestKey;
    }else if(completedOk){
      upgradeCalculatedKey=null;
      $('uResults').innerHTML='';
      setUStatus('Fields changed while calculating. Calculate again.','error');
    }
    syncUpgradeCalcButton();
  }
});
/* ==========================================================================
   Baggage calculator
   ========================================================================== */
function initBaggageTab(){
  baggageInitDone = true;
  const d=new Date(); d.setDate(d.getDate()+1);
  bDatePicker.setValue(d, {silent:true});
  fillVnRouteSelects($('bOrigin'), $('bDestination'), setBStatus);
}
$('bOrigin').addEventListener('change', ()=>onVnOriginChange($('bOrigin'), $('bDestination')));
watchCalcParams(['bOrigin','bDestination','bDate'], markBaggageParamsChanged);

/* ---- carry over a route searched/estimated in Award Search (VN only) ---- */
let baggageContextVersion = -1;
function applyRouteContextToBaggage(){
  if(!lastRouteContext || routeContextVersion===baggageContextVersion) return;
  baggageContextVersion = routeContextVersion;
  if(lastRouteContext.iata!=='VN') return;
  const {origin, destination, date} = lastRouteContext;
  const originSel=$('bOrigin');
  if([...originSel.options].some(o=>o.value===origin)){
    originSel.value=origin; refreshSearchSelect(originSel);
    onVnOriginChange(originSel, $('bDestination'));
    const destSel=$('bDestination');
    if([...destSel.options].some(o=>o.value===destination)){
      destSel.value=destination; refreshSearchSelect(destSel);
    }
  }
  const parsedDate=dateFromYMD(date);
  if(parsedDate) bDatePicker.setValue(parsedDate);
}

function renderBaggageResult(json){
  const results=((json&&json.data)||{}).pricingResults||[];
  const first=results[0]||{};
  const items=(first.ssrAwardItems||[]).filter(x=>x&&x.point!=null);
  if(!items.length){
    $('bResults').innerHTML = '<div class="empty-row" style="margin-top:18px;">No excess-baggage packages are redeemable on this route / date.</div>';
    return;
  }
  $('bResults').innerHTML = `
    <div class="section-title" style="margin-top:22px;">Result</div>
    <p class="muted" style="margin:4px 0 10px;">Estimates are indicative only, valid at the time of calculation.</p>
    <div class="xcalc-head">
      <span class="xcalc-route">${escapeHtml(first.originCityName||'')} → ${escapeHtml(first.destinationCityName||'')} · ${prettyDate(first.departureDate)}</span>
    </div>
    ${items.map(x=>`
      <div class="xrow bag">
        <span class="xrow-label">${escapeHtml(x.ssrPackageName||x.ssrPackageCode||'Package')}</span>
        <span class="xrow-miles">${fmtNum(x.point)} <small>miles</small></span>
      </div>`).join('')}`;
}

$('bCalcBtn').addEventListener('click', async ()=>{
  const requestKey=baggageCalcKey();
  if(baggageCalculatedKey && baggageCalculatedKey===requestKey) return;
  $('bResults').innerHTML=''; setBStatus('');
  const origin=$('bOrigin').value, destination=$('bDestination').value, date=$('bDate').value;
  if(!origin||!destination||!date){ setBStatus('Fill in all fields before calculating.','error'); return; }
  baggageIsCalculating=true;
  setCalcButtonLoading('bCalcBtn','bCalcBtnLabel','Calculating...');
  let completedOk=false;
  try{
    const r=await fetch('/api/baggage/estimate',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({origin,destination,departureDate:date}),
    });
    const text=await r.text();
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok||json.success===false){ setBStatus(`Calculation failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'unknown error'}`,'error'); return; }
    renderBaggageResult(json);
    completedOk=true;
  }catch(e){ setBStatus('Network error: '+e.message,'error'); }
  finally{
    baggageIsCalculating=false;
    if(completedOk && baggageCalcKey()===requestKey){
      baggageCalculatedKey=requestKey;
    }else if(completedOk){
      baggageCalculatedKey=null;
      $('bResults').innerHTML='';
      setBStatus('Fields changed while calculating. Calculate again.','error');
    }
    syncBaggageCalcButton();
  }
});
