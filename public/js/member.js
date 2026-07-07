/* ==========================================================================
   member.js — "My Lotusmiles" dashboard (card, balance, tier status,
   upcoming journeys, latest-activity preview) and the separate Profile page
   (Miles Activity full history + Profile & Account details), reached via
   the topbar avatar or the dashboard's "See all" activity link.

   Data sources (all proxied by server.py, cached there for a few minutes):
     /api/member/summary           account summary + qualifying progress
     /api/member/profile           personal / contact / document info
     /api/member/upcoming-flights  bookings for the journey cards
     /api/booking/{pnr}(?lastName) full reservation, loaded on card click
     /api/booking/{pnr}/baggage    baggage allowance, loaded on card click
   ========================================================================== */

let memberData = { summary: null, profile: null, upcoming: null };
let memberLoaded = false;
let memberLoading = false;

const TIER_NAMES = { R:'Register', S:'Silver', T:'Titanium', G:'Gold', P:'Platinum', M:'Million Miler' };
function tierName(code, fallback){ return TIER_NAMES[code] || fallback || code || '—'; }
function groupMemberNo(no){ return String(no||'').replace(/(\d{4})(?=\d)/g,'$1 '); }

function setMemberStatus(msg, type){ const el=$('memberStatus'); el.textContent=msg||''; el.className='status'+(type?' '+type:''); }

async function fetchMemberJson(url){
  const r = await fetch(url, { headers: {'X-Auth-Token': token()} });
  if(r.status===401) throw new AuthExpiredError('Session expired');
  const j = await r.json().catch(()=>({}));
  if(!r.ok || j.success===false){
    const err = new Error(j.message || `HTTP ${r.status}`);
    err.status = r.status;
    err.payload = j;
    throw err;
  }
  return j;
}

function isExpectedNoUpcomingFlightsError(e){
  return e && e.status===400;
}

function showMemberSignin(){
  $('memberSignin').style.display='';
  $('memberWelcome').style.display='none';
  $('memberLayout').style.display='none';
}
function showMemberLayout(){
  $('memberSignin').style.display='none';
  $('memberWelcome').style.display='';
  $('memberLayout').style.display='';
}

function renderMemberSkeleton(){
  $('memberCard').innerHTML = '<div class="skel" style="height:170px;border-radius:18px;"></div>';
  $('memberBalance').innerHTML = '<div class="skel" style="height:120px;margin-top:28px;"></div>';
  $('memberStatusPanel').innerHTML = '<div class="skel" style="height:110px;"></div>';
  $('memberFlights').innerHTML = '<div class="skel" style="height:120px;flex:1;"></div><div class="skel" style="height:120px;flex:1;"></div>';
  $('memberActivityPreview').innerHTML = '<div class="skel" style="height:44px;margin-bottom:8px;"></div>'.repeat(3);
  $('memberExtra').innerHTML = '<div class="skel" style="height:120px;"></div>';
  $('memberProfile').innerHTML = '<div class="skel" style="height:300px;"></div>';
}

// Entry point: called on tab switch, sign-in, and manual refresh.
async function initMemberTab(forceRefresh){
  if(!token()){ showMemberSignin(); return; }
  showMemberLayout();
  if(memberLoaded && !forceRefresh) return;
  if(memberLoading) return;
  memberLoading = true;
  setMemberStatus('');
  renderMemberSkeleton();
  const q = forceRefresh ? '?refresh=1' : '';
  try{
    const [summary, profile, upcoming] = await Promise.all([
      fetchMemberJson('/api/member/summary'+q),
      fetchMemberJson('/api/member/profile'+q),
      fetchMemberJson('/api/member/upcoming-flights'+q).catch(e=>{
        if(isExpectedNoUpcomingFlightsError(e)) return {data:[]};
        throw e;
      }),
    ]);
    memberData = { summary: summary.data||{}, profile: profile.data||{}, upcoming: upcoming.data||[] };
    memberLoaded = true;
    renderMemberPage();
  }catch(e){
    if(e instanceof AuthExpiredError){
      memberLoaded = false;
      setConn(false);
      showMemberSignin();
    }else{
      // Translate the raw middleware/SOAP faults into something actionable.
      let msg = escapeHtml(e.message||'Unknown error');
      if(/NO NAME|SECURED|SOAPFault/i.test(e.message||'')){
        msg = `Vietnam Airlines couldn't resolve a Lotusmiles profile for this account.<br>
          <span class="muted">This usually means the account isn't fully set up — e.g. the profile is missing its name, or it isn't linked to a Lotusmiles membership. Award search will also fail for such accounts. Verify the account works on vietnamairlines.com, then <b>sign out</b> and sign back in here.</span><br>
          <span class="muted">Raw error: ${escapeHtml(e.message)}</span>`;
      }
      $('memberCard').innerHTML='';
      $('memberBalance').innerHTML='';
      $('memberStatusPanel').innerHTML=`<div class="empty-row">${msg}</div>`;
      $('memberFlights').innerHTML='';
      $('memberActivityPreview').innerHTML='';
      $('memberExtra').innerHTML='';
      $('memberProfile').innerHTML='';
    }
  }finally{
    memberLoading = false;
  }
}

function renderMemberPage(){
  const s = memberData.summary, p = memberData.profile;
  const tierClass = memberTierClass(s||{});
  setAppTierClass(tierClass);
  setConnectedMemberNumber(s&&s.identifierNo || p&&p.mainIdentifier || '');
  const name = (s&&s.embossedName) || (p&&p.embossedName) || '';
  setAvatarName(name);
  $('memberWelcomeName').textContent = name || 'there';
  $('memberWelcomeNo').textContent = groupMemberNo((s&&s.identifierNo)||(p&&p.mainIdentifier)||'');
  renderMemberCard();
  renderMemberBalance();
  renderMemberStatusPanel();
  renderMemberFlights();
  renderMemberActivityPreviewList();
  renderMemberExtra();
  renderMemberProfile();
}

