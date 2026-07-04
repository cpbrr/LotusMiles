/* ==========================================================================
   main.js — top-level navigation, theme toggle, and app bootstrap.
   Runs last: everything it wires up is defined in the earlier modules.
   ========================================================================== */

/* ---- top-level nav tabs ---- */
const TAB_IDS = { member:'tabMember', rewards:'tabRewards', mileage:'tabMileage', upgrade:'tabUpgrade', baggage:'tabBaggage' };
function showTab(tab){
  Object.entries(TAB_IDS).forEach(([name,id])=>{
    $(id).style.display = name===tab ? '' : 'none';
  });
  document.querySelectorAll('#topTabs button').forEach(b=>b.classList.toggle('active', b.dataset.tab===tab));
  if(tab==='mileage' && !mileageInitDone) initMileageTab();
  if(tab==='upgrade' && !upgradeInitDone) initUpgradeTab();
  if(tab==='baggage' && !baggageInitDone) initBaggageTab();
  if(tab==='member') initMemberTab();
}
document.querySelectorAll('#topTabs button').forEach(b=>{
  b.addEventListener('click', ()=>showTab(b.dataset.tab));
});

// Brand acts as a home button: back to the default (My Lotusmiles) tab.
$('brandHome').addEventListener('click', ()=>{ showTab('member'); window.scrollTo({top:0}); });

/* ---- theme ---- */
initTheme();
$('themeBtn').addEventListener('click', toggleTheme);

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
})();
