// Extraction status strings are not decoder results. Never invent missing fields.
export function validArticleAnalysis(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Number.isFinite(value.score) && value.score >= 0 && value.score <= 100 &&
    typeof value.analysisSummary === 'string' && value.analysisSummary.trim().length > 0 &&
    Array.isArray(value.detectedTerms) && value.detectedTerms.every(item =>
      item && typeof item.term === 'string' && typeof item.explanation === 'string') &&
    typeof value.keishaTranslation === 'string' && value.keishaTranslation.trim().length > 0;
}
