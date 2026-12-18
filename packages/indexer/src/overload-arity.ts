/**
 * Overload choice by argument count for Java, C# and C++ calls. The parsers
 * record a parameter range (`paramMin`..`paramMax`, -1 = no upper bound) on
 * callables and an argument count on calls; argument types are not known,
 * so every overload whose range fits stays a candidate.
 */

/** True when a call passing `argCount` arguments fits the method's
 *  parameter range (a method with no recorded range fits any call). */
export function arityFits(
  sym: { paramMin?: number; paramMax?: number },
  argCount: number,
): boolean {
  if (sym.paramMin == null) return true;
  const max = sym.paramMax ?? -1;
  return argCount >= sym.paramMin && (max < 0 || argCount <= max);
}

/** One method resolves as before; several (overloads) narrow by argument
 *  count, and need one to narrow at all. */
export function pickOverloads<T extends { paramMin?: number; paramMax?: number }>(
  methods: readonly T[],
  argCount: number | undefined,
): T[] {
  if (methods.length <= 1) return [...methods];
  if (argCount == null) return [];
  return methods.filter((m) => arityFits(m, argCount));
}
