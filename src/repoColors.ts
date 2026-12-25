/**
 * The colours a repository's name can take in the repository list. Hues far apart, and none of
 * those Git Spirit already uses to mark something: red, orange, yellow, green and blue. The host
 * stores the index, so keep the order. A light shade for dark themes, a dark one for light themes.
 */
export const REPO_COLORS: readonly { name: string; dark: string; light: string }[] = [
  { name: 'Purple', dark: '#b392f0', light: '#6f42c1' },
  { name: 'Magenta', dark: '#f778ba', light: '#b1327e' },
  { name: 'Teal', dark: '#39c5cf', light: '#0c717a' },
  { name: 'Brown', dark: '#c9a27e', light: '#8a5a2b' },
];
