// Kleider-Finder – Server (läuft bei Vercel)
// Für Nutzer OHNE Anmeldung: nimmt das Foto an, fragt die Google-KI (Gemini) und schickt das Ergebnis zurück.
// Der Schlüssel steht NICHT hier im Code, sondern in Vercel als Umgebungsvariable GEMINI_API_KEY.

const MODELLE = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']; // erstes zuerst, zweites als Ersatz
const GRATIS_PRO_TAG = 5;   // Suchen pro Person und Tag

const PROMPT = `Du bist ein sehr genauer Mode-Experte. Analysiere ALLE gut sichtbaren Kleidungsstücke, Schuhe und Accessoires auf dem Foto (höchstens 4, das wichtigste zuerst).
So gehst du vor:
1. Lies zuerst alle sichtbaren Logos, Schriftzüge und Etiketten.
2. Achte auf Schnitt, Nähte, Reißverschlüsse, Taschen, Muster, Material und typische Design-Merkmale bekannter Marken und Modelle.
3. Nenne eine Marke nur bei klaren Hinweisen, sonst "Unbekannt". Nenne ein Modell nur, wenn du dir ziemlich sicher bist.
4. Suchbegriffe so, wie man sie in Online-Shops eintippt: Marke + Modell + Art + Farbe.
Antworte NUR mit JSON, ohne Markdown, alles auf Deutsch, kurz:
{"teile":[{"box":[ymin,xmin,ymax,xmax],"art":"z.B. Kapuzenpullover","kategorie":"hoodie|tshirt|pullover|hemd|jacke|hose|shorts|kleid|rock|sneaker|schuh|cap|tasche|sonstiges","marke":"Marke oder Unbekannt","modell":"Modell oder leer","sicherheit":"hoch|mittel|niedrig","farbe":"z.B. Schwarz","farbe_hex":"#111111","material":"z.B. Baumwolle","stil":"z.B. Streetwear","preis_ca":"z.B. 90–120 €","suchbegriffe":["3 genaue Suchbegriffe, der beste zuerst"],"produkte":[{"name":"Produktname","marke":"Marke","typ":"original|ähnlich|günstiger","kategorie":"wie oben","farbe_hex":"#hex","preis_ca":"z.B. 60 €","info":"max. 10 Wörter"}]}]}
"box" ist die Position des Teils im Bild, Werte von 0 bis 1000.
Bei "produkte" 4 Einträge pro Teil: zuerst das erkannte Original, dann ähnliche echte Produkte anderer Marken, mindestens eins günstiger.
Wenn kein Kleidungsstück zu sehen ist, antworte {"teile":[]}.`;

// Tag wechselt um Mitternacht in Kalifornien (= 9 Uhr in Deutschland), wie Googles Limit
const heute = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

// Zusätzliches Limit pro IP-Adresse (Sicherheit, falls jemand den Zähler im Browser löscht).
// Wird zurückgesetzt, wenn Vercel den Server neu startet.
const zaehler = new Map();
function zaehlePerson(ip) {
  const key = ip + '|' + heute();
  const n = zaehler.get(key) || 0;
  if (n >= GRATIS_PRO_TAG) return false;
  zaehler.set(key, n + 1);
  if (zaehler.size > 20000) zaehler.clear();
  return true;
}
function gibZurueck(ip) {
  const key = ip + '|' + heute();
  const n = zaehler.get(key) || 0;
  if (n > 0) zaehler.set(key, n - 1);
}

async function frageGemini(key, modell, bild, nachdenken) {
  const generationConfig = { responseMimeType: 'application/json', maxOutputTokens: 8192, temperature: 0.2 };
  if (nachdenken) generationConfig.thinkingConfig = { thinkingLevel: 'medium' };
  return fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modell + ':generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [
        { inline_data: { mime_type: 'image/jpeg', data: bild } },
        { text: PROMPT }
      ] }],
      generationConfig
    })
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ fehler: 'Nur POST erlaubt' });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ fehler: 'API-Schlüssel fehlt auf dem Server' });

  const bild = req.body && req.body.bild;
  if (typeof bild !== 'string' || bild.length < 100) return res.status(400).json({ fehler: 'Kein Bild geschickt' });
  if (bild.length > 4500000) return res.status(413).json({ fehler: 'Bild ist zu groß' });

  const ip = String(req.headers['x-forwarded-for'] || 'unbekannt').split(',')[0].trim();
  if (!zaehlePerson(ip)) {
    return res.status(429).json({ code: 'person', fehler: 'Deine 5 Gratis-Suchen für heute sind aufgebraucht' });
  }

  try {
    let antwort, daten;
    for (const modell of MODELLE) {
      antwort = await frageGemini(key, modell, bild, true);
      daten = await antwort.json().catch(() => ({}));
      if (antwort.status === 400) {        // "Nachdenken" nicht unterstützt → ohne versuchen
        antwort = await frageGemini(key, modell, bild, false);
        daten = await antwort.json().catch(() => ({}));
      }
      if (antwort.status !== 404) break;   // Modell gibt es nicht → nächstes probieren
    }

    if (antwort.status === 429) {
      gibZurueck(ip);
      return res.status(429).json({ code: 'global', fehler: 'Die Gratis-Suchen für alle sind heute aufgebraucht' });
    }
    if (!antwort.ok) {
      gibZurueck(ip);
      console.error('Gemini Fehler:', antwort.status, JSON.stringify(daten));
      return res.status(502).json({ fehler: 'Die KI ist gerade nicht erreichbar' });
    }

    const parts = (((daten.candidates || [])[0] || {}).content || {}).parts || [];
    const text = parts.filter(p => !p.thought).map(p => p.text || '').join('');
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a === -1 || b === -1) {
      gibZurueck(ip);
      return res.status(502).json({ fehler: 'Die KI hat keine gültige Antwort gegeben' });
    }
    return res.status(200).json(JSON.parse(text.slice(a, b + 1)));
  } catch (e) {
    gibZurueck(ip);
    console.error(e);
    return res.status(500).json({ fehler: 'Unerwarteter Fehler auf dem Server' });
  }
};
