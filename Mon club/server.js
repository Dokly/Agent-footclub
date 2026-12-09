const express = require('express');
const cors = require('cors');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
// Sert directement ton application web sur la même URL que l'Agent
app.use(express.static(path.join(__dirname)));

// Point de contrôle de santé du serveur
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'Terrains Footclubs Agent' });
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
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const context = await browser.newContext({
      locale: 'fr-FR',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();

    await page.goto('https://footclubs.fff.fr', {
      waitUntil: 'networkidle',
      timeout: 45000
    });

    // Ferme une éventuelle bannière cookies FFF si présente
    const cookieBtn = page.locator('button:has-text("Accepter"), button:has-text("Tout accepter"), #didomi-notice-agree-button').first();
    if (await cookieBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      await cookieBtn.click().catch(() => {});
    }

    // Si une page intermédiaire affiche un bouton "Se connecter", clique dessus
    const loginTrigger = page.locator('a:has-text("Se connecter"), button:has-text("Se connecter"), a:has-text("Connexion")').first();
    if (await loginTrigger.isVisible({ timeout: 2500 }).catch(() => false)) {
      await loginTrigger.click().catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    }

    // Détection élargie du champ identifiant et mot de passe MonCompte FFF
    const userSelector = 'input[name="username"], #username, input[name="login"], input[type="email"], input[type="text"]:visible';
    const passSelector = 'input[name="password"], #password, input[type="password"]';

    try {
      await page.waitForSelector(userSelector, { state: 'visible', timeout: 20000 });
      await page.waitForSelector(passSelector, { state: 'visible', timeout: 10000 });
    } catch (waitErr) {
      const pageTitle = await page.title().catch(() => 'Page inconnue');
      const landedUrl = page.url();
      await browser.close();
      return res.status(502).json({
        success: false,
        error: `Formulaire FFF non détecté sur "${pageTitle}" (${landedUrl}). La FFF bloque peut-être l'IP serveur ou affiche une page intermédiaire.`
      });
    }

    await page.locator(userSelector).first().fill(username);
    await page.locator(passSelector).first().fill(password);
    await page.locator('button[type="submit"], input[type="submit"], button:has-text("Connexion"), button:has-text("Se connecter")').first().click();

    await page.waitForTimeout(4000);
    const currentUrl = page.url();
    if (currentUrl.includes('auth') || currentUrl.includes('login')) {
      const errText = await page
        .locator('.alert-error, .kc-feedback-text, #input-error')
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
