const express = require('express');
const cors = require('cors');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3000;

// Stockage temporaire en mémoire des synchronisations envoyées par le bouton navigateur
const syncSessions = new Map();

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname)));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'Terrains Footclubs Agent' });
});

// Réception directe depuis le bouton favori (Bookmarklet) exécuté dans le navigateur connecté à Footclubs
app.post('/api/footclubs/push', (req, res) => {
  const { sessionId, clubName, players, totalFines } = req.body || {};
  if (!sessionId) {
    return res.status(400).json({ success: false, error: 'Identifiant de session manquant.' });
  }
  syncSessions.set(sessionId, {
    clubName: clubName || 'Mon Club FFF',
    players: Array.isArray(players) ? players : [],
    totalFines: Number(totalFines) || 0,
    updatedAt: Date.now()
  });
  return res.json({ success: true, count: (players || []).length });
});

// Vérification par l'interface Terrains si le bouton favori a envoyé les données Footclubs
app.get('/api/footclubs/pull/:sessionId', (req, res) => {
  const data = syncSessions.get(req.params.sessionId);
  if (!data) {
    return res.json({ ready: false });
  }
  syncSessions.delete(req.params.sessionId);
  return res.json({ ready: true, ...data });
});

app.post('/api/footclubs/collect', async (req, res) => {
  const { username, password, affiliation } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      error: 'Identifiant et mot de passe MonCompte FFF requis.'
    });
  }

  let browser = null;

  try {
    browser = await chromium.launch({
      headless: process.env.NODE_ENV === 'production',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled']
    });

    const context = await browser.newContext({
      locale: 'fr-FR',
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();

    await page.goto('https://footclubs.fff.fr', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    // Laisse le temps à l'application Angular/SPA FFF de s'initialiser
    await page.waitForTimeout(3500);

    // Ferme une éventuelle bannière cookies Didomi / FFF
    for (const frame of page.frames()) {
      const cookieBtn = frame.locator('#didomi-notice-agree-button, button:has-text("Accepter"), button:has-text("Tout accepter")').first();
      if (await cookieBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await cookieBtn.click().catch(() => {});
        await page.waitForTimeout(1000);
      }
    }

    // Cherche le formulaire dans la page principale OU dans un iframe MonCompte FFF
    const userSelector = 'input[name="username"], #username, input[name="login"], input[type="email"], input[type="text"]';
    const passSelector = 'input[name="password"], #password, input[type="password"]';

    let targetFrame = null;

    const findLoginFrame = async () => {
      for (const frame of page.frames()) {
        const uCount = await frame.locator(userSelector).count().catch(() => 0);
        const pCount = await frame.locator(passSelector).count().catch(() => 0);
        if (uCount > 0 && pCount > 0) return frame;
      }
      return null;
    };

    targetFrame = await findLoginFrame();

    // Si pas encore visible, clique sur un bouton d'accès / connexion FFF
    if (!targetFrame) {
      const trigger = page.locator('a:has-text("connecter"), button:has-text("connecter"), a:has-text("Connexion"), button:has-text("Connexion"), a:has-text("MonCompte"), button:has-text("Accéder")').first();
      if (await trigger.isVisible({ timeout: 2500 }).catch(() => false)) {
        await trigger.click().catch(() => {});
        await page.waitForTimeout(3500);
        targetFrame = await findLoginFrame();
      }
    }

    if (!targetFrame) {
      const pageTitle = await page.title().catch(() => 'Page inconnue');
      const landedUrl = page.url();
      const bodySnippet = await page.evaluate(() => {
        return (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      }).catch(() => '');
      await browser.close();
      return res.status(502).json({
        success: false,
        error: `Page FFF "${pageTitle}" (${landedUrl}) — Contenu détecté : "${bodySnippet || 'page vide / chargement JS'}"`
      });
    }

    await targetFrame.locator(userSelector).first().fill(username);
    await targetFrame.locator(passSelector).first().fill(password);
    await targetFrame.locator('button[type="submit"], input[type="submit"], button:has-text("Connexion"), button:has-text("Se connecter"), button:has-text("Valider")').first().click();

    await page.waitForTimeout(4500);
    const currentUrl = page.url();
    if (currentUrl.includes('auth') || currentUrl.includes('login')) {
      const errText = await targetFrame
        .locator('.alert-error, .kc-feedback-text, #input-error, .error-message')
        .first()
        .textContent()
        .catch(() => null);

      await browser.close();
      return res.status(401).json({
        success: false,
        error: errText ? errText.trim() : 'Identifiants MonCompte FFF refusés par la FFF.'
      });
    }

    const clubName = await page
      .locator('.club-name, .header-club, [data-testid="club-name"]')
      .first()
      .textContent()
      .then(t => t.trim())
      .catch(() => (affiliation ? `Club FFF #${affiliation}` : 'Mon Club FFF'));

    await page.goto('https://footclubs.fff.fr/licences/liste', {
      waitUntil: 'networkidle',
      timeout: 30000
    }).catch(() => {});

    await page.waitForSelector('table tbody tr', { timeout: 10000 }).catch(() => {});

    const players = await page.$$eval('table tbody tr', rows => {
      return rows
        .map((row, idx) => {
          const cols = Array.from(row.querySelectorAll('td')).map(td => td.innerText.trim());
          if (cols.length < 2) return null;

          const licCol = cols.find(c => /^\d{8,11}$/.test(c.replace(/\s/g, ''))) || String(idx + 1);
          const textCols = cols.filter(c => c !== licCol && c.length > 1);
          const fullName = textCols.slice(0, 2).join(' ').trim() || `Licencié ${idx + 1}`;
          const category =
            cols.find(c => /(senior|u\d{1,2}|vétéran|veteran|féminin|feminin|loisir)/i.test(c)) ||
            'Seniors';

          return {
            id: Date.now() + idx,
            lic: licCol.replace(/\s/g, ''),
            name: fullName,
            cat: category,
            yellows: 0,
            reds: 0,
            ban: 0,
            motif: 'Aucun avertissement',
            min: 0,
            goals: 0,
            assists: 0,
            passOk: 0,
            passMiss: 0
          };
        })
        .filter(Boolean);
    });

    await page.goto('https://footclubs.fff.fr/discipline/sanctions', {
      waitUntil: 'networkidle',
      timeout: 20000
    }).catch(() => {});

    const rawSanctions = await page
      .$$eval('table tbody tr', rows =>
        rows.map(r => Array.from(r.querySelectorAll('td')).map(td => td.innerText.trim()))
      )
      .catch(() => []);

    let totalFines = 0;
    rawSanctions.forEach(cols => {
      const rowText = cols.join(' ');
      const banMatch = rowText.match(/(\d+)\s*match/i);
      const fineMatch = rowText.match(/(\d+)\s*€/);
      const banCount = banMatch ? parseInt(banMatch[1], 10) : 0;
      const fineAmount = fineMatch ? parseInt(fineMatch[1], 10) : 0;
      totalFines += fineAmount;

      const target = players.find(
        p => rowText.includes(p.lic) || rowText.toLowerCase().includes(p.name.toLowerCase())
      );
      if (target && banCount > 0) {
        target.ban = banCount;
        target.motif = cols.find(c => c.length > 12) || 'Suspension officielle PV FFF';
      }
    });

    await browser.close();

    return res.json({
      success: true,
      clubName,
      affiliation: affiliation || '',
      players,
      totalFines
    });
  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    return res.status(500).json({
      success: false,
      error: `Erreur lors de la collecte Footclubs : ${err.message}`
    });
  }
});

app.listen(PORT, () => {
  console.log(`Agent Footclubs démarré sur le port ${PORT}`);
});
