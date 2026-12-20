export function fetchItems(): Promise<string[]> {
  return Promise.resolve([]);
}

export function save(items: string[]): void {
  console.log(items.length);
}
