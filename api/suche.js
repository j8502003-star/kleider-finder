// Kleider-Finder – Server (läuft bei Vercel)
// Für Nutzer OHNE Anmeldung: nimmt das Foto an, fragt die Google-KI (Gemini) und schickt das Ergebnis zurück.
// Der Schlüssel steht NICHT hier im Code, sondern in Vercel als Umgebungsvariable GEMINI_API_KEY.

const MODELLE = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']; // erstes zuerst, zweites als Ersatz
const GRATIS_PRO_TAG = 5;   // Suchen pro Person und Tag

const PROMPT = `Du bist ein Mode-Experte. Finde heraus, welches Kleidungsstück auf dem Foto ist.
Achte dafür genau auf Logos, Schriftzüge, Etiketten, Nähte, Reißverschlüsse, Taschen, Muster, Material und typische Design-Merkmale bekannter Marken.
Rate die Marke nur, wenn es Hinweise gibt; sonst "Unbekannt".
Antworte NUR mit JSON, ohne Markdown, alles auf Deutsch, kurz:
{"art":"z.B. Kapuzenpullover","marke":"Marke oder Unbekannt","modell":"vermutetes Modell oder leer","sicherheit":"hoch|mittel|niedrig",
"farbe":"z.B. Schwarz","material":"z.B. Baumwolle","stil":"z.B. Streetwear, oversized","preis_ca":"typischer Neupreis, z.B. 90–120 €",
"suchbegriffe":["3-4 genaue Suchbegriffe für Online-Shops mit Marke, Modell und Farbe, der beste zuerst"],
"produkte":[{"name":"Produktname","marke":"Marke","typ":"original|ähnlich|günstiger","preis_ca":"z.B. 60 €","info":"max. 10 Wörter, warum es passt"}]}
Bei "produkte" 5 Einträge: zuerst das erkannte Original, dann ähnliche Teile anderer Marken, mindestens eins davon günstiger. Nur echte, bekannte Produkte.
Wenn auf dem Foto kein Kleidungsstück ist, setze "art" auf "Kein Kleidungsstück".`;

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

async function frageGemini(key, modell, bild) {
  return fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modell + ':generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [
        { inline_data: { mime_type: 'image/jpeg', data: bild } },
        { text: PROMPT }
      ] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1500 }
    })
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ fehler: 'Nur POST erlaubt' });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ fehler: 'API-Schlüssel fehlt auf dem Server' });

  const bild = req.body && req.body.bild;
  if (typeof bild !== 'string' || bild.length < 100) return res.status(400).json({ fehler: 'Kein Bild geschickt' });
  if (bild.length > 4000000) return res.status(413).json({ fehler: 'Bild ist zu groß' });

  const ip = String(req.headers['x-forwarded-for'] || 'unbekannt').split(',')[0].trim();
  if (!zaehlePerson(ip)) {
    return res.status(429).json({ code: 'person', fehler: 'Deine 5 Gratis-Suchen für heute sind aufgebraucht' });
  }

  try {
    let antwort, daten;
    for (const modell of MODELLE) {
      antwort = await frageGemini(key, modell, bild);
      daten = await antwort.json().catch(() => ({}));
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
    const text = parts.map(p => p.text || '').join('');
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