/* ---- membership card ----
   Real Vietnam Airlines card art per tier (public/cards/), with the
   member's name / enrolment / tier-expiry overlaid at the printed label
   positions. Register and Million Miler cards have no such labels printed
   on them (nowhere to put the values), so they render image-only. */
const TIER_CARD_IMAGES = {
  'tier-register': '/cards/register.png',
  'tier-silver':   '/cards/silver.png',
  'tier-titanium': '/cards/titanium.png',
  'tier-gold':     '/cards/gold.png',
  'tier-platinum': '/cards/platinum.png',
  'tier-million':  '/cards/million_miler.png',
};
const TIER_CARDS_NO_DETAILS = new Set(['tier-register', 'tier-million']);
// Text tone for the overlay values, matched to each card's own printed
// label color: dark labels on the light gold/titanium/silver art, light
// labels on platinum's near-black art.
const TIER_CARD_TONE = { 'tier-platinum': 'light' };

function renderMemberCard(){
  const s = memberData.summary;
  const tierClass = memberTierClass(s);
  const img = TIER_CARD_IMAGES[tierClass] || TIER_CARD_IMAGES['tier-register'];
  const tone = TIER_CARD_TONE[tierClass] || 'dark';
  const overlay = TIER_CARDS_NO_DETAILS.has(tierClass) ? '' : `
      <div class="mcard-ov mcard-ov-name">${escapeHtml(s.embossedName||'')}</div>
      <div class="mcard-ov mcard-ov-since">${prettyDate(s.enrolmentDate)}</div>
      <div class="mcard-ov mcard-ov-through">${prettyDate(s.currentTierEndDate)}</div>`;
  $('memberCard').innerHTML = `
    <div class="mcard-photo tone-${tone}">
      <img src="${img}" alt="Lotusmiles ${escapeHtml(s.currentTier||'')} membership card">
      ${overlay}
    </div>`;
}

function memberTierClass(s){
  const code = String((s && s.currentTierCode) || '').toUpperCase();
  const name = String((s && s.currentTier) || '').toLowerCase();
  if(name.includes('million')) return 'tier-million';
  if(name.includes('platinum')) return 'tier-platinum';
  if(name.includes('gold') || code==='G') return 'tier-gold';
  if(name.includes('titanium') || code==='T') return 'tier-titanium';
  if(name.includes('silver') || code==='S') return 'tier-silver';
  return 'tier-register';
}

/* ---- balance block (available miles, expiring banner, stat row) ---- */
function renderMemberBalance(){
  const s = memberData.summary;
  const exp = (s.expirationPoints||[]).slice().sort((a,b)=>String(a.expirationDate).localeCompare(String(b.expirationDate)));
  const nextExp = exp[0];
  const upgrade = (s.qualifyingTierOptions||[])[0];
  const pctToNext = upgrade && upgrade.qualifyingMilesOfUpgradeTierThreshold
    ? Math.min(100, Math.round(((s.totalQualifyingMiles||0)/upgrade.qualifyingMilesOfUpgradeTierThreshold)*100))
    : null;

  $('memberBalance').innerHTML = `
    <div style="margin-top:28px;">
      <div class="mbalance-label">Available miles</div>
      <div class="mbalance-value">${fmtNum(s.availableBonusMiles)}</div>
      ${nextExp ? `<div class="mbalance-expiry">⚠ ${fmtNum(nextExp.points)} miles expire ${prettyDate(nextExp.expirationDate)} — <b id="balanceRedeemLink">redeem them</b></div>` : ''}
      <div class="mbalance-row">
        <div class="bstat"><div class="v">${fmtNum(s.totalQualifyingMiles)}</div><div class="l">qualifying miles</div></div>
        <div class="bstat"><div class="v">${fmtNum(s.totalQualifyingSegments)}</div><div class="l">segments</div></div>
        <div class="bstat"><div class="v">${pctToNext==null?'—':pctToNext+'%'}</div><div class="l">${upgrade?`to ${escapeHtml(tierName(upgrade.qualifyingTargetTierCode))}`:'top tier reached'}</div></div>
      </div>
    </div>`;
  const redeemLink = $('balanceRedeemLink');
  if(redeemLink) redeemLink.addEventListener('click', ()=>showTab('rewards'));
}

/* ---- status panel: tier progress (keep / upgrade goal tabs) ---- */
function tierBar(label, value, target, unit, gold){
  const pct = target>0 ? Math.min(100, (value/target)*100) : 0;
  const fillCls = pct>=100 ? ' done' : (gold ? ' gold' : '');
  return `
    <div class="tbar-row">
      <div class="tbar-head">
        <span>${label}</span>
        <span class="tbar-nums"><b>${fmtNum(value)}</b> / ${fmtNum(target)} ${unit}</span>
      </div>
      <div class="tbar">
        <div class="tbar-fill${fillCls}" style="width:${pct.toFixed(1)}%"></div>
        <span class="tbar-plane" style="left:${pct.toFixed(1)}%"></span>
      </div>
    </div>`;
}
function tierGoalHtml(g){
  const head = g.done
    ? `<div class="tier-done">✓ ${g.doneText}</div>`
    : `<div class="tier-need">Earn <b>${fmtNum(g.needMiles)}</b> more qualifying miles <span class="or">or</span> <b>${fmtNum(g.needSegs)}</b> more segments by <b>${g.deadline}</b></div>`;
  return head
    + tierBar('Qualifying miles', g.milesNow, g.milesTarget, 'miles', g.gold)
    + tierBar('Qualifying segments', g.segsNow, g.segsTarget, 'segments', g.gold);
}

