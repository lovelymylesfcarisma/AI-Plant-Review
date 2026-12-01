// Vercel serverless function: asks Gemini to review a plant photo.
// The Gemini key lives only in Vercel's environment variable GEMINI_API_KEY (never in the browser).

const PROMPT = `You are an expert botanist. Analyze this plant from the snapshot provided by the IoT station.
Assess overall health (leaf color, texture, shape).
Provide a health score from 0 to 100 where 100 is perfectly healthy. If no plant is visible, use null for the score and say so in the analysis.
Respond with ONLY a JSON object with two keys: "score" (number or null) and "analysis" (markdown string).
Identify the plant if possible. Focus strictly on visual health assessment and identifying pests/disease. Do NOT provide care advice.`;

const MAX_IMAGE_CHARS = 3_000_000; // base64 characters (~2.2 MB)

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Use POST' });
  }

  const allowed = process.env.ALLOWED_ORIGIN;
  if (allowed && req.headers.origin && req.headers.origin !== allowed) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not set in Vercel.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const image = body && body.image;
  if (typeof image !== 'string' || image.length < 100) {
    return res.status(400).json({ error: 'Missing image.' });
  }
  if (image.length > MAX_IMAGE_CHARS) {
    return res.status(413).json({ error: 'Image is too large.' });
  }

  try {
    const model = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
    const r = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { inline_data: { mime_type: 'image/jpeg', data: image } },
                { text: PROMPT },
              ],
            },
          ],
        }),
      }
    );

    if (!r.ok) {
      console.error('Gemini error', r.status, await r.text());
      return res.status(502).json({ error: 'Gemini request failed (' + r.status + ').' });
    }

    const data: any = await r.json();
    const parts: any[] = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text: string = parts.map((p: any) => p.text || '').join('');

    let score: number | null = null;
    let analysis = text;
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        const j = JSON.parse(m[0]);
        if (typeof j.score === 'number') score = Math.max(0, Math.min(100, Math.round(j.score)));
        if (typeof j.analysis === 'string') analysis = j.analysis;
      } catch {
        // keep raw text
      }
    }
    return res.status(200).json({ score, analysis });
  } catch (e) {
    console.error('analyze failed', e);
    return res.status(500).json({ error: 'Analysis failed.' });
  }
}
