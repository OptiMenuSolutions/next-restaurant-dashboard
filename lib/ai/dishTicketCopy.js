export const FEATURE_REASON = 'Selected as a menu feature for tonight’s service.';

export function hasInternalDemandClaim(value) {
  return /\b(?:forecasts?|forecasted|forecasting|projections?|projected|projecting|(?:expected|anticipated)\s+(?:demand|sales|units|orders|portions|covers)|(?:expect(?:s|ed|ing)?|anticipat(?:e|es|ed|ing))\s+to\s+sell)\b/i
    .test(String(value || ''));
}

export function shortenText(value, maxWords, maxCharacters) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const wordCount = value =>
    value.trim().split(/\s+/).filter(Boolean).length;

  const fits = value =>
    value.length <= maxCharacters &&
    wordCount(value) <= maxWords;

  if (fits(text)) return text;

  // Prefer a complete sentence, but do not discard useful
  // descriptions merely because Claude omitted punctuation.
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z"'])/);
  let result = '';

  for (const sentence of sentences) {
    const next = `${result} ${sentence.trim()}`.trim();
    if (!fits(next)) break;
    result = next;
  }

  if (result) {
    return /[.!?]$/.test(result) ? result : `${result}.`;
  }

  // If the first sentence is too long, shorten it at a word
  // boundary and finish cleanly instead of returning nothing.
  const words = text.split(/\s+/);
  const kept = [];

  for (const word of words) {
    const candidate = [...kept, word].join(' ');
    if (
      kept.length >= maxWords ||
      candidate.length > maxCharacters - 1
    ) break;

    kept.push(word);
  }

  const shortened = kept.join(' ').replace(/[,;:–—-]+$/, '').trim();
  if (!shortened) return '';

  return /[.!?]$/.test(shortened)
    ? shortened
    : `${shortened}.`;
}

export function safeStaffTalkingPoint(
  value,
  name,
  fallback = ''
) {
  const maxWords = 20;
  const maxCharacters = 200;

  const validSentence = input => {
    const text = String(input || '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) return '';

    const firstSentence = text.split(
      /(?<=[.!?])\s+(?=[A-Z"'])/
    )[0];

    if (
      hasInternalDemandClaim(firstSentence) ||
      firstSentence.split(/\s+/).length > maxWords ||
      firstSentence.length > maxCharacters ||
      !/[.!?]$/.test(firstSentence)
    ) {
      return '';
    }

    const ending = firstSentence
      .replace(/[.!?]+$/, '')
      .trim();

    if (
      /\b(?:and|or|with|of|the|a|an|in|on|fresh|served)$/i
        .test(ending)
    ) {
      return '';
    }

    return firstSentence;
  };

  return (
    validSentence(value) ||
    validSentence(fallback) ||
    validSentence(`I'd suggest the ${name} tonight.`) ||
    "I'd suggest this dish tonight."
  );
}

export function verifiedDishTicketCopy({ name, description }) {
  const unsupported = /\b(?:profit(?:able|ability|s)?|margins?|food cost|inventory|stock on hand|expir(?:es|ing|ation)|waste risk|surplus|sales|top sell(?:er|ing)|best[- ]sell(?:er|ing)|popular|(?:guest|customer|crowd|house|fan) favorite|trending|best value)\b|\$\s*\d/i;
  const menuCopy = String(description ?? '').split(/(?<=[.!?])\s+/)
    .filter(sentence =>
      !unsupported.test(sentence) &&
      !hasInternalDemandClaim(sentence)
    ).join(' ');
  return {
    description: shortenText(menuCopy, 30, 200) || `Feature ${name} tonight.`,
    talking_point: safeStaffTalkingPoint(menuCopy, name),
  };
}