/* ==========================================================================
   member.js — "My Lotusmiles" page: membership overview (tier progress,
   miles, expiring points), profile & account details, and the upcoming
   flights sidebar with expandable booking details.

   Data sources (all proxied by server.py, cached there for a few minutes):
     /api/member/summary           account summary + qualifying progress
     /api/member/profile           personal / contact / document info
     /api/member/upcoming-flights  bookings for the sidebar bubbles
     /api/booking/{pnr}(?lastName) full reservation, loaded on bubble click
     /api/booking/{pnr}/baggage    baggage allowance, loaded on bubble click
   ========================================================================== */

let memberData = { summary: null, profile: null, upcoming: null };
let memberLoaded = false;
let memberLoading = false;

const TIER_NAMES = { R:'Register', S:'Silver', T:'Titanium', G:'Gold', P:'Platinum', M:'Million Miler' };
function tierName(code, fallback){ return TIER_NAMES[code] || fallback || code || '—'; }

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
  $('memberLayout').style.display='none';
}
function showMemberLayout(){
  $('memberSignin').style.display='none';
  $('memberLayout').style.display='';
}

function renderMemberSkeleton(){
  $('memberCard').innerHTML = '<div class="skel" style="height:170px;border-radius:16px;"></div>';
  $('memberOverview').innerHTML =
    '<div class="mstat-grid"><div class="skel" style="height:90px;"></div><div class="skel" style="height:90px;"></div><div class="skel" style="height:90px;"></div></div>'+
    '<div class="skel" style="height:180px;margin-bottom:14px;"></div>'+
    '<div class="skel" style="height:120px;"></div>';
  $('memberProfile').innerHTML = '<div class="skel" style="height:300px;"></div>';
  $('memberFlights').innerHTML = '<div class="skel" style="height:110px;margin-bottom:12px;"></div><div class="skel" style="height:110px;"></div>';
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
          <span class="muted">This usually means the account isn't fully set up — e.g. the profile is missing its name, or it isn't linked to a Lotusmiles membership. Award search will also fail for such accounts. Verify the account works on vietnamairlines.com, then <b>sign out</b> (top-right pill) and sign back in here.</span><br>
          <span class="muted">Raw error: ${escapeHtml(e.message)}</span>`;
      }
      $('memberCard').innerHTML='';
      $('memberOverview').innerHTML=`<div class="empty-row">${msg}</div>`;
      $('memberProfile').innerHTML='';
      $('memberFlights').innerHTML='';
    }
  }finally{
    memberLoading = false;
  }
}

function renderMemberPage(){
  const tierClass = memberTierClass(memberData.summary||{});
  setAppTierClass(tierClass);
  setConnectedMemberNumber((memberData.summary&&memberData.summary.identifierNo) || (memberData.profile&&memberData.profile.mainIdentifier) || '');
  renderMemberCard();
  renderMemberOverview();
  renderMemberProfile();
  renderMemberFlights();
}

/* ---- membership card ---- */
function renderMemberCard(){
  const s = memberData.summary;
  const memberNo = String(s.identifierNo||'').replace(/(\d{4})(?=\d)/g,'$1 ');
  const tierClass = memberTierClass(s);
  $('memberCard').innerHTML = `
    <div class="mcard ${tierClass}">
      <div class="mcard-top">
        <div>
          <div class="mcard-brand">Lotusmiles · Vietnam Airlines</div>
          <div class="mcard-name">${escapeHtml(s.embossedName||'')}</div>
        </div>
        <div class="mcard-tier ${tierClass}">${escapeHtml(s.currentTier||'')}</div>
      </div>
      <div class="mcard-bottom">
        <div class="mcard-no">${escapeHtml(memberNo)}</div>
        <div class="mcard-meta">
          Member since ${prettyDate(s.enrolmentDate)}<br>
          ${escapeHtml(s.currentTier||'Tier')} valid to ${prettyDate(s.currentTierEndDate)}
        </div>
      </div>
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

/* ---- overview tab ---- */
// One tier goal (keep / upgrade): a headline with what's still needed, then
// a miles bar and a segments bar, each with a plane marker at the current
// position — modelled on the Vietnam Airlines tier screen.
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
        <span class="tbar-plane" style="left:${pct.toFixed(1)}%">●</span>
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

function renderMemberOverview(){
  const s = memberData.summary;
  const p = memberData.profile;

  // Nearest expiring bucket for the stat tile.
  const exp = (s.expirationPoints||[]).slice().sort((a,b)=>String(a.expirationDate).localeCompare(String(b.expirationDate)));
  const nextExp = exp[0];

  const upgrade = (s.qualifyingTierOptions||[])[0];
  const upgradeTier = upgrade ? tierName(upgrade.qualifyingTargetTierCode) : null;

  const mm = s.qualifyingMillionMilerOptions||{};
  const mmTarget = mm.qualifyingMilesThreshold || 1000000;
  const mmMiles = mm.totalMmLifetimeMiles!=null ? mm.totalMmLifetimeMiles : (s.totalMmLifetimeMiles||0);

  const ach = s.personalAchieve||{};

  let html = `
    <div class="mstat-grid">
      <div class="mstat">
        <div class="l">Available miles</div>
        <div class="v">${fmtNum(s.availableBonusMiles)}</div>
        <div class="s">redeemable now</div>
      </div>
      <div class="mstat">
        <div class="l">Qualifying miles</div>
        <div class="v">${fmtNum(s.totalQualifyingMiles)}</div>
        <div class="s">period ends ${prettyDate(s.currentQualifyingPeriodEndDate)}</div>
      </div>
      <div class="mstat">
        <div class="l">Qualifying segments</div>
        <div class="v">${fmtNum(s.totalQualifyingSegments)}</div>
        <div class="s">this qualifying period</div>
      </div>
    </div>`;

  // Tier progress — VNA-app-style: one goal at a time (Keep / Upgrade tabs),
  // a headline saying exactly what's still needed, then a miles bar and a
  // segments bar with a plane marker (either target keeps/earns the tier).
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
  // If the current tier is already safe, land the user on the upgrade goal.
  const defaultGoal = (maintainDone && upgrade) ? 'upgrade' : 'maintain';
  html += `
    <div class="mpanel">
      <h3>Tier progress</h3>
      <p class="sub">Qualifying period ${prettyDate(s.currentQualifyingPeriodStartDate)} – ${prettyDate(s.currentQualifyingPeriodEndDate)} · reach the miles <em>or</em> the segments target, whichever comes first.</p>
      <div class="tier-tabs" id="tierTabs">
        <button type="button" data-goal="maintain" class="${defaultGoal==='maintain'?'active':''}">Keep ${escapeHtml(s.currentTier||'tier')}</button>
        ${upgrade?`<button type="button" data-goal="upgrade" class="${defaultGoal==='upgrade'?'active':''}">Upgrade to ${escapeHtml(upgradeTier)}</button>`:''}
      </div>
      <div id="tierGoal-maintain" style="${defaultGoal==='maintain'?'':'display:none;'}">${maintainGoal}</div>
      ${upgrade?`<div id="tierGoal-upgrade" style="${defaultGoal==='upgrade'?'':'display:none;'}">${upgradeGoal}</div>`:''}
    </div>`;

  // Million Miler
  html += `
    <div class="mpanel">
      <h3>Million Miler</h3>
      ${progBar('Lifetime qualifying miles', mmMiles, mmTarget,
        { note:`${fmtNum(s.neededMilesToMM)} miles to go · total lifetime miles (incl. bonus): ${fmtNum(s.totalLifetimeMiles)}` })}
    </div>`;

  // Expiring miles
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

  // Travel snapshot (personalAchieve)
  html += `
    <div class="mpanel">
      <h3>Last ${fmtNum(ach.periodRangeByMonth||12)} months</h3>
      <div class="mstat-grid" style="margin-bottom:0;">
        <div class="mstat"><div class="l">Trips</div><div class="v">${fmtNum(ach.totalItinerary)}</div></div>
        <div class="mstat"><div class="l">Airports visited</div><div class="v">${fmtNum(ach.totalAirport)}</div></div>
        <div class="mstat"><div class="l">Qualifying miles earned</div><div class="v">${fmtNum(ach.totalQualifyingMiles)}</div></div>
      </div>
    </div>`;

  // Referral link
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

  $('memberOverview').innerHTML = html;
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
  const copyBtn = $('mgmCopyBtn');
  if(copyBtn) copyBtn.addEventListener('click', async ()=>{
    try{
      await navigator.clipboard.writeText($('mgmLinkInput').value);
      copyBtn.textContent='Copied!';
      setTimeout(()=>{ copyBtn.textContent='Copy'; }, 1500);
    }catch(e){ $('mgmLinkInput').select(); }
  });
}

/* ---- profile & account tab ---- */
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

  $('memberProfile').innerHTML = `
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
      <h3>Account</h3>
      <div class="info-grid">
        ${infoRow('Membership no.', escapeHtml(p.mainIdentifier||s.identifierNo||''))}
        ${infoRow('Status', `<span class="${p.status==='A'?'badge-ok':'badge-warn'}">${escapeHtml(p.statusName||s.customerStatusName||'')}</span>`)}
        ${infoRow('Enrolled', `${prettyDate(p.enrolmentDate)} · ${channelNames[p.enrolmentChannel]||escapeHtml(p.enrolmentChannel||'')}`)}
        ${infoRow('Current tier', `${escapeHtml(s.currentTier||'')} (${prettyDate(s.currentTierStartDate)} → ${prettyDate(s.currentTierEndDate)})`)}
        ${infoRow('Miles balance', fmtNum(p.mainPointsBalance!=null?p.mainPointsBalance:s.availableBonusMiles))}
        ${infoRow('Redemption enabled', p.redemptionEnable?'<span class="badge-ok">Yes</span>':'<span class="badge-warn">No</span>')}
        ${infoRow('Newsletter', p.subscribe?'Subscribed':'Not subscribed')}
        ${infoRow('Household', s.joinedHousehold?'Joined':'Not joined')}
      </div>
    </div>`;
}

