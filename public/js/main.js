/* ==========================================================================
   main.js — top-level navigation, theme toggle, and app bootstrap.
   Runs last: everything it wires up is defined in the earlier modules.
   ========================================================================== */

/* ---- cross-tab route context ----
   When a route is searched/estimated in Award Search (By airline mode),
   its airline+origin+destination+date are broadcast here so the other
   calculator tabs can carry it over instead of making the visitor retype
   it. Consumers (mileage.js, extras.js) track the version number they've
   last applied, so a tab only re-syncs once per *new* search — revisiting a
   tab without a new search in between never clobbers fields the visitor
   has since edited by hand there.
   By-airport searches have no single operating airline to carry over, so
   they don't call this. */
let lastRouteContext = null; // {iata, origin, destination, date}
let routeContextVersion = 0;
function setRouteContext(ctx){
  lastRouteContext = ctx;
  routeContextVersion++;
}

/* ---- top-level nav tabs ---- */
const TAB_IDS = { member:'tabMember', mileage:'tabMileage', rewards:'tabRewards' };
async function showTab(tab){
  Object.entries(TAB_IDS).forEach(([name,id])=>{
    $(id).style.display = name===tab ? '' : 'none';
  });
  $('tabProfile').style.display = 'none';
  document.querySelectorAll('#topTabs button').forEach(b=>b.classList.toggle('active', b.dataset.tab===tab));
  if(tab==='mileage'){ if(!mileageInitDone) await initMileageTab(); applyRouteContextToMileage(); }
  // Redeem Miles hosts the upgrade/baggage calculators as sub-sections —
  // hand off so the active one picks up any newly searched route.
  if(tab==='rewards') onRewardsTabShown();
  if(tab==='member') initMemberTab();
}
document.querySelectorAll('#topTabs button').forEach(b=>{
  b.addEventListener('click', ()=>showTab(b.dataset.tab));
});

// Brand acts as a home button: back to the default (My Lotusmiles) tab.
$('brandHome').addEventListener('click', ()=>{ showTab('member'); window.scrollTo({top:0}); });

/* ---- profile page (reached via the topbar avatar or "See all" activity
   link — not one of the top-level nav tabs, so none of them shows active
   while it's open) ---- */
function showProfile(subtab){
  Object.values(TAB_IDS).forEach(id=>{ $(id).style.display = 'none'; });
  document.querySelectorAll('#topTabs button').forEach(b=>b.classList.remove('active'));
  $('tabProfile').style.display = '';
  const tab = subtab==='activity' ? 'activity' : 'profile';
  document.querySelectorAll('#profileTabs button').forEach(b=>b.classList.toggle('active', b.dataset.ptab===tab));
  $('memberActivity').style.display = tab==='activity' ? '' : 'none';
  $('memberProfile').style.display  = tab==='profile'  ? '' : 'none';
  if(tab==='activity' && token()) initTransactionsTab();
  window.scrollTo({top:0});
}
document.querySelectorAll('#profileTabs button').forEach(b=>{
  b.addEventListener('click', ()=>showProfile(b.dataset.ptab));
});
$('profileBackLink').addEventListener('click', (e)=>{ e.preventDefault(); showTab('member'); });
$('seeAllActivityLink').addEventListener('click', (e)=>{ e.preventDefault(); showProfile('activity'); });

/* ---- footer "Security & privacy details" toggle ---- */
$('verifyToggle').addEventListener('click', ()=>{
  const btn = $('verifyToggle'), panel = $('verifyPanel');
  const open = btn.getAttribute('aria-expanded') !== 'true';
  btn.setAttribute('aria-expanded', String(open));
  panel.classList.toggle('open', open);
});

/* ---- date pickers ---- */
const departureDatePicker = createDatePicker('departureDate', { min: ()=>new Date() });
const mDatePicker = createDatePicker('mDate', { min: ()=>new Date() });
const uDatePicker = createDatePicker('uDate', { min: ()=>new Date() });
const bDatePicker = createDatePicker('bDate', { min: ()=>new Date() });

/* ---- bootstrap ---- */
(async function init(){
  loadCarrierPriority();
  enhanceAllSearchableSelects();
  // Compact pill dropdowns (no search) so these match the Airlines /
  // Carrier priority buttons instead of using native selects.
  enhanceSelect($('maxStops'),   { title:'Max stops',   search:false, pill:true, width:220 });
  enhanceSelect($('minLayover'), { title:'Min layover', search:false, pill:true, width:220 });
  enhanceSelect($('maxLayover'), { title:'Max layover', search:false, pill:true, width:220 });
  initAirlineFilterPanel();
  initPriorityPanel();
  setAuthMethod('email');

  const tomorrow=new Date(); tomorrow.setDate(tomorrow.getDate()+1);
  departureDatePicker.setValue(tomorrow, {silent:true});
  $('departureDate').addEventListener('change', markResultsStale);

  await loadAirlines();
  await loadRoutesCache();
  applyMode();

  // Landing view: the member page (it shows a sign-in prompt when no token).
  showTab('member');

  loadDeploymentProvenance();
})();

/* ---- deployment provenance (footer trust section) ----
   Fetches the exact commit this deployment is running from Vercel's
   auto-injected git env vars (see /api/version), so the "we don't store
   your data" claim above it isn't just a claim -- a visitor can click
   through to the exact source on GitHub. Fails silently (empty line) if
   unavailable, e.g. local dev with no git env vars, or a network hiccup --
   never blocks anything else on the page. */
async function loadDeploymentProvenance(){
  const el = $('trustBuild');
  if(!el) return;
  try{
    const r = await fetch('/api/version');
    const j = await r.json();
    if(!r.ok || !j.commit){ el.textContent=''; return; }
    const short = j.commit.slice(0,7);
    if(j.repoOwner && j.repoSlug){
      const url = `https://github.com/${encodeURIComponent(j.repoOwner)}/${encodeURIComponent(j.repoSlug)}/commit/${encodeURIComponent(j.commit)}`;
      el.innerHTML = `Running commit <a href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(short)}</a> — verify this exact deployment matches the audited source.`;
    }else{
      el.textContent = `Running commit ${short}.`;
    }
  }catch(e){ el.textContent=''; }
}