function renderMemberStatusPanel(){
  const s = memberData.summary;
  const upgrade = (s.qualifyingTierOptions||[])[0];
  const upgradeTier = upgrade ? tierName(upgrade.qualifyingTargetTierCode) : null;

  const maintainDone = (s.qualifyingMilesToMaintain||0)<=0 || (s.qualifyingSegmentsToMaintain||0)<=0;
  const maintainGoal = tierGoalHtml({
    done: maintainDone,
    doneText: `${escapeHtml(s.currentTier||'Tier')} secured through ${prettyDate(s.tierMaintainEndDate)}`,
    needMiles: s.qualifyingMilesToMaintain, needSegs: s.qualifyingSegmentsToMaintain,
    deadline: prettyDate(s.tierMaintainEndDate),
    milesNow: s.totalQualifyingMilesInMaintain||0, milesTarget: s.qualifyingMilesOfMaintainTierThreshold||0,
    segsNow: s.totalQualifyingSegmentsInMaintain||0, segsTarget: s.qualifyingSegmentsOfMaintainTierThreshold||0,
  });
  const upgradeGoal = upgrade ? tierGoalHtml({
    done: false, gold: true,
    needMiles: upgrade.qualifyingMilesToUpgrade, needSegs: upgrade.qualifyingSegmentsToUpgrade,
    deadline: prettyDate(s.tierUpgradeEndDate),
    milesNow: s.totalQualifyingMiles||0, milesTarget: upgrade.qualifyingMilesOfUpgradeTierThreshold||0,
    segsNow: s.totalQualifyingSegments||0, segsTarget: upgrade.qualifyingSegmentsOfUpgradeTierThreshold||0,
  }) : '';
  const defaultGoal = (maintainDone && upgrade) ? 'upgrade' : 'maintain';

  $('memberStatusPanel').innerHTML = `
    <div class="mpanel">
      <div class="tier-tabs" id="tierTabs">
        <button type="button" data-goal="maintain" class="${defaultGoal==='maintain'?'active':''}">Keep ${escapeHtml(s.currentTier||'tier')}</button>
        ${upgrade?`<button type="button" data-goal="upgrade" class="${defaultGoal==='upgrade'?'active':''}">Upgrade to ${escapeHtml(upgradeTier)}</button>`:''}
      </div>
      <p class="sub">Qualifying period ${prettyDate(s.currentQualifyingPeriodStartDate)} – ${prettyDate(s.currentQualifyingPeriodEndDate)} · reach the miles <em>or</em> the segments target, whichever comes first.</p>
      <div id="tierGoal-maintain" style="${defaultGoal==='maintain'?'':'display:none;'}">${maintainGoal}</div>
      ${upgrade?`<div id="tierGoal-upgrade" style="${defaultGoal==='upgrade'?'':'display:none;'}">${upgradeGoal}</div>`:''}
    </div>`;
  const tierTabs = $('tierTabs');
  if(tierTabs) tierTabs.querySelectorAll('button').forEach(b=>{
    b.addEventListener('click', ()=>{
      tierTabs.querySelectorAll('button').forEach(x=>x.classList.toggle('active', x===b));
      ['maintain','upgrade'].forEach(gl=>{
        const el=$('tierGoal-'+gl);
        if(el) el.style.display = gl===b.dataset.goal ? '' : 'none';
      });
    });
  });
}

/* ---- extra panels: Million Miler, expiring miles, travel snapshot,
   referral link — real account data the compact dashboard mockup has no
   room for, kept as additional full-width panels below the fold rather
   than dropped. ---- */
function progBar(label, value, target, opts={}){
  const pct = target>0 ? Math.min(100, (value/target)*100) : 0;
  const cls = opts.gold ? ' gold' : (pct>=100 ? ' done' : '');
  return `
    <div class="prog">
      <div class="prog-head">
        <span class="pl">${label}</span>
        <span class="pv">${fmtNum(value)} / ${fmtNum(target)}${opts.unit?' '+opts.unit:''}</span>
      </div>
      <div class="prog-bar"><div class="prog-fill${cls}" style="width:${pct.toFixed(1)}%"></div></div>
      ${opts.note?`<div class="prog-note">${opts.note}</div>`:''}
    </div>`;
}
function renderMemberExtra(){
  const s = memberData.summary, p = memberData.profile;
  const exp = (s.expirationPoints||[]).slice().sort((a,b)=>String(a.expirationDate).localeCompare(String(b.expirationDate)));
  const mm = s.qualifyingMillionMilerOptions||{};
  const mmTarget = mm.qualifyingMilesThreshold || 1000000;
  const mmMiles = mm.totalMmLifetimeMiles!=null ? mm.totalMmLifetimeMiles : (s.totalMmLifetimeMiles||0);
  const ach = s.personalAchieve||{};

  let html = `
    <div class="mpanel">
      <h3>Million Miler</h3>
      ${progBar('Lifetime qualifying miles', mmMiles, mmTarget,
        { note:`${fmtNum(s.neededMilesToMM)} miles to go · total lifetime miles (incl. bonus): ${fmtNum(s.totalLifetimeMiles)}` })}
    </div>`;

  if(exp.length){
    html += `
      <div class="mpanel">
        <h3>Miles expiring</h3>
        <table class="mtable">
          <thead><tr><th>Miles</th><th>Expire on</th></tr></thead>
          <tbody>
            ${exp.map(e=>{
              const soon = (new Date(e.expirationDate) - new Date()) < 90*24*3600*1000;
              return `<tr><td${soon?' class="warn"':''}>${fmtNum(e.points)}</td><td${soon?' class="warn"':''}>${prettyDate(e.expirationDate)}</td></tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
  }

  html += `
    <div class="mpanel">
      <h3>Last ${fmtNum(ach.periodRangeByMonth||12)} months</h3>
      <div class="mstat-grid" style="margin-bottom:0;">
        <div class="mstat"><div class="l">Trips</div><div class="v">${fmtNum(ach.totalItinerary)}</div></div>
        <div class="mstat"><div class="l">Airports visited</div><div class="v">${fmtNum(ach.totalAirport)}</div></div>
        <div class="mstat"><div class="l">Qualifying miles earned</div><div class="v">${fmtNum(ach.totalQualifyingMiles)}</div></div>
      </div>
    </div>`;

  if(p.mgmInviteLink){
    html += `
      <div class="mpanel">
        <h3>Invite a friend</h3>
        <p class="sub">Share your enrolment link — referred sign-ups can earn you bonus miles.</p>
        <div class="invite-box">
          <input type="text" readonly value="${escapeHtml(p.mgmInviteLink)}" id="mgmLinkInput">
          <button class="btn" type="button" id="mgmCopyBtn">Copy</button>
        </div>
      </div>`;
  }

  $('memberExtra').innerHTML = html;
  const copyBtn = $('mgmCopyBtn');
  if(copyBtn) copyBtn.addEventListener('click', async ()=>{
    try{
      await navigator.clipboard.writeText($('mgmLinkInput').value);
      copyBtn.textContent='Copied!';
      setTimeout(()=>{ copyBtn.textContent='Copy'; }, 1500);
    }catch(e){ $('mgmLinkInput').select(); }
  });
}

