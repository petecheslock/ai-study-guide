import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import heicConvert from 'heic-convert';
import sharp from 'sharp';
import { PDFParse } from 'pdf-parse';
import { chatJson, transcribeImage, describeEndpoint, log } from './llm.js';
import { generateSystem, VERIFY_SYSTEM, FOLLOWUP_SYSTEM, REWORD_SYSTEM, CARD_COUNT, MIN_CARDS, MAX_CARDS, looksLikeStudyMaterial, MIN_GUIDE_CHARS } from './prompts.js';
import { saveDeck, listDecks, getDeck, deleteDeck } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_UPLOAD = process.env.MAX_UPLOAD || '25mb';
// The vision endpoint rejects images over 14,745,600 px outright; keep uploads
// well under that (2048 long side ≈ 4.2 MP, plenty for reading page text).
const MAX_IMAGE_SIDE = 2048;

app.use(express.json({ limit: MAX_UPLOAD }));
app.use(express.static(path.join(__dirname, '..', 'web'), {
  etag: true,
  lastModified: true,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

function cleanCards(obj) {
  if (!obj || !Array.isArray(obj.cards)) throw new Error('LLM returned no cards array');
  const cards = obj.cards
    .filter(c => c && typeof c.question === 'string' && typeof c.answer === 'string')
    .map((c, i) => ({ id: i + 1, question: c.question.trim(), answer: c.answer.trim() }))
    .filter(c => c.question && c.answer);
  if (!cards.length) throw new Error('LLM returned no usable cards');
  return { topic: String(obj.topic || 'Study Deck').trim(), cards };
}

function sseInit(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseCardCount(count) {
  if (count === undefined || count === null || count === '') return CARD_COUNT;
  const n = parseInt(count, 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_CARDS, Math.max(MIN_CARDS, n));
}

function parseAvoid(avoid) {
  if (!Array.isArray(avoid)) return [];
  return avoid
    .map(q => String(q || '').trim().slice(0, 300))
    .filter(Boolean)
    .slice(0, MAX_CARDS);
}

async function generateDeckCore(guide, cardCount, onCards, avoid) {
  const t0 = Date.now();
  const avoidList = parseAvoid(avoid);
  const draft = cleanCards(await chatJson(generateSystem(cardCount, avoidList), `Study guide text:\n"""\n${guide}\n"""`, {
    label: 'generate',
    onCards,
    temperature: avoidList.length ? 0.8 : 0.3,
  }));
  log(`api generate: draft has ${draft.cards.length} cards ("${draft.topic}") in ${Date.now() - t0}ms${avoidList.length ? ` (avoiding ${avoidList.length} existing questions)` : ''}`);
  return draft;
}

async function verifyDeckCore(guide, deck, onChecked) {
  const t0 = Date.now();
  const verified = cleanCards(await chatJson(
    VERIFY_SYSTEM,
    `Original study guide text:\n"""\n${guide}\n"""\n\nFlashcards to verify:\n${JSON.stringify(deck, null, 2)}`,
    { label: 'verify', onCards: onChecked }
  ));
  log(`api verify: verified deck has ${verified.cards.length} cards in ${Date.now() - t0}ms (${verified.cards.length - deck.cards.length} removed)`);
  return verified;
}

async function rewordDeckCore(guide, deck, onReworded) {
  const t0 = Date.now();
  const reworded = cleanCards(await chatJson(
    REWORD_SYSTEM,
    `Original study guide text:\n"""\n${guide}\n"""\n\nFlashcards to reword:\n${JSON.stringify({ topic: deck.topic, cards: deck.cards.map(c => ({ question: c.question, answer: c.answer })) }, null, 2)}`,
    { label: 'reword', onCards: onReworded, temperature: 0.9 }
  ));
  log(`api reword: reworded ${reworded.cards.length} cards in ${Date.now() - t0}ms`);
  return reworded;
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, endpoint: describeEndpoint() });
});

// Transcribe a photo of a study guide (vision model).
app.post('/api/transcribe', async (req, res) => {
  try {
    const { image } = req.body || {};
    if (!image || typeof image !== 'string') {
      return res.status(400).json({ error: 'Expected { image: "<base64>" }' });
    }
    const match = image.match(/^data:(image\/[a-zA-Z+]+);base64,/);
    let mime = match ? match[1] : 'image/jpeg';
    let b64 = match ? image.slice(match[0].length) : image;
    log(`api transcribe: received image (${mime}, ~${Math.round(b64.length / 1024)} KB base64)`);
    const t0 = Date.now();
    // Normalize every upload: HEIC→JPEG (the vision endpoint can't decode HEIC),
    // EXIF-orientation fix, and downscale to the endpoint's pixel budget.
    let buf = Buffer.from(b64, 'base64');
    if (mime === 'image/heic' || mime === 'image/heif') {
      const tConv = Date.now();
      buf = Buffer.from(await heicConvert({ buffer: buf, format: 'JPEG', quality: 92 }));
      log(`api transcribe: converted HEIC to JPEG in ${Date.now() - tConv}ms`);
    }
    const tResize = Date.now();
    buf = await sharp(buf, { failOn: 'none' })
      .rotate()
      .resize(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    mime = 'image/jpeg';
    b64 = buf.toString('base64');
    log(`api transcribe: normalized to JPEG in ${Date.now() - tResize}ms (~${Math.round(b64.length / 1024)} KB base64)`);
    const text = await transcribeImage(b64, mime);
    log(`api transcribe: got ${text.trim().length} chars in ${Date.now() - t0}ms`);
    res.json({ text: text.trim() });
  } catch (err) {
    console.error('transcribe error:', err);
    res.status(502).json({ error: `Could not transcribe image: ${err.message}` });
  }
});

// Extract text from an uploaded PDF (text-layer PDFs only; scans are rejected).
app.post('/api/parse-pdf', async (req, res) => {
  try {
    const { file } = req.body || {};
    if (!file || typeof file !== 'string') {
      return res.status(400).json({ error: 'Expected { file: "<base64>" }' });
    }
    const match = file.match(/^data:[^;]+;base64,/);
    const b64 = match ? file.slice(match[0].length) : file;
    const buf = Buffer.from(b64, 'base64');
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return res.status(400).json({ error: 'That file does not look like a PDF.' });
    }
    log(`api parse-pdf: received ${Math.round(buf.length / 1024)} KB PDF`);
    const t0 = Date.now();
    const parser = new PDFParse({ data: buf });
    let result;
    try {
      result = await parser.getText();
    } finally {
      await parser.destroy().catch(() => {});
    }
    const text = String(result.text || '').replace(/\u0000/g, '').trim();
    log(`api parse-pdf: ${result.total} pages → ${text.length} chars in ${Date.now() - t0}ms`);
    if (text.replace(/\s+/g, ' ').length < MIN_GUIDE_CHARS) {
      return res.status(422).json({ error: 'That PDF has no selectable text — it looks like scanned images. Save the pages as photos and drop them in the photo box instead.' });
    }
    res.json({ text, pages: result.total });
  } catch (err) {
    console.error('parse-pdf error:', err);
    res.status(422).json({ error: `Could not read that PDF: ${err.message}` });
  }
});

// Generate a draft flashcard deck from study guide text (verify is a separate call).
app.post('/api/generate', async (req, res) => {
  try {
    const { text, count, avoid } = req.body || {};
    if (!text || typeof text !== 'string' || !looksLikeStudyMaterial(text)) {
      return res.status(400).json({ error: "We can't see any study material there — paste the full study guide text." });
    }
    const cardCount = parseCardCount(count);
    if (cardCount === null) {
      return res.status(400).json({ error: 'Card count must be a number.' });
    }
    const guide = text.trim();
    log(`api generate: guide is ${guide.length} chars, requesting ${cardCount} cards`);
    const draft = await generateDeckCore(guide, cardCount, null, avoid);
    res.json(draft);
  } catch (err) {
    console.error('generate error:', err);
    res.status(502).json({ error: `Could not generate flashcards: ${err.message}` });
  }
});

// Same as /api/generate but streams live card-count progress via SSE.
app.post('/api/generate/stream', async (req, res) => {
  const { text, count, avoid } = req.body || {};
  if (!text || typeof text !== 'string' || !looksLikeStudyMaterial(text)) {
    return res.status(400).json({ error: "We can't see any study material there — paste the full study guide text." });
  }
  const cardCount = parseCardCount(count);
  if (cardCount === null) {
    return res.status(400).json({ error: 'Card count must be a number.' });
  }
  const guide = text.trim();
  sseInit(res);
  log(`api generate/stream: guide is ${guide.length} chars, requesting ${cardCount} cards`);
  try {
    const draft = await generateDeckCore(guide, cardCount, (n) => {
      log(`api generate/stream: wrote ${n}/${cardCount} cards`);
      sseSend(res, 'progress', { created: n, total: cardCount });
    }, avoid);
    sseSend(res, 'done', draft);
  } catch (err) {
    console.error('generate/stream error:', err);
    sseSend(res, 'error', { error: `Could not generate flashcards: ${err.message}` });
  }
  res.end();
});

// Verify a draft deck against the original study guide.
app.post('/api/verify', async (req, res) => {
  try {
    const { text, deck } = req.body || {};
    if (!text || !deck || !Array.isArray(deck.cards) || !deck.cards.length) {
      return res.status(400).json({ error: 'Expected { text, deck: { topic, cards } }' });
    }
    log(`api verify: verifying ${deck.cards.length} cards against ${String(text).trim().length} chars of guide`);
    const verified = await verifyDeckCore(String(text).trim(), deck);
    res.json(verified);
  } catch (err) {
    console.error('verify error:', err);
    res.status(502).json({ error: `Could not verify flashcards: ${err.message}` });
  }
});

// Same as /api/verify but streams live checked-count progress via SSE.
app.post('/api/verify/stream', async (req, res) => {
  const { text, deck } = req.body || {};
  if (!text || !deck || !Array.isArray(deck.cards) || !deck.cards.length) {
    return res.status(400).json({ error: 'Expected { text, deck: { topic, cards } }' });
  }
  const total = deck.cards.length;
  sseInit(res);
  log(`api verify/stream: verifying ${total} cards against ${String(text).trim().length} chars of guide`);
  try {
    const verified = await verifyDeckCore(String(text).trim(), deck, (n) => {
      log(`api verify/stream: checked ${Math.min(n, total)}/${total} cards`);
      sseSend(res, 'progress', { checked: Math.min(n, total), total });
    });
    sseSend(res, 'done', verified);
  } catch (err) {
    console.error('verify/stream error:', err);
    sseSend(res, 'error', { error: `Could not verify flashcards: ${err.message}` });
  }
  res.end();
});

// New wording for an existing deck's questions (same concepts, answers unchanged).
app.post('/api/reword', async (req, res) => {
  try {
    const { text, deck } = req.body || {};
    if (!text || !deck || !Array.isArray(deck.cards) || !deck.cards.length) {
      return res.status(400).json({ error: 'Expected { text, deck: { topic, cards } }' });
    }
    const reworded = await rewordDeckCore(String(text).trim(), deck);
    res.json(reworded);
  } catch (err) {
    console.error('reword error:', err);
    res.status(502).json({ error: `Could not reword flashcards: ${err.message}` });
  }
});

// Same as /api/reword but streams live progress via SSE.
app.post('/api/reword/stream', async (req, res) => {
  const { text, deck } = req.body || {};
  if (!text || !deck || !Array.isArray(deck.cards) || !deck.cards.length) {
    return res.status(400).json({ error: 'Expected { text, deck: { topic, cards } }' });
  }
  const total = deck.cards.length;
  sseInit(res);
  log(`api reword/stream: rewording ${total} cards against ${String(text).trim().length} chars of guide`);
  try {
    const reworded = await rewordDeckCore(String(text).trim(), deck, (n) => {
      sseSend(res, 'progress', { reworded: Math.min(n, total), total });
    });
    sseSend(res, 'done', reworded);
  } catch (err) {
    console.error('reword/stream error:', err);
    sseSend(res, 'error', { error: `Could not reword flashcards: ${err.message}` });
  }
  res.end();
});

// Fresh follow-up questions on missed concepts.
app.post('/api/followup', async (req, res) => {
  try {
    const { text, missed } = req.body || {};
    if (!text || !Array.isArray(missed) || !missed.length) {
      return res.status(400).json({ error: 'Expected { text, missed: [{question, answer}] }' });
    }
    const slimMissed = missed.map(c => ({ question: c.question, answer: c.answer }));
    const t0 = Date.now();
    log(`api followup: ${slimMissed.length} missed concepts, generating fresh angles`);
    const deck = cleanCards(await chatJson(
      FOLLOWUP_SYSTEM,
      `Original study guide text:\n"""\n${String(text).trim()}\n"""\n\nCards the student missed:\n${JSON.stringify(slimMissed, null, 2)}`,
      { label: 'followup' }
    ));
    log(`api followup: generated ${deck.cards.length} cards in ${Date.now() - t0}ms`);
    res.json(deck);
  } catch (err) {
    console.error('followup error:', err);
    res.status(502).json({ error: `Could not generate follow-up cards: ${err.message}` });
  }
});

// Saved decks (simple JSON file storage) so expensive generations can be reused.
app.post('/api/decks', (req, res) => {
  try {
    const { topic, cards, guideText } = req.body || {};
    if (!Array.isArray(cards) || !cards.length) {
      return res.status(400).json({ error: 'Expected { topic, cards: [{question, answer}], guideText }' });
    }
    const deck = saveDeck({ topic, cards, guideText });
    log(`api decks: saved "${deck.topic}" (${deck.cards.length} cards) as ${deck.id}`);
    res.json({ id: deck.id });
  } catch (err) {
    console.error('deck save error:', err);
    res.status(500).json({ error: `Could not save deck: ${err.message}` });
  }
});

app.get('/api/decks', (req, res) => {
  res.json({ decks: listDecks() });
});

app.get('/api/decks/:id', (req, res) => {
  const deck = getDeck(req.params.id);
  if (!deck) return res.status(404).json({ error: 'Deck not found.' });
  res.json(deck);
});

app.delete('/api/decks/:id', (req, res) => {
  if (deleteDeck(req.params.id)) {
    log(`api decks: deleted ${req.params.id}`);
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: 'Deck not found.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  const { baseUrl, model, visionModel } = describeEndpoint();
  console.log(`Flashcard Studio listening on http://0.0.0.0:${PORT}`);
  console.log(`LLM endpoint: ${baseUrl} (model: ${model}, vision model: ${visionModel})`);
});
