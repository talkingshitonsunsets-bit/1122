// ═══════════════════════════════════════════════════════════════
//  Aya Healthcare Job Scraper v6
//  Fixes: location popup, Continue button, networkidle timeout
// ═══════════════════════════════════════════════════════════════

const { chromium } = require('playwright');
const fs   = require('fs');
const path = require('path');
require('dotenv').config();

const EMAIL       = process.env.AYA_EMAIL;
const PASSWORD    = process.env.AYA_PASSWORD;
const OUTPUT_FILE = path.join(__dirname, 'aya-jobs.json');
const LOG_FILE    = path.join(__dirname, 'scraper.log');
const MAP_FILE    = path.join(__dirname, 'profession-map.json');
const BASE        = 'https://my.ayahealthcare.com';
const SCAN_END    = 150;
const MAX_EMPTY   = 10;

// Known active IDs from last run — skip re-scanning if map exists
const KNOWN_IDS = [2,3,5,12,13,20,22,23,24,29,37,42,43];

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}
function load() {
  if (!fs.existsSync(OUTPUT_FILE)) return { jobs:[], lastRun:null, history:[], professionMap:{} };
  try { return JSON.parse(fs.readFileSync(OUTPUT_FILE,'utf8')); }
  catch(e) { return { jobs:[], lastRun:null, history:[], professionMap:{} }; }
}
function save(data) { fs.writeFileSync(OUTPUT_FILE, JSON.stringify(data,null,2)); }

const NON_STATES = new Set(['RN','LPN','LVN','OR','ER','ICU','CCU','RRT','CRT','OT','PT','MRI','CT','ED','US','ID','NA','NO','NP','PA']);
function extractState(text) {
  const matches = (text||'').match(/\b([A-Z]{2})\b/g) || [];
  return matches.find(m => !NON_STATES.has(m)) || '';
}
function inferSpecialty(title) {
  const t = (title||'').toLowerCase();
  if (/cvicu|cicu|ccu|sicu|micu|icu|critical care/.test(t)) return 'ICU';
  if (/\ber\b|emergency|trauma|\bed\b/.test(t))             return 'ER';
  if (/\bor\b|operating room|surgical tech|\bcst\b/.test(t))return 'OR';
  if (/l&d|l & d|labor.*delivery|obstet|maternity/.test(t)) return 'L&D';
  if (/\bnicu\b/.test(t))  return 'NICU';
  if (/\bpicu\b/.test(t))  return 'PICU';
  if (/pacu|post.?op/.test(t)) return 'PACU';
  if (/tele|step.?down|pccu|progressive/.test(t)) return 'Telemetry';
  if (/physical therapist|\bpt\b/.test(t))  return 'PT';
  if (/occupational|\bot\b/.test(t))        return 'OT';
  if (/speech|slp/.test(t))                return 'SLP';
  if (/respir|rrt|\bcrt\b/.test(t))        return 'Respiratory';
  if (/rad tech|radiolog|imaging|mri tech|ct tech|ultrasound|sono/.test(t)) return 'Radiology';
  if (/echo|cath lab|cardio tech/.test(t)) return 'Cath Lab';
  if (/neuro/.test(t))   return 'Neuro';
  if (/oncol|infusion/.test(t)) return 'Oncology';
  if (/psych|behav/.test(t))    return 'Psych';
  if (/ortho/.test(t))          return 'Ortho';
  return 'Med/Surg';
}
function inferProfession(title, label) {
  if (label && label !== 'Search jobs') return label;
  const allied = ['physical therapist','occupational','speech','slp','rad tech','radiolog',
    'ultrasound','sono','respiratory','rrt','cst','surgical tech','echo','cath','mri tech','ct tech'];
  return allied.some(k=>(title||'').toLowerCase().includes(k)) ? 'Allied' : 'Nursing';
}

