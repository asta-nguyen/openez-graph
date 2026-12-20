export function formatTitle(text: string): string {
  return text.trim();
}

export function slugify(text: string): string {
  return formatTitle(text).toLowerCase();
}
