export function mutate(value: number): number {
  return value + 1;
}

export function mutateTwice(value: number): number {
  return mutate(mutate(value));
}
