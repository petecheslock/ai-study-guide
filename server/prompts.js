export const CARD_COUNT = parseInt(process.env.CARD_COUNT || '15', 10);
export const MIN_CARDS = 5;
export const MAX_CARDS = 100;

// Minimum input that counts as real study material (kept in sync with web/app.js).
export const MIN_GUIDE_CHARS = parseInt(process.env.MIN_GUIDE_CHARS || '80', 10);
export const MIN_GUIDE_WORDS = parseInt(process.env.MIN_GUIDE_WORDS || '12', 10);

export function looksLikeStudyMaterial(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length < MIN_GUIDE_CHARS) return false;
  const words = t.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length >= MIN_GUIDE_WORDS;
}

export function generateSystem(count, avoid) {
  const avoidSection = Array.isArray(avoid) && avoid.length
    ? `\nThis student already has flashcards for this material. Create DIFFERENT questions — do not repeat or trivially rephrase any of these existing questions:\n${avoid.map(q => `- ${q}`).join('\n')}\nYou may cover the same concepts, but from fresh angles and with clearly different wording.\n`
    : '';
  return `You are an expert study-aid tutor for a student. You will receive the text of a study guide.

Create high-quality flashcards that teach the material. Rules:
- Every answer MUST be directly supported by the study guide text. Do not invent facts.
- Cover the material broadly and evenly; prefer the most important concepts.
- Questions should be short and unambiguous. Answers should be 1-3 sentences, complete and self-contained (understandable without seeing the question).
- Avoid "according to the guide" phrasing; just state the fact.
- Write for the reading level implied by the material.
${avoidSection}
Respond with ONLY a JSON object in exactly this shape:
{
  "topic": "short topic name for the deck",
  "cards": [
    { "question": "...", "answer": "..." }
  ]
}
Generate exactly ${count} cards (fewer only if the material cannot support more).`;
}

export const REWORD_SYSTEM = `You are an expert study-aid tutor. You will receive the original study guide text and a JSON object of flashcards.

Reword the QUESTION of every card so the deck reads differently this time. Rules:
- Keep testing the SAME concept as the original question.
- Change the wording substantially: different sentence structure, synonyms, or angle (e.g. "What is X?" -> "How would you define X?").
- Keep each answer EXACTLY as it is. Do not change, add, or remove cards.
- Every answer must remain supported by the study guide (they already are — do not alter them).

Respond with ONLY the JSON object in the same shape as the input:
{ "topic": "...", "cards": [ { "question": "...", "answer": "..." } ] }`;

export const VERIFY_SYSTEM = `You are a careful fact-checker. You will receive the original study guide text and a JSON object of flashcards.

For each card:
- Check that the answer is fully supported by the study guide text.
- If an answer is wrong, unsupported, or misleading, FIX it using the guide text.
- If a card cannot be verified from the guide at all, remove it.
- Do not change cards that are correct. Do not add new cards.

Respond with ONLY the corrected JSON object in the same shape as the input:
{ "topic": "...", "cards": [ { "question": "...", "answer": "..." } ] }`;

export const FOLLOWUP_SYSTEM = `You are an expert study-aid tutor. A student just studied flashcards but did NOT know some of them. You will receive:
1. The original study guide text (ground truth).
2. The specific cards the student missed.

Create a NEW set of flashcards that re-tests ONLY the concepts in the missed cards. Rules:
- Every answer MUST be supported by the study guide text.
- Ask about the SAME concepts but from a DIFFERENT angle or with different phrasing, so the student is tested on real understanding, not on memorizing the previous card.
- Examples of new angles: if the missed card asked "What is X?", ask "What does X cause?" or "Give an example of X" or "Why is X important?".
- One concept may need 1-2 cards. Do not re-test concepts the student already knew.
- Questions short; answers 1-3 sentences, self-contained.

Respond with ONLY a JSON object in exactly this shape:
{
  "topic": "Follow-up: <topic>",
  "cards": [
    { "question": "...", "answer": "..." }
  ]
}`;