// ── Dismiss any popups/modals ─────────────────────────────────
async function dismissPopups(page) {
  const dismissSels = [
    // Location popup
    'button:has-text("Deny")',
    'button:has-text("Block")',
    'button:has-text("Don\'t Allow")',
    'button:has-text("Not Now")',
    'button:has-text("No Thanks")',
    'button:has-text("Skip")',
    'button:has-text("Close")',
    '[aria-label="Close"]',
    '[class*="dismiss"]',
    '[class*="modal-close"]',
    '[class*="close-btn"]',
  ];
  for (const s of dismissSels) {
    try {
      const el = page.locator(s).first();
      if (await el.count() > 0 && await el.isVisible()) {
        await el.click();
        log(`Dismissed popup: ${s}`);
        await page.waitForTimeout(500);
      }
    } catch(e) {}
  }
}

// ── Login with Auth0 flow ─────────────────────────────────────
async function login(page) {
  log('Navigating to login...');

  // Block geolocation permission requests
  await page.context().grantPermissions([]);

  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2500);
  await dismissPopups(page);
  await page.screenshot({ path: path.join(__dirname, 'debug-1-login.png') });
  log(`Login URL: ${page.url()}`);

  // Fill email
  const emailSels = ['input[name="email"]','input[type="email"]','input[name="username"]','#email','#username'];
  let emailDone = false;
  for (const s of emailSels) {
    try {
      await page.waitForSelector(s, { timeout: 5000 });
      await page.fill(s, EMAIL);
      log(`✓ Email: ${s}`);
      emailDone = true;
      break;
    } catch(e) {}
  }
  if (!emailDone) {
    log('✗ Email field not found');
    await page.screenshot({ path: path.join(__dirname, 'debug-no-email.png') });
    return false;
  }

  await page.waitForTimeout(400);

  // Click Continue / submit button after email (Auth0 two-step)
  // Try every possible button selector, then fall back to pressing Enter
  await page.waitForTimeout(500);
  const continueSels = [
    'button:has-text("Continue")',
    'button:has-text("Next")',
    'button:has-text("Log In")',
    'button:has-text("Login")',
    'button:has-text("Sign in")',
    'button:has-text("Sign In")',
    'button[type="submit"]',
    'button[data-action-button-primary="true"]',
    '[class*="submit"]',
    '[class*="login-btn"]',
    '[class*="auth-btn"]',
  ];
  let clickedContinue = false;
  for (const s of continueSels) {
    try {
      const el = page.locator(s).first();
      if (await el.count() > 0 && await el.isVisible()) {
        await el.click();
        log(`✓ Clicked Continue: ${s}`);
        clickedContinue = true;
        await page.waitForTimeout(2000);
        break;
      }
    } catch(e) {}
  }
  if (!clickedContinue) {
    // Last resort — press Enter on the email field
    log('No Continue button found — pressing Enter on email field');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2000);
  }

  await dismissPopups(page);

  // Fill password
  const passSels = ['input[name="password"]','input[type="password"]','#password'];
  let passDone = false;
  for (const s of passSels) {
    try {
      await page.waitForSelector(s, { timeout: 6000 });
      await page.fill(s, PASSWORD);
      log(`✓ Password: ${s}`);
      passDone = true;
      break;
    } catch(e) {}
  }
  if (!passDone) {
    log('✗ Password field not found');
    await page.screenshot({ path: path.join(__dirname, 'debug-no-password.png') });
    return false;
  }

  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(__dirname, 'debug-2-filled.png') });

  // Submit
  const submitSels = [
    'button[type="submit"]',
    'button:has-text("Log In")',
    'button:has-text("Login")',
    'button:has-text("Sign in")',
    'button:has-text("Sign In")',
    'button:has-text("Continue")',
  ];
  for (const s of submitSels) {
    try {
      const el = page.locator(s).first();
      if (await el.count() > 0 && await el.isVisible()) {
        await el.click();
        log(`✓ Submitted: ${s}`);
        break;
      }
    } catch(e) {}
  }

  // Wait for redirect to my.ayahealthcare.com
  try {
    await page.waitForURL('**/my.ayahealthcare.com/**', { timeout: 25000 });
  } catch(e) {
    log(`Redirect wait timed out: ${page.url()}`);
  }

  await page.waitForTimeout(3000);
  await dismissPopups(page);
  await page.screenshot({ path: path.join(__dirname, 'debug-3-after-login.png') });
  log(`After login: ${page.url()}`);

  const ok = !page.url().includes('login.ayahealthcare.com') && !page.url().includes('/login');
  log(ok ? '✓ Login successful' : '✗ Login failed — check debug-3-after-login.png');
  return ok;
}