/* ---- upcoming flights sidebar ---- */
// The member's own last name is what the public PNR endpoints authenticate
// against, so it comes straight from the loaded profile.
function memberLastName(){
  return (memberData.profile && memberData.profile.lastName) || '';
}

function flightRowHtml(f){
  const dep = splitIsoDT(f.departureDateTime);
  const arr = splitIsoDT(f.arrivalDateTime);
  return `
    <div class="${f.flown?'fbubble-flown':''}">
      <div class="fbubble-route">
        <span class="ap">${escapeHtml(f.departAirport||'')}</span>
        <span class="arrow"><span>→</span></span>
        <span class="ap">${escapeHtml(f.arrivalAirport||'')}</span>
      </div>
      <div class="fbubble-sub">
        <span class="fno">${escapeHtml((f.marketingAirlineCode||'VN'))} ${escapeHtml(f.flightNumber||'')}</span>
        <span>${dep.date} · ${dep.time}–${arr.time}${f.flown?' · <span class="fbubble-flown-tag">flown</span>':''}</span>
      </div>
    </div>`;
}

function renderMemberFlights(){
  const bookings = memberData.upcoming||[];
  const box = $('memberFlights');
  if(!bookings.length){
    box.innerHTML = '<div class="side-empty">No upcoming flights on your account.</div>';
    return;
  }
  box.innerHTML = bookings.map((b,i)=>{
    const paid = (b.bookingPaymentStatus||'').toLowerCase()==='paid';
    const status = b.bookingPaymentStatus || (b.alreadyTicketed?'Ticketed':'—');
    return `
      <div class="fbubble" data-idx="${i}" data-pnr="${escapeHtml(b.bookingCode||'')}">
        <div class="fbubble-head">
          <div class="fbubble-top">
            <span class="fbubble-pnr">${escapeHtml(b.bookingCode||'')}</span>
            <span class="fbubble-status ${paid?'paid':'other'}">${escapeHtml(status)}</span>
          </div>
          ${(b.flights||[]).map(flightRowHtml).join('<div style="height:9px;"></div>')}
        </div>
        <div class="fbubble-more"><span>View details</span><span class="caret">▾</span></div>
        <div class="fbubble-detail" style="display:none;"></div>
      </div>`;
  }).join('');

  box.querySelectorAll('.fbubble').forEach(bubble=>{
    bubble.addEventListener('click', (e)=>{
      // Don't collapse when interacting with the expanded detail area.
      if(e.target.closest('.fbubble-detail')) return;
      toggleBookingDetail(bubble);
    });
  });
}