/* ---- profile & account ---- */
function infoRow(k, v){
  return `<div class="info-row"><span class="k">${k}</span><span class="v">${v==null||v===''?'—':v}</span></div>`;
}
function renderMemberProfile(){
  const p = memberData.profile;
  const s = memberData.summary;
  const addr = p.address||{};
  const doc = p.personalDocument||{};
  const docType = doc.personalType==='P' ? 'Passport' : (doc.personalType==='I' ? 'ID card' : (doc.personalType||'Document'));
  const phone = addr.phoneNumber ? `+${addr.phoneCountryCode||''} ${addr.phoneNumber}` : (s.mobile ? `+${s.mobile}` : '');
  const email = escapeHtml(addr.email||s.email||'');
  const emailStatus = p.emailConfirmed ? ' <span class="badge-ok">✓ verified</span>' : '';
  const addressParts = [addr.street, addr.city, addr.region, addr.postalCode, addr.country].filter(x=>x&&String(x).trim());
  const channelNames = { V:'Website', M:'Mobile app', A:'Agent / office' };
  const sinceYear = (p.enrolmentDate||s.enrolmentDate||'').slice(0,4);
  const name = escapeHtml(p.embossedName||s.embossedName||'');
  const initials = String(name).trim().split(/\s+/).filter(Boolean).slice(-2).map(w=>w[0]).join('').toUpperCase();

  $('memberProfile').innerHTML = `
    <div class="profile-header">
      <span class="avatar-circle">${initials||'—'}</span>
      <div class="info">
        <div class="profile-name">${name}</div>
        <div class="profile-since">${escapeHtml(s.currentTier||'')} member since ${sinceYear||'—'}</div>
      </div>
      <div class="memno">
        <div class="l">MEMBERSHIP NO.</div>
        <div class="v">${escapeHtml(groupMemberNo(p.mainIdentifier||s.identifierNo||''))}</div>
      </div>
    </div>
    <div class="mpanel">
      <h3>Personal information</h3>
      <div class="info-grid">
        ${infoRow('Full name', escapeHtml(`${p.title?p.title+' ':''}${p.embossedName||''}`))}
        ${infoRow('Date of birth', prettyDate(p.dateOfBirth))}
        ${infoRow('Gender', p.gender==='M'?'Male':p.gender==='F'?'Female':escapeHtml(p.gender||''))}
        ${infoRow('Nationality', escapeHtml(p.nationality||''))}
        ${infoRow('Preferred language', p.preferredLanguage==='vi'?'Tiếng Việt':p.preferredLanguage==='en'?'English':escapeHtml(p.preferredLanguage||''))}
      </div>
    </div>
    <div class="mpanel">
      <h3>Travel document</h3>
      <div class="info-grid">
        ${infoRow('Type', docType)}
        ${infoRow('Number', escapeHtml(doc.personalId||p.identityCardNumber||''))}
        ${infoRow('Issued by', escapeHtml(doc.personalCountryCodeIssue||''))}
        ${infoRow('Issue date', prettyDate(doc.personalIdDateIssue))}
      </div>
    </div>
    <div class="mpanel">
      <h3>Contact</h3>
      <div class="info-grid">
        ${infoRow('Email', `${email}${emailStatus}`)}
        ${infoRow('Phone', escapeHtml(phone))}
        ${infoRow('Address', escapeHtml(addressParts.join(', ')))}
      </div>
    </div>
    <div class="mpanel">
      <h3>Preferences</h3>
      <div class="info-grid">
        ${infoRow('Newsletter', p.subscribe?'Subscribed':'Not subscribed')}
        ${infoRow('Household', s.joinedHousehold?'Joined':'Not joined')}
      </div>
    </div>
    <div class="mpanel">
      <h3>Account</h3>
      <div class="info-grid">
        ${infoRow('Membership no.', escapeHtml(p.mainIdentifier||s.identifierNo||''))}
        ${infoRow('Status', `<span class="${p.status==='A'?'badge-ok':'badge-warn'}">${escapeHtml(p.statusName||s.customerStatusName||'')}</span>`)}
        ${infoRow('Enrolled', `${prettyDate(p.enrolmentDate)} · ${channelNames[p.enrolmentChannel]||escapeHtml(p.enrolmentChannel||'')}`)}
        ${infoRow('Current tier', `${escapeHtml(s.currentTier||'')} (${prettyDate(s.currentTierStartDate)} → ${prettyDate(s.currentTierEndDate)})`)}
        ${infoRow('Miles balance', fmtNum(p.mainPointsBalance!=null?p.mainPointsBalance:s.availableBonusMiles))}
        ${infoRow('Redemption enabled', p.redemptionEnable?'<span class="badge-ok">Yes</span>':'<span class="badge-warn">No</span>')}
      </div>
    </div>
    <div class="profile-signout">
      <button class="btn" type="button" id="profileSignoutBtn">Sign out</button>
    </div>`;
  const signoutBtn = $('profileSignoutBtn');
  if(signoutBtn) signoutBtn.addEventListener('click', openConfirmLogout);
}

/* ---- upcoming journeys ---- */
function memberLastName(){
  return (memberData.profile && memberData.profile.lastName) || '';
}