// ── Navigate to a profession page safely ─────────────────────
async function gotoJobs(page, profId) {
  const url = `${BASE}/jobs/search/details/filters?profession=${profId}`;
  // Use domcontentloaded — networkidle times out on large job lists
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);
  await dismissPopups(page);
}

// ── Check if a profession ID has jobs ────────────────────────
async function checkProfession(page, id) {
  try {
    await gotoJobs(page, id);
    const r = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const countMatch = text.match(/(\d+)\s+(?:jobs?|results?|positions?|openings?)/i);
      const noResults = /no\s+(jobs?|results?)|0\s+(jobs?|results?)|no\s+open/i.test(text);
      const cards = document.querySelectorAll('[class*="job"],[class*="position"],[class*="result"],[class*="card"]').length;
      return {
        jobCount: countMatch ? parseInt(countMatch[1]) : null,
        noResults,
        cards,
        heading: (document.querySelector('h1,h2,h3')||{}).innerText || ''
      };
    });
    const hasJobs = !r.noResults && (r.jobCount > 0 || r.cards > 5);
    return { id, hasJobs, ...r };
  } catch(e) {
    return { id, hasJobs: false, error: e.message };
  }
}

// ── Scrape all jobs from a profession page ────────────────────
async function scrapeJobs(page, profId, label) {
  log(`  Scraping ID ${profId}: ${label}`);
  const jobs = [];

  try {
    await gotoJobs(page, profId);

    // Scroll + paginate to load all jobs
    let pageNum = 1;
    while (true) {
      // Scroll to bottom to trigger lazy loading
      let prev = 0, scrolls = 0;
      while (scrolls < 50) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(800);
        const h = await page.evaluate(() => document.body.scrollHeight);
        if (h === prev) break;
        prev = h; scrolls++;
      }

      // Check for next page button
      const nextSels = [
        'button:has-text("Next")', 'a:has-text("Next")',
        '[aria-label*="next" i]', '[class*="next-page"]',
        'button[aria-label="Next"]'
      ];
      let hasNext = false;
      for (const s of nextSels) {
        try {
          const el = page.locator(s).first();
          if (await el.count() > 0 && await el.isEnabled() && await el.isVisible()) {
            await el.click();
            await page.waitForTimeout(3500); // Wait for Angular to render cards
            pageNum++;
            log(`    → page ${pageNum}`);
            hasNext = true;
            break;
          }
        } catch(e) {}
      }
      if (!hasNext) break;
      if (pageNum > 500) { log('    Safety cap hit at 500 pages'); break; }
    }

    // Extract job data — targets Aya's exact DOM structure
    // Key class: .job-details-container with sections for location, facility, specialty, pay
    const raw = await page.evaluate(() => {
      const results = [];

      // Primary selector — exact class from Aya's Angular app
      let cards = Array.from(document.querySelectorAll('.job-details-container'));
      let usedSel = '.job-details-container';

      // Fallbacks if primary doesn't work
      if (cards.length === 0) {
        const fallbacks = [
          '[class*="job-details"]',
          '[class*="job-card"]',
          '[class*="JobCard"]',
          '[class*="job-result"]',
          '[class*="search-result-item"]',
        ];
        for (const sel of fallbacks) {
          const found = Array.from(document.querySelectorAll(sel))
            .filter(el => (el.innerText||'').length > 15);
          if (found.length > 0) { cards = found; usedSel = sel; break; }
        }
      }

      // Last resort fallback
      if (cards.length === 0) {
        cards = Array.from(document.querySelectorAll('*')).filter(el => {
          const t = el.innerText || '';
          return t.includes('$') && t.includes('weekly') &&
                 t.length > 30 && t.length < 800 &&
                 el.children.length >= 1 && el.children.length <= 30;
        });
        usedSel = 'fallback-weekly';
      }

      cards.slice(0, 2000).forEach(card => {
        const text = card.innerText || '';
        if (text.length < 15) return;

        // Location: .location h4 contains "City, State"
        const locEl = card.querySelector('.location h4, .location h3, .location h2');
        const location = locEl ? locEl.innerText.trim() : '';

        // Facility name: .facility-name h2
        const facilityEl = card.querySelector('.facility-name h2, .facility-name');
        const facility = facilityEl ? facilityEl.innerText.trim().replace(/\s+/g,' ') : '';

        // Specialty: section containing specialty icon text
        // Look for text after the specialty mat-icon
        const sections = Array.from(card.querySelectorAll('section'));
        let specialty = '', shift = '', openings = '';
        sections.forEach(sec => {
          const t = sec.innerText.trim();
          // Specialty section has svgicon="specialty"
          if (sec.querySelector('[data-mat-icon-name="specialty"]') || sec.querySelector('[svgicon="specialty"]')) {
            specialty = t.replace(/[^a-zA-Z\s\/]/g,'').trim();
          }
          // Shift section has svgicon="time"
          if (sec.querySelector('[data-mat-icon-name="time"]') || sec.querySelector('[svgicon="time"]')) {
            shift = t;
          }
          // Openings section has svgicon="myTeam"
          if (sec.querySelector('[data-mat-icon-name="myTeam"]') || sec.querySelector('[svgicon="myTeam"]')) {
            openings = t.trim();
          }
        });

        // Pay: [data-qa-id^="payRate"]
        const payEl = card.querySelector('[data-qa-id^="payRate"]');
        const pay = payEl ? payEl.innerText.trim() : '';

        // Job ID from data-qa-id attribute (e.g. payRate-3180752)
        const jobId = payEl ? (payEl.getAttribute('data-qa-id')||'').replace('payRate-','') : null;

        // Link
        const link = card.closest('a[href]') || card.querySelector('a[href]');
        const href = link ? link.href : '';

        // Title = specialty (that's what Aya calls it) or facility type
        // Use the specialty field as the job title
        const title = specialty || facility || text.split('\n')[0].trim();

        if (title && title.length > 1) {
          results.push({ title, location, facility, specialty, pay, shift, openings, href, jobId });
        }
      });

      return { count: cards.length, sel: usedSel, jobs: results };
    });

    log(`    ${raw.count} cards → ${raw.jobs.length} jobs [${raw.sel}]`);

    const now = new Date().toISOString();
    raw.jobs.forEach(j => {
      // Location from Aya is "City, State" — extract state from it
      const locParts = (j.location||'').split(',');
      const city  = locParts[0] ? locParts[0].trim() : '';
      const state = locParts[1] ? locParts[1].trim().slice(0,2) : extractState(j.location);

      // Use Aya's specialty field as the specialty; infer if missing
      const specLabel = j.specialty && j.specialty.length > 1 ? j.specialty : inferSpecialty(j.title);

      jobs.push({
        id: j.jobId || (j.title + state + j.pay).replace(/\W/g,'').slice(0, 28),
        title: j.title,
        facility: j.facility || '',
        city,
        state,
        location: j.location,
        profession: inferProfession(j.title, label),
        specialty: specLabel,
        pay: j.pay,
        shift: j.shift,
        openings: j.openings || '',
        url: j.href || `${BASE}/jobs/search/details/filters?profession=${profId}`,
        firstSeen: now, lastSeen: now, status: 'active', daysOpen: 0
      });
    });

  } catch(e) {
    log(`  ERROR scraping ID ${profId}: ${e.message.slice(0,100)}`);
  }

  return jobs;
}

