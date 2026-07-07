/* ==========================================================================
   auth.js — session token + sign-in modal.
   The bearer token lives only in this tab's memory (never persisted); every
   other module reads it through token().
   ========================================================================== */

let sessionToken = '';
let authMethod = 'email'; // email | phone | bsv | token
let connectedMemberNumber = '';
function token(){ return sessionToken; }

/* ---- admin (developer tools) visibility ----
   The server decides who is admin (GET /api/admin/check compares the
   signed-in account's membership number against the ADMIN_MEMBER_ID env
   var, server-side). The body class only shows/hides the dev-tools UI —
   the dev endpoints themselves are gated on the server, so hiding here is
   purely cosmetic. */
async function refreshAdminStatus(){
  document.body.classList.remove('is-admin');
  if(!token()) return;
  try{
    const r = await fetch('/api/admin/check', { headers: {'X-Auth-Token': token()} });
    const j = await r.json();
    if(j && j.admin) document.body.classList.add('is-admin');
  }catch(e){ /* stay hidden */ }
}

// Thrown by callSearch() whenever the API responds 401, so an expired token
// can be handled identically (bubble up, stop the in-flight work, prompt
// re-login) wherever it happens.
class AuthExpiredError extends Error {}

function setAuthStatus(msg, type){ const el=$('authStatus'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }

function formatMemberNumber(no){
  return String(no||'').replace(/\s+/g,'').replace(/(\d{4})(?=\d)/g,'$1 ').trim();
}

function setConnectedMemberNumber(no){
  connectedMemberNumber = no ? formatMemberNumber(no) : '';
  if(token()) setConn(true);
}

const APP_TIER_CLASSES = ['tier-register','tier-silver','tier-titanium','tier-gold','tier-platinum','tier-million'];
function setAppTierClass(tierClass){
  document.body.classList.remove(...APP_TIER_CLASSES);
  if(APP_TIER_CLASSES.includes(tierClass)) document.body.classList.add(tierClass);
}

// Initials for the topbar avatar circle, derived from the member's real
// name once profile data has loaded (member.js calls setAvatarName after
// renderMemberPage). Falls back to a neutral mark before that data arrives.
function setAvatarName(name){
  const el = $('avatarCircle');
  if(!el) return;
  const initials = String(name||'').trim().split(/\s+/).filter(Boolean).slice(-2).map(w=>w[0]).join('').toUpperCase();
  el.textContent = initials || '—';
}

function setConn(ok){
  const btn = $('navAvatar');
  if(btn) btn.classList.toggle('signed-in', ok);
  if(!ok){
    connectedMemberNumber = '';
    setAppTierClass('');
    setAvatarName('');
  }
}

/* ---- auth modal ----
   pendingAction remembers *why* the modal was opened (a blocked search, a
   blocked sync, or the member page needing data) so authSuccess() can
   automatically resume that action once sign-in succeeds, instead of
   leaving the user to notice and re-click it. */
let pendingAction = null; // null | 'search' | 'member'
let authCloseTimer = null;

// Modules register interest in auth changes (e.g. member page reloads its
// data after a re-login) without auth.js needing to know about them.
const authListeners = [];
function onAuthChanged(cb){ authListeners.push(cb); }

function openAuthModal(pending){
  clearTimeout(authCloseTimer);
  pendingAction = pending || null;
  $('authTitle').textContent = pendingAction ? 'Sign in to continue' : 'Account connection';
  $('logoutRow').style.display = token() ? '' : 'none';
  $('authModal').classList.remove('closing');
  $('authModal').classList.add('open');
}

// Sign out: forget the in-memory token and let every module react (the
// member page falls back to its sign-in prompt, search prompts on next use).
function logout(){
  sessionToken = '';
  document.body.classList.remove('is-admin');
  setConn(false);
  closeAuthModal();
  setAuthStatus('');
  authListeners.forEach(cb=>{ try{ cb(); }catch(e){} });
}
function closeAuthModal(){
  const modal = $('authModal');
  pendingAction = null;
  clearTimeout(authCloseTimer);
  if(!modal.classList.contains('open')){
    modal.classList.remove('closing');
    return;
  }
  modal.classList.remove('open');
  modal.classList.add('closing');
  authCloseTimer = setTimeout(()=>modal.classList.remove('closing'), 190);
}
function authSuccess(){
  setConn(true);
  refreshAdminStatus();
  const resume = pendingAction;
  closeAuthModal();
  authListeners.forEach(cb=>{ try{ cb(); }catch(e){} });
  if(resume==='search' && typeof resumePendingSearch==='function'){
    // rewards.js decides how to resume: by-airline goes straight to the
    // live availability search (the Search button only estimates now),
    // by-airport re-fires the Search button after re-arming it.
    resumePendingSearch();
  }
  // 'member' needs no explicit resume: the member module's onAuthChanged
  // listener reloads its data whenever a sign-in succeeds.
}

/* ---- sign-out confirmation ---- */
function openConfirmLogout(){
  $('confirmModal').classList.remove('closing');
  $('confirmModal').classList.add('open');
}
function closeConfirmLogout(){
  const modal = $('confirmModal');
  if(!modal.classList.contains('open')) return;
  modal.classList.remove('open');
  modal.classList.add('closing');
  setTimeout(()=>modal.classList.remove('closing'), 190);
}
$('confirmLogoutBtn').addEventListener('click', ()=>{ closeConfirmLogout(); logout(); });
$('confirmCancelBtn').addEventListener('click', closeConfirmLogout);
$('confirmModal').addEventListener('click', (e)=>{ if(e.target === $('confirmModal')) closeConfirmLogout(); });

$('navAvatar').addEventListener('click', () => {
  if(token()){
    if(typeof showProfile === 'function') showProfile('profile');
    return;
  }
  openAuthModal(null);
});
$('logoutBtn').addEventListener('click', openConfirmLogout);
$('modalClose').addEventListener('click', closeAuthModal);
$('authModal').addEventListener('click', (e)=>{ if(e.target === $('authModal')) closeAuthModal(); });
document.addEventListener('keydown', (e)=>{
  if(e.key!=='Escape') return;
  if($('confirmModal').classList.contains('open')) closeConfirmLogout();
  else if($('authModal').classList.contains('open')) closeAuthModal();
});

/* ---- auth method tabs (email / phone / bsv / token) ---- */
function setAuthMethod(m){
  authMethod = m;
  document.querySelectorAll('#authTabs .chip').forEach(c=>c.classList.toggle('sel', c.dataset.method===m));
  $('emailField').style.display    = m==='email' ? '' : 'none';
  $('phoneField').style.display    = m==='phone' ? '' : 'none';
  $('bsvField').style.display      = m==='bsv'   ? '' : 'none';
  $('tokenField').style.display    = m==='token' ? '' : 'none';
  // Bearer-token sign-in skips /api/login entirely, so there's no password
  // to collect for it.
  $('passwordField').style.display = m==='token' ? 'none' : '';
  // Disable (not just hide) the inactive inputs: browsers skip disabled
  // fields when autofilling, so the saved email can no longer end up inside
  // the frequent-flyer membership-number box.
  $('loginEmail').disabled = m!=='email';
  $('loginPhone').disabled = m!=='phone';
  $('phoneCode').disabled  = m!=='phone';
  $('loginCard').disabled  = m!=='bsv';
  $('loginPass').disabled  = m==='token';
  $('loginToken').disabled = m!=='token';
  $('loginBtn').textContent = m==='token' ? 'Sign in with token' : 'Sign in';
  $('loginNote').textContent = m==='token'
    ? "Used only in this tab's memory, exactly like a password sign-in — never sent anywhere but Vietnam Airlines' API, never stored."
    : 'Forwarded to Vietnam Airlines for this one request — never saved to disk.';
  setAuthStatus('');
}
document.querySelectorAll('#authTabs .chip').forEach(b=>{
  b.addEventListener('click', ()=> setAuthMethod(b.dataset.method));
});

// country dial codes for the phone-login dropdown
const COUNTRY_CODES = [
  ['Vietnam','84'],['United States / Canada','1'],['United Kingdom','44'],['Australia','61'],
  ['China','86'],['Hong Kong','852'],['Taiwan','886'],['Japan','81'],['South Korea','82'],
  ['Singapore','65'],['Malaysia','60'],['Thailand','66'],['Indonesia','62'],['Philippines','63'],
  ['Cambodia','855'],['Laos','856'],['Myanmar','95'],['India','91'],['France','33'],['Germany','49'],
  ['Netherlands','31'],['Italy','39'],['Spain','34'],['Russia','7'],['United Arab Emirates','971'],
  ['Qatar','974'],['New Zealand','64'],['Switzerland','41'],['Sweden','46'],['Belgium','32'],
];
(function fillCountryCodes(){
  const sel=$('phoneCode');
  COUNTRY_CODES.forEach(([name,code])=>{
    const opt=document.createElement('option');
    opt.value=code; opt.textContent=`${name} (+${code})`;
    if(code==='84') opt.selected=true;
    sel.appendChild(opt);
  });
})();

// Bearer-token sign-in: no /api/login round trip — the pasted token is used
// directly, exactly like the one email/phone/bsv sign-in produces. A quick
// probe call confirms it's actually accepted before closing the modal, so a
// stale/garbage token gets a clear error instead of a silent later failure.
async function signInWithToken(){
  const tok = $('loginToken').value.trim();
  if(!tok){ setAuthStatus('Paste a bearer token first.','error'); return; }
  setAuthStatus(''); $('loginBtn').disabled=true;
  try{
    const r = await fetch('/api/member/summary?refresh=1', { headers: {'X-Auth-Token': tok} });
    const text = await r.text(); renderDebugJson($('debugRes'), text);
    if(r.status===401){ setAuthStatus('That token was rejected (missing, malformed, or expired).','error'); return; }
    if(!r.ok){ setAuthStatus(`Token check failed (HTTP ${r.status}). See developer tools.`,'error'); return; }
    sessionToken = tok;
    authSuccess();
  }catch(e){ setAuthStatus('Network error: '+e.message,'error'); }
  finally{ $('loginBtn').disabled=false; }
}

$('loginBtn').addEventListener('click', async ()=>{
  if(authMethod==='token'){ signInWithToken(); return; }

  const password=$('loginPass').value;
  let username='', phoneCode='';
  if(authMethod==='email')      username=$('loginEmail').value.trim();
  else if(authMethod==='phone'){ username=$('loginPhone').value.trim(); phoneCode=$('phoneCode').value; }
  else if(authMethod==='bsv')    username=$('loginCard').value.trim();
  const fieldName = authMethod==='email'?'email' : authMethod==='phone'?'phone number' : 'membership number';
  if(!username||!password){ setAuthStatus(`Enter your ${fieldName} and password.`,'error'); return; }

  setAuthStatus(''); $('loginBtn').disabled=true;
  try{
    const r=await fetch('/api/login',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ username, password, phoneCode, type: authMethod })
    });
    const text=await r.text(); renderDebugJson($('debugRes'), text);
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok || json.success===false){
      setAuthStatus(`Sign-in failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'see developer tools'}`,'error'); return;
    }
    sessionToken=json.token||'';
    if(!sessionToken){ setAuthStatus('Signed in, but no token was returned — check developer tools.','error'); return; }
    authSuccess();
  }catch(e){ setAuthStatus('Network error: '+e.message,'error'); }
  finally{ $('loginBtn').disabled=false; }
});
