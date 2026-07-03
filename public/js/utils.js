/* ==========================================================================
   utils.js — tiny shared helpers with no app-specific state.
   Load order: utils → components → auth → rewards → mileage → member → main.
   All files share the global scope (plain scripts, no modules) since this is
   a small local tool served from one origin.
   ========================================================================== */

const $ = (id) => document.getElementById(id);

function escapeHtml(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

function fmtNum(n){
  if(n==null || n==='' || isNaN(Number(n))) return '—';
  return Number(n).toLocaleString('en-US');
}

/* ---- theme ---- */
// Light is the default (VNA-style navy + gold); dark is opt-in and persisted.
const THEME_STORAGE_KEY = 'lmh-theme';
function applyTheme(theme){
  if(theme === 'dark') document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  const btn = $('themeBtn');
  if(btn) btn.textContent = theme === 'dark' ? '☀' : '☾';
}
function initTheme(){
  let saved = null;
  try{ saved = localStorage.getItem(THEME_STORAGE_KEY); }catch(e){}
  applyTheme(saved === 'dark' ? 'dark' : 'light');
}
function toggleTheme(){
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try{ localStorage.setItem(THEME_STORAGE_KEY, next); }catch(e){}
  applyTheme(next);
}

/* ---- debug panel JSON pretty-printing / syntax highlighting ---- */
function syntaxHighlightJson(text){
  let obj;
  try{ obj = JSON.parse(text); }
  catch{ return escapeHtml(text); }
  const escaped = escapeHtml(JSON.stringify(obj, null, 2));
  return escaped.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      let cls = 'jnum';
      if(/^"/.test(match)) cls = /:$/.test(match) ? 'jkey' : 'jstr';
      else if(/true|false/.test(match)) cls = 'jbool';
      else if(/null/.test(match)) cls = 'jnull';
      return `<span class="${cls}">${match}</span>`;
    }
  );
}
// Renders raw response/request text into a <pre> debug element, pretty-printed
// and color-highlighted when it's valid JSON, falling back to plain escaped
// text otherwise.
function renderDebugJson(el, text){
  if(text == null || text === ''){ el.textContent = '—'; return; }
  el.innerHTML = syntaxHighlightJson(text);
}

/* ---- sync progress bars ---- */
// The actual sync (POST /api/sync-routes or /api/mileage/sync) is one long
// blocking request, so this polls a small in-memory progress endpoint on the
// server (updated as the sync loop runs, one airline/carrier at a time) to
// drive a real progress bar rather than a fake animated one.
function startProgressPoll(progressUrl, ids){
  const wrap=$(ids.wrap), fill=$(ids.fill), label=$(ids.label), pct=$(ids.pct);
  wrap.style.display=''; fill.style.width='0%'; fill.classList.remove('done');
  label.textContent='Starting…'; pct.textContent='0%';
  async function poll(){
    try{
      const r=await fetch(progressUrl);
      const p=await r.json();
      const total=p.total||0, current=Math.min(p.current||0,total);
      const pctVal=total?Math.round((current/total)*100):0;
      fill.style.width=pctVal+'%';
      pct.textContent=pctVal+'%';
      label.textContent=p.currentLabel?`${p.currentLabel} (${current}/${total})`:`${current}/${total}`;
    }catch(e){ /* transient poll error -- ignore, next tick retries */ }
  }
  poll();
  const timer=setInterval(poll,400);
  return {
    stop(){ clearInterval(timer); },
    finish(){ fill.style.width='100%'; fill.classList.add('done'); pct.textContent='100%'; },
    hide(){ setTimeout(()=>{ wrap.style.display='none'; }, 700); },
  };
}

// Client-driven variant: the by-airport search has no server-side job to
// poll -- it's a sequence of fetches driven entirely from the browser -- so
// progress here is just "how many of the N candidate paths have finished",
// updated directly by the caller after each one instead of polled from a URL.
function startClientProgress(ids, total){
  const wrap=$(ids.wrap), fill=$(ids.fill), label=$(ids.label), pct=$(ids.pct);
  wrap.style.display=''; fill.style.width='0%'; fill.classList.remove('done');
  label.textContent = total ? `0/${total}` : 'Starting…'; pct.textContent='0%';
  return {
    update(current, currentLabel){
      const pctVal=total?Math.round((current/total)*100):0;
      fill.style.width=pctVal+'%';
      pct.textContent=pctVal+'%';
      label.textContent = currentLabel ? `${currentLabel} (${current}/${total})` : `${current}/${total}`;
    },
    finish(){ fill.style.width='100%'; fill.classList.add('done'); pct.textContent='100%'; },
    hide(){ setTimeout(()=>{ wrap.style.display='none'; }, 700); },
  };
}

/* ---- abortable sleep ---- */
// Lets a cancelled search break out of the throttling delay between calls
// immediately instead of waiting it out.
function sleep(ms, signal){
  return new Promise((resolve, reject)=>{
    if(signal && signal.aborted){ reject(new DOMException('Aborted','AbortError')); return; }
    const t=setTimeout(resolve, ms);
    if(signal) signal.addEventListener('abort', ()=>{ clearTimeout(t); reject(new DOMException('Aborted','AbortError')); }, {once:true});
  });
}

/* ---- time & date helpers ---- */
function splitDT(s){ if(!s)return[null,null]; const [d,t]=s.split(' '); return [d,t]; }
function bigTime(s){ const [,t]=splitDT(s); return t?t.slice(0,5):''; }
function dayLabel(s){
  const [d]=splitDT(s); if(!d)return'';
  const [y,m,dd]=d.split('-'); const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${parseInt(dd,10)} ${months[parseInt(m,10)-1]}`;
}
function parseApiTime(s){ if(!s)return null; const [d,t]=splitDT(s); const [y,m,dd]=(d||'').split('-').map(Number); const [hh,mm,ss]=(t||'0:0:0').split(':').map(Number); if(!y||!m||!dd)return null; return new Date(y,m-1,dd,hh||0,mm||0,ss||0); }
function durationStr(min){ if(!isFinite(min)||min<0)return''; const h=Math.floor(min/60),m=Math.round(min%60); return `${h}h ${m}m`; }
function travelTime(dep,arr){ const a=parseApiTime(dep),b=parseApiTime(arr); if(!a||!b)return''; return durationStr((b-a)/60000); }
function layoverTime(prevArr,nextDep){ const a=parseApiTime(prevArr),b=parseApiTime(nextDep); if(!a||!b)return''; return durationStr((b-a)/60000); }

function addDaysToDateStr(dateStr, days){
  const [y,m,d]=dateStr.split('-').map(Number);
  const dt=new Date(y,m-1,d+days);
  return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
}
function dateKeyFromDate(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }

// "2026-07-31" or "31/07/2026" → "31 Jul 2026" (member/booking data mixes
// both formats depending on the endpoint).
function prettyDate(s){
  if(!s) return '—';
  const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  let y,m,d;
  if(/^\d{4}-\d{2}-\d{2}/.test(s)){ [y,m,d]=s.slice(0,10).split('-').map(Number); }
  else if(/^\d{2}\/\d{2}\/\d{4}$/.test(s)){ [d,m,y]=s.split('/').map(Number); }
  else return s;
  return `${d} ${months[m-1]} ${y}`;
}
// "2026-07-27T00:25" → {date:"27 Jul", time:"00:25"}
function splitIsoDT(s){
  if(!s) return {date:'—', time:''};
  const [d,t]=s.split('T');
  return { date: prettyDate(d), time: (t||'').slice(0,5) };
}
