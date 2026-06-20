// api/optimize.js
// This runs on Vercel's server, NOT in the browser.
// Your ANTHROPIC_API_KEY is read from an environment variable you set
// in the Vercel dashboard — it is never exposed to visitors.

// ── Very simple in-memory rate limiter ──────────────────────────────
// Limits each visitor (by IP) to a small number of requests per hour.
// NOTE: this resets whenever the serverless function cold-starts, so it's
// a basic deterrent, not a bulletproof system. For heavier traffic,
// use a real store like Upstash Redis or Vercel KV.
const requestLog = new Map(); // ip -> array of timestamps (ms)
const MAX_REQUESTS_PER_HOUR = 8;
const WINDOW_MS = 60 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const timestamps = (requestLog.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (timestamps.length >= MAX_REQUESTS_PER_HOUR) {
    requestLog.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  requestLog.set(ip, timestamps);
  return false;
}

export default async function handler(req, res) {
  // Only allow POST
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Basic rate limiting by IP
  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';

  if (isRateLimited(ip)) {
    return res.status(429).json({
      error: 'Too many requests. Please try again later (limit: 8 per hour per visitor).'
    });
  }

  const { resumeText, role } = req.body || {};

  if (!resumeText || typeof resumeText !== 'string' || resumeText.trim().length < 50) {
    return res.status(400).json({ error: 'Please provide resume text (at least a few lines).' });
  }

  // Cap input length so one visitor can't send a huge payload and run up costs
  const trimmedResume = resumeText.slice(0, 8000);

  const roleNote = role ? `The candidate is targeting a role as: ${role}.` : '';

  const systemPrompt = `You are an elite professional resume writer with 15+ years of experience helping candidates land jobs at top companies worldwide. Your rewrites are ATS-optimized, concise, powerful, and genuinely improve candidates' chances.

You MUST respond with valid JSON only — no markdown fences, no extra text before or after. The JSON must have exactly these keys:

{
  "ats_score": <integer 0-100, realistic ATS score of the ORIGINAL resume>,
  "ats_score_new": <integer 0-100, estimated ATS score after your rewrite>,
  "impact_score": <integer 0-100, overall impact of the optimized resume>,
  "keyword_density": <integer 0-100, keyword density score>,
  "keywords_added": [<list of 5-10 strong industry keywords you added or emphasized>],
  "improvements": [
    {"icon": "✅", "text": "<specific improvement you made>"},
    ... (provide 5-7 improvements)
  ],
  "optimized_resume": "<the FULL rewritten resume as plain text with clear sections — use \\n for newlines, NO markdown formatting>"
}

Rules for the rewrite:
- Write in a clean, professional resume format: name/contact → summary → experience → education → skills
- Use strong action verbs: Led, Built, Architected, Drove, Delivered, Engineered, Spearheaded, Scaled, etc.
- Where the user mentions numbers or results, emphasize them. Where they don't, add plausible impact framing ("resulting in X improvement")
- Add relevant keywords naturally for ATS scanners
- Remove filler phrases like "responsible for" and "helped with"
- Keep bullet points concise, result-oriented, and scannable
- Do NOT invent companies, dates, institutions, or roles — work only with what is provided
- Keep all real facts, just improve language and structure`;

  const userPrompt = `Here is my current resume. Please optimize it fully and return the JSON response as described.

${roleNote}

MY RESUME:
${trimmedResume}`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 3000,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }]
      })
    });

    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));
      console.error('Anthropic API error:', errBody);
      return res.status(502).json({
        error: errBody.error?.message || `Anthropic API error (${response.status})`
      });
    }

    const data = await response.json();
    const rawText = (data.content || []).map(b => b.text || '').join('');
    const clean = rawText.replace(/```json|```/gi, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch (parseErr) {
      console.error('Failed to parse model output as JSON:', rawText);
      return res.status(502).json({ error: 'The AI returned an unexpected format. Please try again.' });
    }

    return res.status(200).json(parsed);

  } catch (err) {
    console.error('Server error:', err);
    return res.status(500).json({ error: 'Server error. Please try again shortly.' });
  }
}