function journeyCardHtml(b, i){
  const paid = (b.bookingPaymentStatus||'').toLowerCase()==='paid';
  const status = b.bookingPaymentStatus || (b.alreadyTicketed?'Ticketed':'—');
  const flights = b.flights||[];
  const first = flights[0]||{}, last = flights[flights.length-1]||{};
  const dep = splitIsoDT(first.departureDateTime), arr = splitIsoDT(last.arrivalDateTime);
  return `
    <div class="journey" data-idx="${i}" data-pnr="${escapeHtml(b.bookingCode||'')}">
      <div class="journey-card">
        <div class="journey-top">
          <div class="journey-meta"><span>${escapeHtml(b.bookingCode||'')}</span><span style="color:${paid?'#3ecf8e':'#d4a94e'};">${escapeHtml(status)}</span></div>
          <div class="journey-route">
            <span class="ap">${escapeHtml(first.departAirport||'')}</span>
            <span class="arrow">✈ — — —</span>
            <span class="ap">${escapeHtml(last.arrivalAirport||'')}</span>
          </div>
          <div class="journey-sub"><span>${dep.date} ${dep.time}</span><span>${escapeHtml((first.marketingAirlineCode||'VN'))} ${escapeHtml(first.flightNumber||'')}</span><span>${arr.time}</span></div>
        </div>
        <div class="journey-foot">
          <span class="dl">${flights.length>1?'Multi-leg':dep.date}</span>
          <span class="more">Details <span class="caret">▶</span></span>
        </div>
      </div>
      <div class="journey-detail">
        <div class="journey-detail-body"></div>
      </div>
    </div>`;
}

function renderMemberFlights(){
  const bookings = memberData.upcoming||[];
  const box = $('memberFlights');
  if(!bookings.length){
    box.innerHTML = '<div class="empty-row">No upcoming flights on your account.</div>';
    return;
  }
  box.innerHTML = bookings.map(journeyCardHtml).join('');

  box.querySelectorAll('.journey').forEach(card=>{
    card.querySelector('.journey-card').addEventListener('click', ()=>toggleJourneyDetail(card));
  });
}

async function toggleJourneyDetail(card){
  const isOpen = card.classList.contains('open');
  // Only one journey card open at a time — the dropdown is absolutely
  // positioned and overlapping cards would otherwise stack confusingly.
  card.parentElement.querySelectorAll('.journey.open').forEach(o=>{ if(o!==card) o.classList.remove('open'); });
  card.classList.toggle('open', !isOpen);
  if(isOpen) return;

  const body = card.querySelector('.journey-detail-body');
  if(body.dataset.loaded) return;

  const pnr = card.dataset.pnr;
  const last = memberLastName();
  if(!pnr || !last){
    body.innerHTML = '<div class="loading">Booking reference unavailable for lookup.</div>';
    return;
  }
  body.innerHTML = '<div class="loading">Loading booking details…</div>';
  try{
    const qs = `?lastName=${encodeURIComponent(last)}`;
    const [resv, bag] = await Promise.all([
      fetch(`/api/booking/${encodeURIComponent(pnr)}${qs}`).then(r=>r.json()).catch(()=>null),
      fetch(`/api/booking/${encodeURIComponent(pnr)}/baggage${qs}`).then(r=>r.json()).catch(()=>null),
    ]);
    body.innerHTML = renderJourneyDetail(resv, bag);
    body.dataset.loaded = '1';
  }catch(e){
    body.innerHTML = `<div class="loading">Could not load details: ${escapeHtml(e.message)}</div>`;
  }
}

function drow(k,v){ return `<div class="drow"><span class="k">${k}</span><span class="v">${v==null||v===''?'—':v}</span></div>`; }

// IATA equipment code → readable aircraft name (common VN/SkyTeam types;
// unknown codes just show the raw code).
const AIRCRAFT_NAMES = {
  '787':'Boeing 787','788':'Boeing 787-8','789':'Boeing 787-9','78J':'Boeing 787-10',
  '777':'Boeing 777','77W':'Boeing 777-300ER','773':'Boeing 777-300','772':'Boeing 777-200',
  '350':'Airbus A350','359':'Airbus A350-900','351':'Airbus A350-1000',
  '330':'Airbus A330','332':'Airbus A330-200','333':'Airbus A330-300','339':'Airbus A330-900neo',
  '320':'Airbus A320','32A':'Airbus A320','32N':'Airbus A320neo',
  '321':'Airbus A321','32Q':'Airbus A321neo','32B':'Airbus A321',
  '221':'Airbus A220-100','223':'Airbus A220-300',
  'AT7':'ATR 72','ATR':'ATR 72','E90':'Embraer E190','E75':'Embraer E175','295':'Embraer E195-E2',
  '737':'Boeing 737','73H':'Boeing 737-800','7M8':'Boeing 737 MAX 8',
};
function aircraftName(code){
  if(!code) return '';
  return AIRCRAFT_NAMES[String(code).toUpperCase()] || String(code);
}

