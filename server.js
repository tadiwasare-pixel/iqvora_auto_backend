import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { collectTopic } from './workers/collector.js';
import { createDriveBackup } from './workers/drive.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const supabase = createClient(process.env.SUPABASE_URL || '', process.env.SUPABASE_SERVICE_ROLE_KEY || '', {
  auth: { persistSession: false }
});
const activeWorkers = new Set();
let stopping = false;
let paused = true;
let currentJobId = null;
let lastError = null;
let lastBackupAt = null;
let processedSinceBackup = 0;
const workerCount = Math.max(1, Math.min(10, Number(process.env.WORKER_COUNT || 2)));
const perHourLimit = Math.max(1, Number(process.env.MAX_TOPICS_PER_HOUR || 120));
const startedAt = new Date().toISOString();

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: (process.env.DASHBOARD_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean), credentials: false }));
app.use(express.json({ limit: '1mb' }));

function auth(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;
  const supplied = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected || '');
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
function requireConfig(res) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.ADMIN_TOKEN) {
    res.status(503).json({ error: 'Configure SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and ADMIN_TOKEN.' });
    return false;
  }
  return true;
}
async function logEvent(level, message, details = {}) {
  try { await supabase.from('scraper_events').insert({ level, message, details }); } catch {}
}
async function claimTopic() {
  const { data, error } = await supabase.rpc('claim_next_topic', { p_job_id: currentJobId });
  if (error) throw error;
  return data?.[0] || null;
}
async function processOne() {
  const row = await claimTopic();
  if (!row) return false;
  try {
    const result = await collectTopic(row.topic, {
      gemini: process.env.GEMINI_API_KEY,
      groq: process.env.GROQ_API_KEY,
      openrouter: process.env.OPENROUTER_API_KEY,
      hf: process.env.HF_TOKEN
    });
    const payload = {
      topic_id: row.id,
      job_id: row.job_id,
      topic: row.topic,
      question: result.question,
      answer: result.answer,
      sources: result.sources,
      providers: result.providers,
      created_at: new Date().toISOString()
    };
    const { error: saveError } = await supabase.from('scraper_records').insert(payload);
    if (saveError) throw saveError;
    await supabase.from('scraper_topics').update({ status: 'done', completed_at: new Date().toISOString() }).eq('id', row.id);
    await supabase.from('provider_usage').insert((result.providers || []).map(provider => ({
      provider, topic_id: row.id, job_id: row.job_id, status: 'success'
    })));
    processedSinceBackup++;
    await logEvent('success', `Completed: ${row.topic}`, { topic_id: row.id, providers: result.providers });
    const interval = Math.max(1, Number(process.env.BACKUP_EVERY_RECORDS || 1000));
    if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON && process.env.GOOGLE_DRIVE_FOLDER_ID && processedSinceBackup >= interval) {
      await runBackup();
    }
  } catch (err) {
    await supabase.from('scraper_topics').update({
      status: 'failed', error_message: String(err.message || err), completed_at: new Date().toISOString()
    }).eq('id', row.id);
    lastError = String(err.message || err);
    await logEvent('error', `Failed: ${row.topic}`, { error: lastError });
  }
  return true;
}
async function workerLoop(id) {
  while (!stopping) {
    if (paused || !currentJobId) { await new Promise(r => setTimeout(r, 1000)); continue; }
    try {
      const worked = await processOne();
      if (!worked) { paused = true; await logEvent('info', 'Queue empty; processing paused.'); }
      else await new Promise(r => setTimeout(r, Math.ceil(3600000 / perHourLimit)));
    } catch (err) {
      lastError = String(err.message || err);
      await logEvent('error', `Worker ${id}: ${lastError}`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}
async function runBackup() {
  const { data, error } = await supabase.from('scraper_records')
    .select('topic,question,answer,sources,providers,created_at')
    .order('id', { ascending: true }).limit(10000);
  if (error) throw error;
  const uploaded = await createDriveBackup(data || []);
  lastBackupAt = new Date().toISOString();
  processedSinceBackup = 0;
  await logEvent('success', `Google Drive backup uploaded: ${uploaded.name}`, { file_id: uploaded.id });
  return uploaded;
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'iqvora-auto-scraper', startedAt }));
app.use('/api', auth);

app.get('/api/status', async (_req, res) => {
  if (!requireConfig(res)) return;
  const [topics, records, events, usage] = await Promise.all([
    supabase.from('scraper_topics').select('status', { count: 'exact', head: true }),
    supabase.from('scraper_records').select('id', { count: 'exact', head: true }),
    supabase.from('scraper_events').select('id,message,level,created_at,details').order('created_at', { ascending: false }).limit(10),
    supabase.from('provider_usage').select('provider', { count: 'exact', head: true }).gte('created_at', new Date(new Date().setHours(0,0,0,0)).toISOString())
  ]);
  const { count: total } = topics;
  const { count: done } = await supabase.from('scraper_topics').select('id', { count: 'exact', head: true }).eq('status', 'done');
  const { count: failed } = await supabase.from('scraper_topics').select('id', { count: 'exact', head: true }).eq('status', 'failed');
  const { data: current } = await supabase.from('scraper_topics').select('topic').eq('status', 'processing').limit(1);
  res.json({
    total: total || 0, done: done || 0, failed: failed || 0,
    remaining: Math.max(0, (total || 0) - (done || 0) - (failed || 0)),
    percent: total ? Math.round((done || 0) / total * 1000) / 10 : 0,
    records: records.count || 0, paused, currentTopic: current?.[0]?.topic || null,
    workerCount, activeWorkers: activeWorkers.size, lastError, lastBackupAt,
    recentEvents: events.data || [], providerCallsToday: usage.count || 0
  });
});

app.post('/api/topics/upload', upload.single('file'), async (req, res) => {
  if (!requireConfig(res)) return;
  if (!req.file) return res.status(400).json({ error: 'Choose a .txt file.' });
  if (!req.file.originalname.toLowerCase().endsWith('.txt')) return res.status(400).json({ error: 'Only .txt files are accepted.' });
  const lines = req.file.buffer.toString('utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'The file contains no topics.' });
  if (lines.length > 1000000) return res.status(400).json({ error: 'Maximum upload is 1,000,000 lines.' });
  const { data: job, error: jobError } = await supabase.from('scraper_jobs').insert({
    name: req.file.originalname, total_topics: lines.length, status: 'queued'
  }).select().single();
  if (jobError) return res.status(500).json({ error: jobError.message });
  const unique = [...new Set(lines)];
  const batchSize = 500;
  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = unique.slice(i, i + batchSize).map(topic => ({ job_id: job.id, topic, status: 'pending' }));
    const { error } = await supabase.from('scraper_topics').insert(batch);
    if (error) return res.status(500).json({ error: `Topic import stopped: ${error.message}`, jobId: job.id });
  }
  await logEvent('info', `Imported ${unique.length} unique topics.`, { job_id: job.id });
  res.json({ jobId: job.id, imported: unique.length, duplicatesRemoved: lines.length - unique.length });
});

app.post('/api/start', async (_req, res) => {
  if (!requireConfig(res)) return;
  const { data: jobs } = await supabase.from('scraper_jobs').select('id').in('status', ['queued','running']).order('created_at', { ascending: false }).limit(1);
  if (!jobs?.length) return res.status(400).json({ error: 'Upload a topics.txt file first.' });
  currentJobId = jobs[0].id;
  paused = false;
  await supabase.from('scraper_jobs').update({ status: 'running', started_at: new Date().toISOString() }).eq('id', currentJobId);
  res.json({ ok: true, jobId: currentJobId, workers: workerCount });
});
app.post('/api/pause', (_req, res) => { paused = true; res.json({ ok: true, paused }); });
app.post('/api/resume', (_req, res) => { if (!currentJobId) return res.status(400).json({ error: 'No active job.' }); paused = false; res.json({ ok: true }); });
app.get('/api/records', async (req, res) => {
  const q = String(req.query.q || '').slice(0, 100);
  let query = supabase.from('scraper_records').select('id,topic,question,answer,sources,providers,created_at').order('created_at', { ascending: false }).limit(50);
  if (q) query = query.ilike('topic', `%${q}%`);
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});
app.get('/api/export', async (_req, res) => {
  const { data, error } = await supabase.from('scraper_records').select('topic,question,answer,sources,providers,created_at').order('id').limit(10000);
  if (error) return res.status(500).json({ error: error.message });
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Content-Disposition', 'attachment; filename="iqvora-dataset.jsonl"');
  for (const row of data || []) res.write(JSON.stringify({ prompt: row.question, response: row.answer, topic: row.topic, sources: row.sources }) + '\n');
  res.end();
});
app.post('/api/backup', async (_req, res) => {
  try { res.json(await runBackup()); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/providers', (_req, res) => {
  res.json([
    { name: 'Gemini', configured: !!process.env.GEMINI_API_KEY },
    { name: 'Groq', configured: !!process.env.GROQ_API_KEY },
    { name: 'OpenRouter', configured: !!process.env.OPENROUTER_API_KEY },
    { name: 'Hugging Face', configured: !!process.env.HF_TOKEN }
  ]);
});

app.listen(port, () => {
  console.log(`IQVORA Auto-Scraper listening on ${port}`);
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    for (let i = 0; i < workerCount; i++) {
      activeWorkers.add(i);
      workerLoop(i).finally(() => activeWorkers.delete(i));
    }
  }
});
process.on('SIGTERM', () => { stopping = true; });
