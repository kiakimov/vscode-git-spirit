/**
 * The colours a repository's name can take in the repository list, for the list and the log tab's
 * Color… alike. The host stores the index, so keep the order. A light shade for dark themes, a
 * dark one for light themes.
 */
export const REPO_COLORS: readonly { name: string; dark: string; light: string }[] = [
  { name: 'Red', dark: '#f87171', light: '#b91c1c' },
  { name: 'Orange', dark: '#fb923c', light: '#c2410c' },
  { name: 'Amber', dark: '#fbbf24', light: '#b45309' },
  { name: 'Yellow', dark: '#facc15', light: '#a16207' },
  { name: 'Lime', dark: '#a3e635', light: '#4d7c0f' },
  { name: 'Green', dark: '#4ade80', light: '#15803d' },
  { name: 'Emerald', dark: '#34d399', light: '#047857' },
  { name: 'Teal', dark: '#2dd4bf', light: '#0f766e' },
  { name: 'Cyan', dark: '#22d3ee', light: '#0e7490' },
  { name: 'Sky', dark: '#38bdf8', light: '#0369a1' },
  { name: 'Blue', dark: '#60a5fa', light: '#1d4ed8' },
  { name: 'Indigo', dark: '#818cf8', light: '#4338ca' },
  { name: 'Violet', dark: '#a78bfa', light: '#6d28d9' },
  { name: 'Purple', dark: '#c084fc', light: '#7e22ce' },
  { name: 'Pink', dark: '#f472b6', light: '#be185d' },
  { name: 'Rose', dark: '#fb7185', light: '#be123c' },
];