async function toggleBookingDetail(bubble){
  const detail = bubble.querySelector('.fbubble-detail');
  const more = bubble.querySelector('.fbubble-more');
  const isOpen = detail.style.display !== 'none';
  if(isOpen){
    detail.style.display='none';
    bubble.classList.remove('open');
    more.querySelector('.caret').textContent='▾';
    more.querySelector('span').textContent='View details';
    return;
  }
  detail.style.display='';
  bubble.classList.add('open');
  more.querySelector('.caret').textContent='▴';
  more.querySelector('span').textContent='Hide details';
  if(detail.dataset.loaded) return;

  const pnr = bubble.dataset.pnr;
  const last = memberLastName();
  if(!pnr || !last){
    detail.innerHTML = '<div class="loading">Booking reference unavailable for lookup.</div>';
    return;
  }
  detail.innerHTML = '<div class="loading">Loading booking details…</div>';
  try{
    const qs = `?lastName=${encodeURIComponent(last)}`;
    // Reservation + baggage together paint the full picture; special
    // services is skipped unless you request it — it's almost always empty.
    const [resv, bag] = await Promise.all([
      fetch(`/api/booking/${encodeURIComponent(pnr)}${qs}`).then(r=>r.json()).catch(()=>null),
      fetch(`/api/booking/${encodeURIComponent(pnr)}/baggage${qs}`).then(r=>r.json()).catch(()=>null),
    ]);
    detail.innerHTML = renderBookingDetail(resv, bag);
    detail.dataset.loaded = '1';
  }catch(e){
    detail.innerHTML = `<div class="loading">Could not load details: ${escapeHtml(e.message)}</div>`;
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
function segChip(text){ return `<span class="fchip">${text}</span>`; }

function renderBookingDetail(resv, bag){
  const r = resv && resv.data && resv.data.reservation;
  if(!r) return '<div class="loading">Reservation details unavailable (booking code / last name mismatch, or the API is down).</div>';

  let html = '';

  // Flight segments as mini cards: route + time headline, then terminal /
  // aircraft / duration as scannable chips instead of a cramped text row.
  const segs = (r.originDestinationOptions||[]).flatMap(o=>o.flightSegments||[]);
  if(segs.length){
    html += '<h4>Flights</h4>';
    segs.forEach(sg=>{
      const dep = splitIsoDT(sg.departureDateTime), arr = splitIsoDT(sg.arrivalDateTime);
      const chips = [
        sg.departureTerminalName ? segChip(`Dep terminal ${escapeHtml(sg.departureTerminalName)}`) : '',
        sg.arrivalTerminalName ? segChip(`Arr terminal ${escapeHtml(sg.arrivalTerminalName)}`) : '',
        sg.airEquipmentCode ? segChip(escapeHtml(aircraftName(sg.airEquipmentCode))) : '',
        sg.flightTime ? segChip(durationStr(sg.flightTime)) : '',
      ].filter(Boolean).join('');
      html += `
        <div class="fseg">
          <div class="fseg-head">
            <span class="fseg-no">${escapeHtml(sg.marketingAirlineCode||'VN')} ${escapeHtml(sg.flightNumber||'')}</span>
            <span class="fseg-route">${escapeHtml(sg.departureLocationCode)} ${dep.time} → ${escapeHtml(sg.arrivalLocationCode)} ${arr.time}</span>
            <span class="fseg-when">${dep.date}</span>
          </div>
          ${chips?`<div class="fseg-chips">${chips}</div>`:''}
        </div>`;
    });
  }

  // Passengers: name + seat(s) only — ticket numbers are noise here.
  const pax = r.passengers||[];
  if(pax.length){
    html += '<h4>Passengers</h4>';
    pax.forEach(px=>{
      const seats = (px.seats||[]).map(st=>st.specificSeat).filter(Boolean);
      html += drow(
        escapeHtml(`${px.title?px.title+' ':''}${px.firstName||''} ${px.lastName||''}`.trim()),
        seats.length ? `Seat ${seats.map(escapeHtml).join(' / ')}` : 'No seat selected'
      );
    });
  }

  // Baggage per direction.
  const bagDirs = bag && bag.data && (bag.data.originDestinationOptions||[]);
  if(bagDirs && bagDirs.length){
    html += '<h4>Checked baggage</h4>';
    bagDirs.forEach(d=>{
      const info = (d.passengerTypeBaggageAllowanceInfos||[])[0];
      html += drow(
        `${escapeHtml(d.departureAirportCode)}→${escapeHtml(d.arrivalAirportCode)}`,
        info ? `${info.quantity} × ${escapeHtml(info.weightInString||'')}` : 'No info'
      );
    });
  }

  // Payment / booking meta.
  html += '<h4>Booking</h4>';
  const amount = Number(r.totalAmount);
  html += drow('Trip type', r.tripTypeCode==='RT'?'Round trip':r.tripTypeCode==='OW'?'One way':escapeHtml(r.tripTypeCode||''));
  html += drow('Booked', prettyDate((r.bookedUtcDate||'').slice(0,10)));
  html += drow('Ticketed', r.alreadyTicketed?'<span class="badge-ok">Yes</span>':'<span class="badge-warn">No</span>');
  if(isFinite(amount) && amount>0) html += drow('Total paid', `${fmtNum(amount)} ${escapeHtml(r.currencyCode||'')}`);

  return html || '<div class="loading">No details available.</div>';
}

/* ==========================================================================
   Miles activity (transaction history)
   One list call per group (E = earn, B = burn) when the tab is first opened
   — both are cached server-side for a few minutes — merged into a single
   date-sorted list. Only the first 5 rows render, with "Show more" paging
   through the already-fetched data (no extra API calls).

   Flight rows don't carry their flight number / route / qualifying miles in
   the list response — only the per-transaction detail API has those — so a
   detail call is fired for each *currently visible* flight row (not all 50)
   as soon as it's rendered, and the row upgrades in place once it resolves.
   Results are cached by transaction id so re-filtering / paging never
   re-fetches one already seen. Expanding a row for the full detail panel
   reuses that same cached fetch instead of issuing a second call.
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
  }catch(e){
    if(e instanceof AuthExpiredError){ setConn(false); showMemberSignin(); return; }
    box.innerHTML = `<div class="empty-row">Could not load miles activity: ${escapeHtml(e.message||'unknown error')}</div>`;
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
// a no-op once cached or already in flight. Re-renders the list in place
// when the fetch resolves so the row upgrades from its loading state.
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
      // Only re-render if this row is still on screen (filter/paging may
      // have moved on while the request was in flight).
      if(document.querySelector(`#memberActivity .txn[data-id="${cssEscape(String(id))}"]`)) renderTransactions();
    });
}
// document.querySelector CSS.escape shim: falls back to a conservative
// manual escape on the rare runtime without window.CSS.escape.
function cssEscape(s){
  return (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

function txnRowHtml(t){
  const kind = txnKind(t);
  const miles = Number(t.bonusMiles)||0;
  const date = prettyDate(String(t.activityDate||'').slice(0,10));
  // Two different numbers can appear per row: award miles (redeemable, what
  // this transaction added/removed from the balance) and, for flights only,
  // qualifying miles (counts toward tier/Million Miler, never redeemable).
  // Labeling both explicitly and giving qualifying its own pill/color keeps
  // them from reading as "one bold number, one vague grey caption".
  let title, sub, qualLine = '', hasQual = false;

  if(kind==='flight'){
    ensureTxnDetailLoaded(t.id);
    const d = txnDetailCache[t.id];
    const a = d && !d._error ? (d.airlineTransaction||{}) : null;
    if(a && (a.flightNumber || a.itinerary)){
      title = a.flightNumber ? `VN ${escapeHtml(String(a.flightNumber))}` : escapeHtml(t.type||'Flight');
      sub = `${a.itinerary?escapeHtml(a.itinerary)+' · ':''}${date}`;
      if(a.qualifyingMiles!=null){
        hasQual = true;
        qualLine = `<span class="txn-qual" title="Qualifying miles: count toward tier &amp; Million Miler status, not redeemable">${fmtNum(a.qualifyingMiles)} qualifying miles</span>`;
      }
    }else if(d && d._error){
      // Detail fetch failed — fall back to the generic type-based line.
      title = escapeHtml(t.type||'Flight');
      sub = `${date} · ${escapeHtml(t.statusName||'')}`;
    }else{
      title = escapeHtml(t.type||'Flight');
      sub = `Loading flight details… · ${date}`;
    }
  }else{
    title = escapeHtml(t.type||t.transactionGroupName||'Transaction');
    const comment = (t.comment && t.comment!=='VN') ? ` · ${escapeHtml(String(t.comment).slice(0,60))}` : '';
    sub = `${date} · ${escapeHtml(t.statusName||'')}${comment}`;
  }

  // "Award" label only shows up when a qualifying-miles pill is also present
  // — that's the only case where two numbers share the row and need telling
  // apart; everywhere else the +/− color already says what the number means.
  const awardLabel = hasQual ? '<span class="txn-award-label">Award</span>' : '';

  return `
    <div class="txn" data-id="${escapeHtml(String(t.id))}" data-kind="${kind}">
      <div class="txn-head">
        <span class="txn-ico">${TXN_ICONS[kind]}</span>
        <div class="txn-main">
          <div class="txn-type">${title}</div>
          <div class="txn-sub">${sub}</div>
        </div>
        <div class="txn-amounts">
          ${awardLabel}
          <span class="txn-miles ${miles<0?'neg':'pos'}" title="Award miles: redeemable balance">${miles<0?'−':'+'}${fmtNum(Math.abs(miles))}</span>
          ${qualLine}
        </div>
        <span class="caret">▾</span>
      </div>
      <div class="txn-detail" style="display:none;"></div>
    </div>`;
}

function renderTransactions(){
  const box = $('memberActivity');
  const list = txnFiltered();
  const visible = list.slice(0, txnState.shown);

  const chips = `<div class="txn-filters" id="txnFilters">${TXN_FILTERS.map(f=>
    `<button type="button" data-filter="${f.id}" class="${txnState.filter===f.id?'active':''}">${f.label}</button>`
  ).join('')}</div>`;

  const rows = visible.length ? visible.map(txnRowHtml).join('') : '<div class="empty-row">No transactions in this category yet.</div>';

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
    detail.innerHTML = renderTxnDetail(cached);
    detail.dataset.loaded = '1';
    return;
  }
  detail.innerHTML = '<div class="loading">Loading transaction details…</div>';
  try{
    const j = await fetchMemberJson(`/api/member/transactions/${encodeURIComponent(id)}`);
    txnDetailCache[id] = j.data||{};
    detail.innerHTML = renderTxnDetail(j.data||{});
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

/* ---- wiring ---- */
$('memberSigninBtn').addEventListener('click', ()=>openAuthModal('member'));
$('memberRefreshBtn').addEventListener('click', ()=>{
  initMemberTab(true);
  if(txnState.loaded) initTransactionsTab(true);
});

document.querySelectorAll('#memberTabs button').forEach(b=>{
  b.addEventListener('click', ()=>{
    document.querySelectorAll('#memberTabs button').forEach(x=>x.classList.toggle('active',x===b));
    const t=b.dataset.mtab;
    $('memberOverview').style.display = t==='overview' ? '' : 'none';
    $('memberActivity').style.display = t==='activity' ? '' : 'none';
    $('memberProfile').style.display  = t==='profile'  ? '' : 'none';
    // Lazy: the two list calls only happen the first time the tab is opened.
    if(t==='activity' && token()) initTransactionsTab();
  });
});

// Whenever a sign-in succeeds anywhere in the app, (re)load member data so
// the page is ready the next time it's shown — and immediately if visible.
onAuthChanged(()=>{
  memberLoaded = false;
  txnState = { loaded:false, loading:false, items:[], shown:TXN_PAGE_SIZE, filter:'all' };
  Object.keys(txnDetailCache).forEach(k=>delete txnDetailCache[k]);
  txnDetailFetching.clear();
  $('memberActivity').innerHTML='';
  if($('tabMember').style.display !== 'none'){
    initMemberTab();
    const activeTab = document.querySelector('#memberTabs button.active');
    if(token() && activeTab && activeTab.dataset.mtab==='activity') initTransactionsTab();
  }
});