function renderJourneyDetail(resv, bag){
  const r = resv && resv.data && resv.data.reservation;
  if(!r) return '<div class="loading">Reservation details unavailable (booking code / last name mismatch, or the API is down).</div>';

  let html = '';
  const segs = (r.originDestinationOptions||[]).flatMap(o=>o.flightSegments||[]);
  segs.forEach(sg=>{
    const dep = splitIsoDT(sg.departureDateTime), arr = splitIsoDT(sg.arrivalDateTime);
    const flown = new Date(sg.departureDateTime) < new Date();
    html += `
      <div class="jleg">
        <div class="jleg-head">
          <span class="jleg-status-dot" style="background:${flown?'#5d6b82':'#e9c87f'}"></span>
          <span class="jleg-status-label" style="color:${flown?'#5d6b82':'#e9c87f'}">${flown?'FLOWN':'UPCOMING'}</span>
          <span class="jleg-when">· ${dep.date}</span>
        </div>
        <div class="jleg-body">
          <div class="jleg-ep"><div class="t">${dep.time}</div><div class="code">${escapeHtml(sg.departureLocationCode||'')}</div></div>
          <div class="jleg-mid">
            <div class="no">${escapeHtml(sg.marketingAirlineCode||'VN')} ${escapeHtml(sg.flightNumber||'')}</div>
            <div class="plane">✈ — — — — —</div>
            <div class="sub">${sg.flightTime?durationStr(sg.flightTime)+' · ':''}${escapeHtml(aircraftName(sg.airEquipmentCode))}</div>
          </div>
          <div class="jleg-ep"><div class="t">${arr.time}</div><div class="code">${escapeHtml(sg.arrivalLocationCode||'')}</div></div>
          <div class="jleg-seat">
            <div class="terminals">${sg.departureTerminalName?'Term '+escapeHtml(sg.departureTerminalName):''}${sg.arrivalTerminalName?' → Term '+escapeHtml(sg.arrivalTerminalName):''}</div>
          </div>
        </div>
      </div>`;
  });

  const pax = r.passengers||[];
  if(pax.length){
    html += '<div class="jpax-row">';
    pax.forEach(px=>{
      const seats = (px.seats||[]).map(st=>st.specificSeat).filter(Boolean);
      const nm = `${px.title?px.title+' ':''}${px.firstName||''} ${px.lastName||''}`.trim();
      const initials = nm.split(/\s+/).filter(Boolean).slice(-2).map(w=>w[0]).join('').toUpperCase();
      html += `<div class="jpax"><span class="initials">${escapeHtml(initials)}</span><span class="name">${escapeHtml(nm)}${seats.length?' · Seat '+seats.map(escapeHtml).join('/'):''}</span></div>`;
    });
    html += `<span class="jmeta">${r.tripTypeCode==='RT'?'Round trip':r.tripTypeCode==='OW'?'One way':escapeHtml(r.tripTypeCode||'')} · booked ${prettyDate((r.bookedUtcDate||'').slice(0,10))}</span>`;
    const bagDirs = bag && bag.data && (bag.data.originDestinationOptions||[]);
    if(bagDirs && bagDirs.length){
      const info = (bagDirs[0].passengerTypeBaggageAllowanceInfos||[])[0];
      if(info) html += `<span class="jmeta">${info.quantity} × ${escapeHtml(info.weightInString||'')} baggage</span>`;
    }
    html += '</div>';
  }

  const amount = Number(r.totalAmount);
  if(isFinite(amount) && amount>0) html += `<div class="jtotal">${fmtNum(amount)} ${escapeHtml(r.currencyCode||'')}</div>`;

  return html || '<div class="loading">No details available.</div>';
}

/* ==========================================================================
   Miles activity (transaction history)
   One list call per group (E = earn, B = burn) when first needed — both
   cached server-side for a few minutes — merged into a single date-sorted
   list. The dashboard preview shows the newest 3 (no filters, no paging);
   the Profile page's full Miles Activity view groups them by month with
   filter chips and "Show more" paging through the already-fetched data.

   Flight rows don't carry their flight number / route / qualifying miles in
   the list response — only the per-transaction detail API has those — so a
   detail call is fired for each *currently visible* flight row as soon as
   it's rendered, and the row upgrades in place once it resolves. Results
   are cached by transaction id so re-filtering / paging / the preview never
   re-fetches one already seen.
   ========================================================================== */

const TXN_PAGE_SIZE = 5;
let txnState = { loaded:false, loading:false, items:[], shown:TXN_PAGE_SIZE, filter:'all' };
const txnDetailCache = {};        // id -> detail object (.data from the API), or {_error:true}
const txnDetailFetching = new Set();

// flight = miles earned by flying (Airline Issuance); promo = every other
// earn transaction (mini-games, partners, OMC awards…); spent = redemptions.
function txnKind(t){
  if(String(t.transactionGroupCode).toUpperCase()==='B') return 'spent';
  if(String(t.typeCode).toUpperCase()==='AI' || /airline/i.test(String(t.type||''))) return 'flight';
  return 'promo';
}
const TXN_FILTERS = [
  { id:'all',    label:'All' },
  { id:'flight', label:'Flights' },
  { id:'promo',  label:'Promotions' },
  { id:'spent',  label:'Spent' },
];
// Text markers, not emoji: + for miles in, − for miles out (the row's
// title already says whether it was a flight or a promotion).
const TXN_ICONS = { flight:'+', promo:'+', spent:'−' };

async function initTransactionsTab(forceRefresh){
  if(txnState.loading) return;
  if(txnState.loaded && !forceRefresh) return;
  txnState.loading = true;
  const box = $('memberActivity');
  box.innerHTML = '<div class="skel" style="height:44px;margin-bottom:10px;"></div>'+
    '<div class="skel" style="height:64px;margin-bottom:8px;"></div>'.repeat(5);
  const q = forceRefresh ? '&refresh=1' : '';
  try{
    const [earn, burn] = await Promise.all([
      fetchMemberJson('/api/member/transactions?group=E&maxResults=50'+q),
      fetchMemberJson('/api/member/transactions?group=B&maxResults=50'+q),
    ]);
    const items = [...(earn.data||[]), ...(burn.data||[])];
    // activityDate is "YYYY-MM-DD HH:MM:SS", so a string sort is a date sort.
    items.sort((a,b)=>String(b.activityDate||'').localeCompare(String(a.activityDate||'')));
    txnState.items = items;
    txnState.loaded = true;
    txnState.shown = TXN_PAGE_SIZE;
    renderTransactions();
    renderMemberActivityPreviewList();
  }catch(e){
    if(e instanceof AuthExpiredError){ setConn(false); showMemberSignin(); return; }
    const msg = `Could not load miles activity: ${escapeHtml(e.message||'unknown error')}`;
    box.innerHTML = `<div class="empty-row">${msg}</div>`;
    // Otherwise the dashboard preview is left showing its skeleton forever —
    // it only ever gets updated from the success path above.
    const previewBox = $('memberActivityPreview');
    if(previewBox) previewBox.innerHTML = `<div class="empty-row">${msg}</div>`;
  }finally{
    txnState.loading = false;
  }
}

function txnFiltered(){
  if(txnState.filter==='all') return txnState.items;
  return txnState.items.filter(t=>txnKind(t)===txnState.filter);
}