// ── Main ─────────────────────────────────────────────────────
(async () => {
  log('═══════════════════════════════════════════════════');
  log('Aya Scraper v6');
  if (!EMAIL || !PASSWORD) { log('ERROR: Missing .env credentials'); process.exit(1); }

  const browser = await chromium.launch({
    headless: false,
    slowMo: 50,
    args: ['--no-sandbox', '--start-maximized']
  });

  // Block location permission so the popup never appears
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },

    permissions: []   // Deny all permission requests including location
  });

  // Also intercept any permission dialogs at the browser level
  ctx.on('page', p => {
    p.on('dialog', async dialog => {
      log(`Auto-dismissing dialog: ${dialog.message().slice(0,50)}`);
      await dialog.dismiss().catch(()=>{});
    });
  });

  const page = await ctx.newPage();

  // Auto-deny any permission popups from the page itself
  await ctx.route('**/*', route => route.continue());

  const allJobs = [];
  const professionMap = {};

  try {
    const loggedIn = await login(page);
    if (!loggedIn) {
      log('Aborting — login failed. Check debug-*.png files.');
      await browser.close();
      process.exit(1);
    }

    // Use known IDs from last run if map exists, otherwise re-scan
    let activeIds = [];
    if (fs.existsSync(MAP_FILE)) {
      log('\nUsing saved profession map from last run...');
      const savedMap = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
      activeIds = Object.entries(savedMap).map(([id, label]) => ({ id: parseInt(id), label }));
      log(`Loaded ${activeIds.length} profession IDs from map`);
      Object.assign(professionMap, savedMap);
    } else {
      // Phase 1: scan
      log(`\nPhase 1: Scanning IDs 1–${SCAN_END}...`);
      let consecutive = 0;
      for (let id = 1; id <= SCAN_END; id++) {
        const r = await checkProfession(page, id);
        if (r.hasJobs) {
          consecutive = 0;
          const label = r.heading && r.heading !== 'Search jobs' ? r.heading : `Profession ${id}`;
          professionMap[id] = label;
          activeIds.push({ id, label });
          log(`✓ ID ${id}: "${label}" (jobs:${r.jobCount} cards:${r.cards})`);
        } else {
          consecutive++;
          log(`  ID ${id}: empty [${consecutive}]`);
          if (consecutive >= MAX_EMPTY) {
            log(`Stopping after ${MAX_EMPTY} consecutive empty`);
            break;
          }
        }
        await page.waitForTimeout(300);
      }
      log(`\nFound ${activeIds.length} active IDs`);
      fs.writeFileSync(MAP_FILE, JSON.stringify(professionMap, null, 2));
    }

    // Phase 2: scrape
    log(`\nPhase 2: Scraping ${activeIds.length} professions...`);
    for (const prof of activeIds) {
      const jobs = await scrapeJobs(page, prof.id, prof.label);
      allJobs.push(...jobs);
      log(`✓ ID ${prof.id} (${prof.label}): ${jobs.length} jobs`);
      await page.waitForTimeout(600);
    }

  } catch(e) {
    log(`FATAL: ${e.message}`);
    try { await page.screenshot({ path: path.join(__dirname,'error-fatal.png') }); } catch(_) {}
  } finally {
    await browser.close();
  }

  log(`\nTotal scraped: ${allJobs.length}`);

  // Diff against previous
  const prev = load();
  const prevMap = new Map(prev.jobs.map(j => [j.id, j]));
  const currMap = new Map(allJobs.map(j => [j.id, j]));
  const now = new Date().toISOString();
  let newC = 0, remC = 0;
  const final = [];

  allJobs.forEach(job => {
    if (prevMap.has(job.id)) {
      const p = prevMap.get(job.id);
      final.push({ ...p, lastSeen: now, status: 'active', daysOpen: Math.floor((Date.now()-new Date(p.firstSeen))/86400000) });
    } else {
      final.push({ ...job, status: 'new' });
      newC++;
    }
  });
  prev.jobs.forEach(job => {
    if (!currMap.has(job.id) && job.status !== 'removed') {
      final.push({ ...job, status: 'removed', removedDate: now });
      remC++;
    }
  });

  save({
    lastRun: now,
    totalActive: final.filter(j => j.status !== 'removed').length,
    newThisCycle: newC,
    removedThisCycle: remC,
    professionMap,
    jobs: final,
    history: [...(prev.history||[]).slice(-30), { date:now, total:final.length, new:newC, removed:remC }]
  });

  log(`✓ Saved: ${final.length} total · ${newC} new · ${remC} removed`);
  log('═══════════════════════════════════════════════════');
})();
