/* ========================================================================== 
   auth.js - session cookie + sign-in modal.
   Credentials are submitted only to the same-origin proxy. The browser never
   stores or reads the upstream bearer token; the server keeps it in an
   HttpOnly session cookie for API calls.
   ========================================================================== */

let sessionActive = false;
let authMethod = 'email'; // email | phone | bsv | token
let connectedMemberNumber = '';
function token(){ return sessionActive; }

// Thrown by callSearch() whenever the API responds 401, so an expired session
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

function setConn(ok){
  sessionActive = !!ok;
  $('connDot').className = 'dot' + (sessionActive ? ' ok' : '');
  $('connText').textContent = sessionActive ? (connectedMemberNumber || 'Signed in') : 'Not signed in';
  $('topLogoutBtn').style.display = sessionActive ? '' : 'none';
  if(!sessionActive){
    connectedMemberNumber = '';
    setAppTierClass('');
  }
}

async function refreshSessionState(){
  try{
    const r = await fetch('/api/session', { cache:'no-store', credentials:'same-origin' });
    const j = await r.json().catch(()=>({}));
    setConn(!!(r.ok && j.authenticated));
  }catch(e){
    setConn(false);
  }
  return sessionActive;
}

/* ---- auth modal ----
   pendingAction remembers why the modal was opened (a blocked search, sync,
   or member page load) so authSuccess() can resume that action after sign-in. */
let pendingAction = null; // null | 'search' | 'sync' | 'member'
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

// Sign out: expire the HttpOnly session cookie and let every module react.
async function logout(){
  try{ await fetch('/api/logout', { method:'POST', credentials:'same-origin' }); }catch(e){}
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
  const resume = pendingAction;
  closeAuthModal();
  authListeners.forEach(cb=>{ try{ cb(); }catch(e){} });
  if(resume==='search') $('searchBtn').click();
  else if(resume==='sync') $('syncRoutesBtn').click();
  // 'member' needs no explicit resume: the member module's onAuthChanged
  // listener reloads its data whenever a sign-in succeeds.
}
$('connPill').addEventListener('click', () => {
  if(token()){
    if(typeof showTab === 'function') showTab('member');
    return;
  }
  openAuthModal(null);
});
$('topLogoutBtn').addEventListener('click', logout);
$('logoutBtn').addEventListener('click', logout);
$('modalClose').addEventListener('click', closeAuthModal);
$('authModal').addEventListener('click', (e)=>{ if(e.target === $('authModal')) closeAuthModal(); });
document.addEventListener('keydown', (e)=>{ if(e.key==='Escape' && $('authModal').classList.contains('open')) closeAuthModal(); });

/* ---- auth method tabs (email / phone / bsv / token) ---- */
function setAuthMethod(m){
  authMethod = m;
  document.querySelectorAll('#authTabs .chip').forEach(c=>c.classList.toggle('sel', c.dataset.method===m));
  const isToken = m==='token';
  $('loginForms').style.display = isToken ? 'none' : '';
  $('tokenForm').style.display  = isToken ? '' : 'none';
  $('emailField').style.display = m==='email' ? '' : 'none';
  $('phoneField').style.display = m==='phone' ? '' : 'none';
  $('bsvField').style.display   = m==='bsv'   ? '' : 'none';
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

$('toggleToken').addEventListener('click', ()=>{
  const t=$('token'); t.type = t.type==='password'?'text':'password';
  $('toggleToken').textContent = t.type==='password'?'Show':'Hide';
});

$('loginBtn').addEventListener('click', async ()=>{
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
      method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',
      body:JSON.stringify({ username, password, phoneCode, type: authMethod })
    });
    const text=await r.text(); renderDebugJson($('debugRes'), text);
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok || json.success===false){
      setAuthStatus(`Sign-in failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'try again'}`,'error'); return;
    }
    $('loginPass').value='';
    authSuccess();
  }catch(e){ setAuthStatus('Network error: '+e.message,'error'); }
  finally{ $('loginBtn').disabled=false; }
});

// "Use token" submits the pasted bearer token once, then the server stores it
// behind an HttpOnly session cookie for future same-origin API calls.
$('useTokenBtn').addEventListener('click', async ()=>{
  const t=$('token').value.trim();
  if(!t){ setAuthStatus('Paste a token first.','error'); return; }
  setAuthStatus(''); $('useTokenBtn').disabled=true;
  try{
    const r=await fetch('/api/session',{
      method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',
      body:JSON.stringify({ token:t })
    });
    const text=await r.text(); renderDebugJson($('debugRes'), text);
    let json; try{json=JSON.parse(text);}catch{json={};}
    if(!r.ok || json.success===false){
      setAuthStatus(`Token setup failed${r.status?` (HTTP ${r.status})`:''}: ${json.message||'try again'}`,'error'); return;
    }
    $('token').value='';
    authSuccess();
  }catch(e){ setAuthStatus('Network error: '+e.message,'error'); }
  finally{ $('useTokenBtn').disabled=false; }
});