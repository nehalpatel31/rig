import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const OWNER_CODE = 'own-fdf7f6e5f3521cfa';

const MEGA_PULSE = {
  owner: OWNER_CODE,
  agents: {
    pulse: { wakes: 'pulse', may: ['answer'] },
    'test-writer': { wakes: 'test', may: ['test'] },
  },
};

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function verifyWebhook(
  rawBody: string,
  headers: IncomingMessage['headers'],
  pingKey: string,
): boolean {
  const id = String(headers['webhook-id'] ?? '');
  const ts = String(headers['webhook-timestamp'] ?? '');
  const sigHeader = String(headers['webhook-signature'] ?? '');
  if (!id || !ts || !sigHeader || !pingKey) return false;

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) {
    return false;
  }

  const secret = pingKey.startsWith('whsec_') ? pingKey.slice(6) : pingKey;
  const keyBytes = Buffer.from(secret, 'base64');
  const expected = crypto
    .createHmac('sha256', keyBytes)
    .update(`${id}.${ts}.${rawBody}`)
    .digest('base64');

  const sigs = sigHeader.split(' ').map((s) => s.trim()).filter(Boolean);
  for (const s of sigs) {
    const [ver, val] = s.split(',', 2);
    if (ver === 'v1' && val) {
      const a = Buffer.from(val);
      const b = Buffer.from(expected);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    }
  }
  return false;
}

async function callLLM(system: string, user: string, jsonMode = false): Promise<string> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${geminiKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          ...(jsonMode ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
        }),
      },
    );
    const data = (await res.json()) as any;
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text) return text;
    throw new Error(`Gemini error: ${JSON.stringify(data)}`);
  }

  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${openaiKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    const data = (await res.json()) as any;
    const text = data?.choices?.[0]?.message?.content;
    if (text) return text;
    throw new Error(`OpenAI error: ${JSON.stringify(data)}`);
  }

  const azureKey = process.env.AZURE_OPENAI_KEY;
  const azureEndpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const azureDeployment = process.env.AZURE_OPENAI_DEPLOYMENT;
  if (azureKey && azureEndpoint && azureDeployment) {
    const base = azureEndpoint.replace(/\/$/, '');
    const res = await fetch(
      `${base}/openai/deployments/${azureDeployment}/chat/completions?api-version=2024-10-21`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'api-key': azureKey,
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      },
    );
    const data = (await res.json()) as any;
    const text = data?.choices?.[0]?.message?.content;
    if (text) return text;
    throw new Error(`Azure OpenAI error: ${JSON.stringify(data)}`);
  }

  throw new Error('No GEMINI_API_KEY, OPENAI_API_KEY, or AZURE_OPENAI_KEY configured');
}

async function handlePulse(payload: { phrase?: string; tracker?: string; reply: string }) {
  if (!payload.phrase) {
    await fetch(payload.reply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'pulse stopped: missing phrase' }),
    });
    return;
  }

  if (!payload.tracker) {
    await fetch(payload.reply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'pulse stopped: missing tracker' }),
    });
    return;
  }

  const trackerRes = await fetch(payload.tracker);
  if (!trackerRes.ok) {
    await fetch(payload.reply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `pulse stopped: tracker returned ${trackerRes.status}` }),
    });
    return;
  }

  const trackerData = (await trackerRes.json()) as { issues?: any[] };
  const openIssues = (trackerData.issues ?? []).filter((i) => i.state === 'open');
  if (openIssues.length === 0) {
    await fetch(payload.reply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'pulse stopped: nothing open' }),
    });
    return;
  }

  const answer = await callLLM(
    'You are the rig pulse agent. Answer in <= 2000 characters. Include: (1) Rook\'s exact phrase quoted, (2) one open issue that matters as #N, (3) one concrete recommendation tied to that issue. Never call an open issue shipped.',
    `Phrase: ${payload.phrase}\n\nOpen issues from live tracker:\n${JSON.stringify(openIssues, null, 2)}`,
  );

  await fetch(payload.reply, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: answer.slice(0, 2000) }),
  });
}

async function handleTest(payload: { issue: number; reply: string; files: Record<string, string> }) {
  const raw = await callLLM(
    'You are the rig test-writer agent. Write a Vitest test file that reproduces the bug in the given issue and fails (red) on the base files. Return ONLY valid JSON with keys: "path" (e.g. "test/issue-12.test.ts"), "test" (the full TypeScript test source), and "red" (short explanation of how it fails on the base code).',
    `Issue #${payload.issue}\n\nFiles:\n${Object.entries(payload.files)
      .map(([k, v]) => `--- ${k} ---\n${v}`)
      .join('\n\n')}`,
    true,
  );

  const match = raw.match(/\{[\s\S]*\}/);
  const cleaned = match ? match[0] : raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned) as { path: string; test: string; red: string };

  await fetch(payload.reply, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsed),
  });
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? '/';

  if (req.method === 'GET' && url.startsWith('/.well-known/mega-pulse.json')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(MEGA_PULSE));
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, owner: OWNER_CODE }));
    return;
  }

  if (req.method === 'POST') {
    const rawBody = await readRawBody(req);
    const pingKey = process.env.PING_KEY ?? '';
    if (!verifyWebhook(rawBody, req.headers, pingKey)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid signature' }));
      return;
    }

    const payload = JSON.parse(rawBody);
    try {
      if (payload.kind === 'pulse') {
        await handlePulse(payload);
      } else if (payload.kind === 'test') {
        await handleTest(payload);
      }
    } catch (err) {
      console.error('Handler error:', err);
    }

    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(405, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}