// Kicks off (once) the per-transaction detail fetch a flight row needs to
// show its route/flight number/qualifying miles. Safe to call repeatedly —
// a no-op once cached or already in flight. Re-renders whichever view (full
// list and/or dashboard preview) is currently on screen once it resolves.
function ensureTxnDetailLoaded(id){
  if(txnDetailCache[id] || txnDetailFetching.has(id)) return;
  txnDetailFetching.add(id);
  fetchMemberJson(`/api/member/transactions/${encodeURIComponent(id)}`)
    .then(j=>{ txnDetailCache[id] = j.data||{}; })
    .catch(e=>{
      txnDetailCache[id] = { _error:true };
      if(e instanceof AuthExpiredError){ setConn(false); showMemberSignin(); }
    })
    .finally(()=>{
      txnDetailFetching.delete(id);
      const key = cssEscape(String(id));
      if(document.querySelector(`#memberActivity .txn[data-id="${key}"]`)) renderTransactions();
      if(document.querySelector(`#memberActivityPreview .txn-preview[data-id="${key}"]`)) renderMemberActivityPreviewList();
    });
}
// document.querySelector CSS.escape shim: falls back to a conservative
// manual escape on the rare runtime without window.CSS.escape.
function cssEscape(s){
  return (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

// Shared title/sub line builder for both the full activity list and the
// dashboard preview — a flight row's headline depends on the per-transaction
// detail fetch above, so both views need the identical resolution logic.
function txnHeadline(t, kind){
  const date = prettyDate(String(t.activityDate||'').slice(0,10));
  if(kind==='flight'){
    ensureTxnDetailLoaded(t.id);
    const d = txnDetailCache[t.id];
    const a = d && !d._error ? (d.airlineTransaction||{}) : null;
    if(a && (a.flightNumber || a.itinerary)){
      return {
        title: a.flightNumber ? `VN ${escapeHtml(String(a.flightNumber))}` : escapeHtml(t.type||'Flight'),
        sub: `${a.itinerary?escapeHtml(a.itinerary)+' · ':''}${date}`,
        qualifying: a.qualifyingMiles!=null ? fmtNum(a.qualifyingMiles) : null,
      };
    }
    if(d && d._error) return { title: escapeHtml(t.type||'Flight'), sub: `${date} · ${escapeHtml(t.statusName||'')}`, qualifying:null };
    return { title: escapeHtml(t.type||'Flight'), sub: `Loading flight details… · ${date}`, qualifying:null };
  }
  const comment = (t.comment && t.comment!=='VN') ? ` · ${escapeHtml(String(t.comment).slice(0,60))}` : '';
  return { title: escapeHtml(t.type||t.transactionGroupName||'Transaction'), sub: `${date} · ${escapeHtml(t.statusName||'')}${comment}`, qualifying:null };
}

function txnRowHtml(t){
  const kind = txnKind(t);
  const miles = Number(t.bonusMiles)||0;
  const day = dayLabel2(t.activityDate);
  const h = txnHeadline(t, kind);
  const awardLabel = h.qualifying ? '<span class="txn-award-label">Award</span>' : '';
  const qualLine = h.qualifying ? `<span class="txn-qual" title="Qualifying miles: count toward tier &amp; Million Miler status, not redeemable">${h.qualifying} qualifying</span>` : '';

  return `
    <div class="txn" data-id="${escapeHtml(String(t.id))}" data-kind="${kind}">
      <div class="txn-head">
        <span class="txn-ico">${TXN_ICONS[kind]}</span>
        <span class="txn-day">${day}</span>
        <div class="txn-main">
          <div class="txn-type">${h.title}</div>
          <div class="txn-sub">${h.sub}</div>
        </div>
        ${qualLine}
        <div class="txn-amounts">
          ${awardLabel}
          <span class="txn-miles ${miles<0?'neg':'pos'}" title="Award miles: redeemable balance">${miles<0?'−':'+'}${fmtNum(Math.abs(miles))}</span>
        </div>
        <span class="caret">▶</span>
      </div>
      <div class="txn-detail" style="display:none;"></div>
    </div>`;
}
// "2026-07-27 10:00:00" -> "27 Jun" for the leading day column.
function dayLabel2(activityDate){
  const d = String(activityDate||'').slice(0,10);
  return d ? dayLabel(d+' 00:00:00') : '—';
}

function monthLabel(activityDate){
  const d = String(activityDate||'').slice(0,10);
  if(!d) return '—';
  const [y,m] = d.split('-');
  const months=['January','February','March','April','May','June','July','August','September','October','November','December'];
  return `${months[parseInt(m,10)-1]} ${y}`;
}

function renderTransactions(){
  const box = $('memberActivity');
  const list = txnFiltered();
  const visible = list.slice(0, txnState.shown);

  const chips = `<div class="txn-filters" id="txnFilters">${TXN_FILTERS.map(f=>
    `<button type="button" data-filter="${f.id}" class="${txnState.filter===f.id?'active':''}">${f.label}</button>`
  ).join('')}</div>`;

  let rows;
  if(!visible.length){
    rows = '<div class="empty-row">No transactions in this category yet.</div>';
  }else{
    const groupOrder = [], groupMap = {};
    visible.forEach(t=>{
      const m = monthLabel(t.activityDate);
      if(!groupMap[m]){ groupMap[m]=[]; groupOrder.push(m); }
      groupMap[m].push(t);
    });
    rows = groupOrder.map(m=>`
      <div class="txn-group">
        <div class="txn-group-label">${escapeHtml(m)}</div>
        <div class="txn-group-list">${groupMap[m].map(txnRowHtml).join('')}</div>
      </div>`).join('');
  }

  const more = list.length > txnState.shown
    ? `<button class="txn-more" id="txnMoreBtn" type="button">Show ${Math.min(TXN_PAGE_SIZE, list.length-txnState.shown)} more (${list.length-txnState.shown} remaining)</button>`
    : '';

  box.innerHTML = chips + rows + more +
    '<div class="txn-note">Tap a transaction to see more details. Showing the latest 50 earn + 50 burn transactions.</div>';

  $('txnFilters').querySelectorAll('button').forEach(b=>{
    b.addEventListener('click', ()=>{
      txnState.filter = b.dataset.filter;
      txnState.shown = TXN_PAGE_SIZE;
      renderTransactions();
    });
  });
  const moreBtn = $('txnMoreBtn');
  if(moreBtn) moreBtn.addEventListener('click', ()=>{
    txnState.shown += TXN_PAGE_SIZE;
    renderTransactions();
  });
  box.querySelectorAll('.txn').forEach(row=>{
    row.querySelector('.txn-head').addEventListener('click', ()=>toggleTxnDetail(row));
  });
}

async function toggleTxnDetail(row){
  const detail = row.querySelector('.txn-detail');
  const isOpen = detail.style.display !== 'none';
  if(isOpen){ detail.style.display='none'; row.classList.remove('open'); return; }
  detail.style.display='';
  row.classList.add('open');
  if(detail.dataset.loaded) return;

  const id = row.dataset.id;
  // Flight rows already triggered this same fetch to build their route /
  // qualifying-miles line above — reuse that result instead of re-fetching.
  const cached = txnDetailCache[id];
  if(cached && !cached._error){
    detail.innerHTML = `<div class="txn-detail-inner">${renderTxnDetail(cached)}</div>`;
    detail.dataset.loaded = '1';
    return;
  }
  detail.innerHTML = '<div class="loading">Loading transaction details…</div>';
  try{
    const j = await fetchMemberJson(`/api/member/transactions/${encodeURIComponent(id)}`);
    txnDetailCache[id] = j.data||{};
    detail.innerHTML = `<div class="txn-detail-inner">${renderTxnDetail(j.data||{})}</div>`;
    detail.dataset.loaded = '1';
  }catch(e){
    if(e instanceof AuthExpiredError){ setConn(false); showMemberSignin(); return; }
    detail.innerHTML = `<div class="loading">Could not load details: ${escapeHtml(e.message||'unknown error')}</div>`;
  }
}

function renderTxnDetail(d){
  const a = d.airlineTransaction || {};
  let html = '';
  if(a.itinerary || a.flightNumber || a.qualifyingMiles!=null){
    if(a.itinerary)  html += drow('Itinerary', escapeHtml(a.itinerary));
    if(a.flightNumber) html += drow('Flight', `VN ${escapeHtml(String(a.flightNumber))}`);
    if(a.cabinClass || a.bookingClass)
      html += drow('Cabin / class', `${escapeHtml(a.cabinClass||'')}${a.bookingClass?` (${escapeHtml(a.bookingClass)})`:''}`);
    if(a.qualifyingMiles!=null) html += drow('Qualifying miles', `<b>${fmtNum(a.qualifyingMiles)}</b>`);
    if(a.qualifyingSegments!=null) html += drow('Qualifying segments', fmtNum(a.qualifyingSegments));
  }
  html += drow('Award miles', fmtNum(d.bonusMiles));
  html += drow('Date', prettyDate(String(d.activityDate||'').slice(0,10)));
  if(d.statusName) html += drow('Status', escapeHtml(d.statusName));
  if(d.comment) html += drow('Note', escapeHtml(d.comment));
  if(d.reference) html += drow('Reference', escapeHtml(String(d.reference)));
  return html || '<div class="loading">No extra details for this transaction.</div>';
}

/* ---- dashboard activity preview (top 3, non-interactive) ---- */
function txnPreviewRowHtml(t){
  const kind = txnKind(t);
  const miles = Number(t.bonusMiles)||0;
  const h = txnHeadline(t, kind);
  return `
    <div class="txn-preview" data-id="${escapeHtml(String(t.id))}" style="display:flex;align-items:baseline;gap:14px;padding:11px 2px;border-bottom:1px solid var(--border);font-size:13px;">
      <span style="color:var(--muted-3);font-size:12px;flex:0 0 56px;font-variant-numeric:tabular-nums;">${dayLabel2(t.activityDate)}</span>
      <span style="font-weight:600;">${h.title}</span>
      <span style="margin-left:auto;font-weight:700;font-variant-numeric:tabular-nums;">${miles<0?'−':'+'}${fmtNum(Math.abs(miles))}</span>
    </div>`;
}
function renderMemberActivityPreviewList(){
  const box = $('memberActivityPreview');
  if(!box) return;
  if(!txnState.loaded){
    if(!txnState.loading) initTransactionsTab();
    box.innerHTML = '<div class="skel" style="height:44px;margin-bottom:8px;"></div>'.repeat(3);
    return;
  }
  const top3 = txnState.items.slice(0,3);
  box.innerHTML = top3.length
    ? top3.map(txnPreviewRowHtml).join('')
    : '<div class="empty-row">No activity yet.</div>';
}

/* ---- wiring ---- */
$('memberSigninBtn').addEventListener('click', ()=>openAuthModal('member'));
$('memberRefreshBtn').addEventListener('click', ()=>{
  initMemberTab(true);
  if(txnState.loaded) initTransactionsTab(true);
});

// Whenever a sign-in succeeds anywhere in the app, (re)load member data so
// the page is ready the next time it's shown — and immediately if visible.
onAuthChanged(()=>{
  memberLoaded = false;
  txnState = { loaded:false, loading:false, items:[], shown:TXN_PAGE_SIZE, filter:'all' };
  Object.keys(txnDetailCache).forEach(k=>delete txnDetailCache[k]);
  txnDetailFetching.clear();
  $('memberActivity').innerHTML='';
  $('memberActivityPreview').innerHTML='';
  // Signing out while looking at the Profile page (which has no sign-in
  // prompt of its own) would otherwise leave stale account data on screen
  // with nothing to react to — bounce back to the dashboard, which shows
  // the sign-in prompt once token() is empty.
  if($('tabProfile').style.display !== 'none' && !token()){
    showTab('member');
    return;
  }
  if($('tabMember').style.display !== 'none'){
    initMemberTab();
  }
});
